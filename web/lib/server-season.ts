import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  getAccount,
  mintTo,
} from "@solana/spl-token";
import {
  burnReserveBalance,
  configState,
  crankBurn,
  gameClient,
  openSession,
  owedBy,
  payOut,
  seatsFor,
  tokenProgramFor,
  SolanaSession,
  type GameClient,
  type SeatState,
  type SessionState,
} from "@backend/solana";
import { type Pubkey } from "@backend/primitives";
import { type SignedPick } from "@backend/signing";
import { botPick } from "@backend/bot";
import { RoundRunner } from "@backend/runner";
import { SqliteMoveStore, type MoveStore } from "@backend/store";
import { gameFor, sequenceFor, type Move, type RoundOutcome } from "@backend/games";
import { MIN_FIELD, buildLadder, refundRungFor } from "@backend/ladder";
import type { GameState, OutcomeView, Phase, RoundResultView, SeatView, Viewer } from "./types";
import { DEMO } from "./mode";

/**
 * The house.
 *
 * Runs on wall-clock timers rather than a button: the lobby counts down, each round gives
 * the field a fixed number of seconds to move, and results hold on screen before the next
 * one opens. Nothing waits for an operator, which is what makes it a game rather than a
 * console. When a session ends the next lobby opens, and it keeps going.
 *
 * The clock is advanced lazily on every read. The browser polls about once a second, so
 * that is accurate enough and avoids a background interval leaking across the hot reloads
 * Next does on every edit.
 *
 * A whole class of bug went away with the move to Solana. A validator produces slots
 * continuously, so a dispute window elapses on its own — there is no node to prod into
 * noticing that time has passed, and nothing here mines a block to make a read tell the
 * truth.
 */

const LOBBY_SECONDS = Number(process.env.LOBBY_SECONDS ?? 60);
/**
 * How often to re-count an under-filled lobby.
 *
 * Not a countdown — nothing happens when it elapses except looking again. The visible
 * clock does not start until there is a field to play with.
 */
const LOBBY_POLL_SECONDS = 5;
const RESULTS_SECONDS = 9;
/** How long the podium holds before the next lobby opens. */
const PODIUM_SECONDS = Number(process.env.PODIUM_SECONDS ?? 20);
/** How soon to retry when a session still owes someone. */
const PAYOUT_RETRY_SECONDS = 5;
/**
 * How often to offer the burn crank a chance to run.
 *
 * Not the burn schedule — that lives on the config account and is enforced by the program.
 * This is only how often we bother asking, and it is deliberately far shorter than the
 * interval so a restart never leaves a burn overdue for long.
 */
const CRANK_EVERY_SECONDS = Number(process.env.CRANK_EVERY_SECONDS ?? 30);
const SPLIT = [5000n, 3000n, 2000n];

/** Mirrors the program's `Phase`. The house asks the chain what it already did. */
const Phases = {
  Registration: "registration",
  Commit: "commit",
  Reveal: "reveal",
  Settle: "settle",
  Finished: "finished",
  Aborted: "aborted",
} as const;

const storePath = (): string => join(process.cwd(), ".data", "moves.db");
const idlPath = (): string => join(process.cwd(), "..", "target", "idl", "last_three.json");
const message = (error: unknown): string =>
  error instanceof Error ? error.message.split("\n")[0]! : String(error);

/**
 * Look twice before believing the node.
 *
 * An RPC under load occasionally answers about an account it has not finished committing.
 * These blink and pass on the next attempt, and a retry costs nothing next to letting a
 * hiccup strand a session that is otherwise perfectly healthy.
 */
/**
 * A condition that has not been met yet — not a fault.
 *
 * The difference matters to whoever is watching. "The dispute window has not closed" and
 * "there are four people in a lobby that needs twelve" are the House doing exactly what it
 * should; showing them as errors teaches players to ignore the error line, which is the one
 * place a real fault has to be visible.
 */
class Waiting extends Error {}

/**
 * Program errors that mean "not yet", raised by the chain rather than by this file.
 *
 * Matched on the Anchor error name, which appears in the log a failed simulation returns.
 * Deliberately a short list: anything not named here is treated as a genuine fault, so a
 * new failure mode shows up loudly instead of being quietly folded into "still waiting".
 */
const WAITING_CODES: Record<string, string> = {
  DisputeWindowOpen: "the last round is standing while the dispute window closes",
  SeedTooEarly: "waiting for the slot that decides this round",
};

function isWaiting(error: unknown): boolean {
  if (error instanceof Waiting) return true;
  const text = String(error);
  return Object.keys(WAITING_CODES).some((code) => text.includes(code));
}

/**
 * What to actually show someone.
 *
 * A `Waiting` thrown in this file already carries a sentence written for a player. One
 * raised by the chain carries a stack trace, a file, a line number and an error code —
 * accurate, and not something anyone watching a game should have to read.
 */
function waitingMessage(error: unknown): string {
  if (error instanceof Waiting) return error.message;
  const text = String(error);
  for (const [code, sentence] of Object.entries(WAITING_CODES)) {
    if (text.includes(code)) return sentence;
  }
  return message(error);
}

async function retry<T>(work: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise((r) => setTimeout(r, 120 * attempt));
    }
  }
}

interface SessionFile {
  /** The House's own endpoint. May carry an API key; never leaves the server. */
  rpc: string;
  /** What the browser is told to use. Must be safe to publish. */
  publicRpc: string;
  programId: string;
  mint: string;
  treasury: string;
  operatorKey: number[];
  /** Demo only: house-run players that fill an empty lobby. */
  botKeys?: number[][];
  /** Demo only: the key `/api/config` hands the browser. */
  playerKeys?: number[][];
  capacity: number;
  hold: string;
  entryFee: string;
  rakeBps: number;
  burnBps: number;
  disputeWindow: number;
  decimals: number;
  seed: string;
}

class House {
  private readonly file: SessionFile;
  private client: GameClient;
  private readonly bots: Keypair[];
  private readonly mint: PublicKey;
  /**
   * Which token program the mint belongs to.
   *
   * Assumed to be the classic one until `attach` reads the truth off the mint. It has to
   * be right before any associated token address is derived, because deriving against the
   * wrong program silently produces a different address — not an error, just an account
   * nobody's money is in.
   */
  private tokenProgram = TOKEN_PROGRAM_ID;

  /** The session currently running. Replaced each time the loop opens the next one. */
  private chain: SolanaSession;
  /** Which session that is. Zero until the House has attached to one. */
  private sessionId = 0;
  private attached = false;

  private runner: RoundRunner | undefined;
  private phase: Phase = "lobby";
  private deadline: number;
  private round = 0;
  private results: RoundOutcome[] = [];
  private alive: Pubkey[] = [];
  private seats: SeatState[] = [];
  private justOut = new Set<string>();
  /** Anyone the payout pass could not reach. Empty in every ordinary session. */
  private unpaid: Pubkey[] = [];
  /** Fixed at lock-in from whoever turned up. Empty while the lobby is open. */
  private ladder: number[] = [];
  private refundRung = 1;
  private lobbyOpenedAt = Date.now();
  /**
   * When the doors shut, or null while the lobby is still short of a field.
   *
   * Null is what the UI keys off to hide the clock entirely. It is set once the field
   * reaches MIN_FIELD and cleared when the next lobby opens.
   */
  private countdownEndsAt: number | null = null;
  private botsSeated = 0;
  /** While the podium is on screen; the next lobby opens after it. */
  private podiumUntil = 0;
  /** One advance at a time; the browser polls faster than a round can settle. */
  private working: Promise<void> | null = null;
  /** Surfaced to the UI instead of failing the read. A real fault. */
  private lastError: string | null = null;
  /** A condition the House is waiting on. Information, not a fault — see `Waiting`. */
  private waiting: string | null = null;
  /** Signed moves, durable the moment a player is told their move was accepted. */
  private store: MoveStore;
  /** The session account, refreshed on every advance. */
  private snapshot: SessionState | null = null;

  constructor(file: SessionFile) {
    this.file = file;
    const operator = Keypair.fromSecretKey(Uint8Array.from(file.operatorKey));
    this.client = gameClient(file.rpc, idlPath(), operator);
    this.mint = new PublicKey(file.mint);
    this.chain = new SolanaSession(this.client, 0);

    // House-run players are a demo device for filling an empty lobby. In a deployment
    // they are the house playing against its own customers.
    this.bots = DEMO ? (file.botKeys ?? []).map((k) => Keypair.fromSecretKey(Uint8Array.from(k))) : [];

    this.store = new SqliteMoveStore(storePath(), file.programId, 0);
    // Zero, not a lobby countdown: nothing is known until `attach` has read the chain.
    this.deadline = Date.now();
  }

  // ------------------------------------------------------------ the clock

  /**
   * Advance whatever the wall clock says is due. Safe to call constantly.
   *
   * A failing step must never take the reads down with it: the browser polls this every
   * second, so an uncaught throw here turns one bad transaction into a dead app. Errors
   * are recorded, the clock is pushed out, and the next tick retries.
   */
  private async tick(): Promise<void> {
    if (this.working) return this.working;

    // Nothing can run until the House knows which session it is running. Resolved once,
    // on the first read, because a constructor cannot await.
    if (!this.attached) {
      this.working = this.attach()
        .then(() => {
          this.attached = true;
          this.lastError = null;
        })
        .catch((error: unknown) => {
          console.error("[house] could not attach to a session:", error);
          this.lastError = message(error);
        })
        .finally(() => {
          this.working = null;
        });
      return this.working;
    }

    // Independent of the phase machine and deliberately outside `this.working`: the burn
    // runs on the calendar, not on the game, and must not be able to delay a round or be
    // delayed by one.
    void this.maybeCrankBurn();

    if (this.phase === "lobby" && Date.now() < this.deadline) {
      this.working = this.fillLobby()
        .catch(() => {})
        .finally(() => {
          this.working = null;
        });
      return this.working;
    }

    if (Date.now() < this.deadline) return;

    this.working = this.step()
      .then(() => {
        this.lastError = null;
        this.waiting = null;
      })
      .catch((error: unknown) => {
        if (isWaiting(error)) {
          // Reported, but as a state rather than a fault — and not logged as an error,
          // because a log full of expected conditions hides the unexpected ones.
          this.waiting = waitingMessage(error);
          this.lastError = null;
          // Only if the step did not already choose one. A step that knows how long it is
          // waiting for says so; this is the fallback for the ones that do not.
          if (this.deadline <= Date.now()) this.deadline = Date.now() + 3000;
          return;
        }
        console.error(`[house] step failed in phase ${this.phase} round ${this.round}:`, error);
        this.lastError = message(error);
        this.waiting = null;
        // Back off rather than hammering the RPC on every poll.
        this.deadline = Date.now() + 3000;
      })
      .finally(() => {
        this.working = null;
      });
    return this.working;
  }

  private async step(): Promise<void> {
    switch (this.phase) {
      case "lobby":
        return this.startSession();
      case "window":
        return this.closeWindow();
      case "results":
        return this.afterResults();
      case "finished":
        return this.openNextSession();
    }
  }

  // ------------------------------------------------------------ the loop

  /**
   * Find the session to run, or open one.
   *
   * The chain is the register: `config.currentSession` is whatever was opened most
   * recently. If it is still running the House picks it up mid-flight, which is how a
   * restart rejoins rather than abandoning a lobby full of people. If it has finished — or
   * there has never been one — the next one opens here.
   */
  private async attach(): Promise<void> {
    // Before anything else: the mint says which token program it belongs to, and every
    // address this House derives depends on the answer.
    this.tokenProgram = await tokenProgramFor(this.client.connection, this.mint);
    this.client = gameClient(
      this.file.rpc,
      idlPath(),
      this.client.operator,
      "confirmed",
      this.tokenProgram,
    );
    this.chain = new SolanaSession(this.client, this.sessionId);

    const config = await configState(this.client);

    if (config.currentSession > 0) {
      const state = await new SolanaSession(this.client, config.currentSession).state();
      if (state.phase !== Phases.Finished && state.phase !== Phases.Aborted) {
        this.useSession(config.currentSession);
        await this.resume(state);
        return;
      }
      // Terminal, but possibly not paid — a House that died between finalize and the
      // payout pass leaves gates sitting in a vault nobody is watching. Adopt the session
      // so `openNextSession` sweeps it before opening a lobby those players cannot join.
      this.useSession(config.currentSession);
      this.phase = "finished";
      this.podiumUntil = 0;
    }

    await this.openNextSession();
  }

  /**
   * One session ends, the next lobby opens.
   *
   * The podium holds for a moment first — a session that vanishes the instant it is
   * decided gives the three winners nothing to look at — and then the next one opens and
   * starts taking pledges again.
   */
  /**
   * Open the next lobby — but not until everyone from the last one has their money.
   *
   * The gate is escrowed, so a player cannot enter a new session while their previous one
   * still holds it. Opening a lobby people are structurally unable to join would look like
   * the game was broken, and the ones it locked out would be the regulars: exactly the
   * players who were in the last session.
   *
   * So the countdown does not start on a timer, it starts on a condition — every seat paid.
   */
  private async openNextSession(): Promise<void> {
    if (this.phase === "finished" && Date.now() < this.podiumUntil) {
      this.deadline = this.podiumUntil;
      return;
    }

    if (this.sessionId > 0) {
      const outstanding = await this.settleUp();
      if (outstanding > 0) {
        this.payingOut = outstanding;
        // Hold the lobby shut and try again shortly. `pay_seat` is permissionless, so a
        // seat this House cannot reach is not stuck — the player can send it themselves —
        // but the loop should not walk on while it still owes anyone.
        this.deadline = Date.now() + PAYOUT_RETRY_SECONDS * 1000;
        return;
      }
      this.payingOut = 0;
    }

    const config = await configState(this.client);
    const next = config.currentSession + 1;
    await openSession(this.client, next);
    this.useSession(next);
  }

  /** Point every piece of local state at a different session and open its lobby. */
  private useSession(session: number): void {
    this.sessionId = session;
    this.chain = new SolanaSession(this.client, session);

    this.runner = undefined;
    this.round = 0;
    this.alive = [];
    this.seats = [];
    this.justOut = new Set();
    this.ladder = [];
    this.refundRung = 1;
    this.botsSeated = 0;
    this.lobbyOpenedAt = Date.now();
    this.phase = "lobby";
    // No countdown yet: a new lobby is empty, and the clock starts when there is a field
    // to run it for. Check straight away rather than after a delay — the seats may already
    // be there if this House is adopting a session someone else opened.
    this.countdownEndsAt = null;
    this.deadline = Date.now();
    this.podiumUntil = 0;
    this.snapshot = null;

    // A new session is a new store key, so nothing of the last one leaks into it.
    this.store = new SqliteMoveStore(storePath(), this.file.programId, session);
    this.results = this.store.outcomes();
  }

  /**
   * Pick a session up wherever the chain left it.
   *
   * The House holds its round in memory, so a restart — or a step that threw after its
   * transaction landed — leaves it with no idea a session is in progress. The program
   * knows: the ladder it was locked to, which round is open, which have settled, and who
   * survived each one. The moves come from the store, written before a player is ever told
   * a move was accepted.
   */
  private async resume(state: SessionState): Promise<void> {
    this.snapshot = state;
    if (state.phase === Phases.Registration) return; // still a lobby; nothing to resume

    // Over, and not by this House's doing — aborted by the operator, or finalized by
    // somebody else while this one was restarting. Adopt it as finished so the payout
    // sweep runs and the next lobby opens; without this the House keeps driving a session
    // the chain has already closed, and every instruction it sends is refused.
    if (state.phase === Phases.Finished || state.phase === Phases.Aborted) {
      this.phase = "finished";
      this.podiumUntil = 0;
      this.deadline = 0;
      return;
    }

    this.ladder = state.ladder;
    this.refundRung = state.refundRung;
    await this.loadSeats();

    this.alive =
      state.settledRound > 0
        ? this.seats.filter((s) => s.lastSurvivedRound === state.settledRound).map((s) => s.player)
        : this.seats.map((s) => s.player);

    // Every rung already settled: what is left is finalize and the payout sweep, not
    // another round. Without this the House asks for `settledRound + 1`, the ladder has no
    // such game, and it wedges the very session it was resuming to rescue — which is how a
    // crash between the last settlement and finalize becomes permanent.
    const total = Math.max(0, this.ladder.length - 1);
    if (total > 0 && state.settledRound >= total) {
      this.round = total;
      this.phase = "results";
      // Due immediately. `afterResults` finalizes, and a dispute window that has not closed
      // yet comes back as a Waiting rather than an error.
      this.deadline = 0;
      return;
    }

    const round =
      state.currentRound > state.settledRound ? state.currentRound : state.settledRound + 1;

    // Past Commit means the root is already on chain and the window is shut. Rebuild the
    // sealed round from the store and carry it to settlement rather than reopening a
    // window nobody can enter.
    if (state.currentRound > state.settledRound && state.phase !== Phases.Commit) {
      const runner = this.newRunner(round);
      runner.restore("sealed", state.phase === Phases.Settle);
      this.round = round;
      this.runner = runner;
      this.phase = "window";
      this.deadline = 0;
      return;
    }

    await this.openRound(round);
  }

  /**
   * Walk one more bot into the lobby if the clock says it is time.
   *
   * The pot climbing while the countdown runs is the hook — a lobby that starts full has
   * nothing to watch. Failures here are swallowed by the caller: a bot that cannot get a
   * seat is not a reason to stop the session.
   */
  private async fillLobby(): Promise<void> {
    const elapsed = (Date.now() - this.lobbyOpenedAt) / 1000;
    const target = Math.min(this.bots.length, Math.floor(elapsed * 0.75));
    if (this.botsSeated >= target) return;

    const bot = this.bots[this.botsSeated];
    if (!bot) return;
    this.botsSeated += 1;

    await this.claimSeatFor(bot);
    await this.loadSeats();
  }

  /** Pledge on behalf of a bot. Real players do this from their own wallet. */
  private async claimSeatFor(player: Keypair): Promise<void> {
    await this.client.program.methods
      .claimSeat()
      .accountsPartial({
        session: this.client.pdas.session(this.sessionId),
        seat: this.client.pdas.seat(this.sessionId, player.publicKey),
        vault: this.client.pdas.vault(this.sessionId),
        playerTokens: getAssociatedTokenAddressSync(this.mint, player.publicKey, false, this.tokenProgram),
        mint: this.mint,
        player: player.publicKey,
        tokenProgram: this.tokenProgram,
        systemProgram: SystemProgram.programId,
      })
      .signers([player])
      .rpc();
  }

  /**
   * Lobby clock is up: fix the ladder to whoever turned up, and play.
   *
   * The field is whatever it is. Below the minimum there is no session to run, so the
   * lobby simply stays open and keeps taking people.
   */
  private async startSession(): Promise<void> {
    const state = await this.chain.state();
    this.snapshot = state;

    // Ask the chain what it already did. `lock_field` is a one-shot, so a transient after
    // it landed would otherwise leave the House convinced the lobby was still open, and
    // every retry would die on a lock that had already succeeded.
    if (state.phase !== Phases.Registration) {
      await this.resume(state);
      return;
    }

    await this.loadSeats();
    const field = this.seats.length;

    if (field < MIN_FIELD) {
      // No clock while the lobby cannot play. A countdown that reaches zero and starts
      // nothing is a promise the lobby is unable to keep, and an empty room ticking down
      // over and over is the first thing a new visitor sees.
      this.countdownEndsAt = null;
      this.deadline = Date.now() + LOBBY_POLL_SECONDS * 1000;
      // Normal for a new game, not a failure — reported as a status rather than an error.
      throw new Waiting(`${field} of ${MIN_FIELD} needed to start — the lobby stays open`);
    }

    if (this.countdownEndsAt === null) {
      // The field is viable, so now the clock means something: when it reaches zero this
      // session locks and plays. Latecomers can still take a seat while it runs — the
      // field is whatever has turned up at the moment of the lock.
      this.countdownEndsAt = Date.now() + LOBBY_SECONDS * 1000;
      this.deadline = this.countdownEndsAt;
      return;
    }

    this.ladder = buildLadder(field);
    this.refundRung = refundRungFor(this.ladder);
    this.alive = this.seats.map((s) => s.player);

    await this.client.program.methods
      .lockField(this.ladder, this.refundRung)
      .accountsPartial({
        config: this.client.pdas.config,
        session: this.client.pdas.session(this.sessionId),
        operator: this.client.operator.publicKey,
      })
      .rpc();

    await this.openRound(1);
  }

  private newRunner(round: number): RoundRunner {
    const rounds = Math.max(1, this.ladder.length - 1);
    return new RoundRunner(
      this.chain,
      round,
      {
        programId: this.file.programId,
        session: this.sessionId,
        round,
        rounds,
        field: this.alive,
      },
      new Map(this.seats.map((s) => [s.player, s.seatNo])),
      this.ladder,
      this.store,
    );
  }

  /**
   * Open a round, at most once.
   *
   * A step that throws part-way is retried on the next tick, and without this guard the
   * retry would build a second runner on top of a round the chain had already opened.
   */
  private async openRound(round: number): Promise<void> {
    const rounds = Math.max(1, this.ladder.length - 1);
    const spec = gameFor(round, rounds);

    if (this.runner && this.round === round && this.runner.state !== "idle") {
      this.openWindow(spec.seconds);
      return;
    }

    const runner = this.newRunner(round);

    // Ask what the chain already did before doing it again. `lock_field` opens round one
    // on its way out of Registration, and a retry after a transient can find the very
    // round it failed on already open.
    const state = await this.chain.state();
    if (state.phase === Phases.Commit && state.currentRound === round) {
      runner.markOpen();
    } else {
      await runner.open();
    }

    // The round is live the moment the chain says so, so put the window up now. What
    // follows is decoration: if it throws, the next tick finds a round that is open and
    // carries on, instead of a House that never noticed the round started.
    this.round = round;
    this.runner = runner;
    this.justOut.clear();
    this.openWindow(spec.seconds);

    // Bots move immediately; a human has the whole window. A bot that cannot get its move
    // in is not a reason to stop the session — it just misses the round.
    const botFor = new Map(this.bots.map((b) => [b.publicKey.toBase58(), b]));
    for (const player of this.alive) {
      const bot = botFor.get(player);
      if (!bot) continue;
      try {
        await runner.submit(this.botMove(bot, round));
      } catch {
        /* missed the round */
      }
    }
  }

  /** Put the move window up, unless it is already up and running. */
  private openWindow(seconds: number): void {
    if (this.phase === "window") return;
    this.phase = "window";
    this.deadline = Date.now() + seconds * 1000;
  }

  /**
   * Has the chain closed this session without us?
   *
   * Returns true once the House has adopted it as finished, so the payout sweep runs and
   * the next lobby opens. Cheap enough to call on every advance: one account read against
   * a loop that would otherwise retry a doomed transaction every three seconds.
   */
  private async adoptIfTerminal(): Promise<boolean> {
    const state = await this.chain.state();
    this.snapshot = state;
    if (state.phase !== Phases.Finished && state.phase !== Phases.Aborted) return false;

    this.phase = "finished";
    this.podiumUntil = 0;
    this.deadline = 0;
    this.runner = undefined;
    return true;
  }

  private async closeWindow(): Promise<void> {
    // A session can end underneath a running round — an operator abort, or a seed that
    // aged out of the sysvar and left the round unresolvable. `resume` already handles
    // this, but `resume` only runs from the lobby, so without the same check here the
    // House drives a session the chain has closed and every instruction it sends is
    // refused, forever.
    if (await this.adoptIfTerminal()) return;

    const runner = this.runner!;
    if (runner.state === "open") await runner.seal();
    const outcome = await runner.settle(`local://session/${this.sessionId}/round-${this.round}`);
    this.store.putOutcome(outcome);
    this.results.push(outcome);

    const survivors = new Set(outcome.survivors);
    this.justOut = new Set(this.alive.filter((p) => !survivors.has(p)));
    this.alive = [...outcome.survivors];

    this.phase = "results";
    this.deadline = Date.now() + RESULTS_SECONDS * 1000;
  }

  /**
   * Results have held long enough; move on.
   *
   * How far the session has got is a question for the chain, not a local counter. A round
   * that opened on chain but threw before its window went up is otherwise
   * indistinguishable from a finished session.
   */
  private async afterResults(): Promise<void> {
    if (await this.adoptIfTerminal()) return;

    const state = await this.chain.state();
    this.snapshot = state;

    const total = Math.max(0, state.ladder.length - 1);
    if (state.settledRound < total) {
      await this.openRound(state.settledRound + 1);
      return;
    }

    await this.chain.finalize();
    this.snapshot = await this.chain.state();
    this.phase = "finished";
    this.podiumUntil = Date.now() + PODIUM_SECONDS * 1000;
    this.deadline = this.podiumUntil;

    await this.settleUp();
  }

  /** How many seats from the closing session are still owed money. */
  private payingOut = 0;

  private cranking = false;
  /** Local throttle, so a one-second poll does not fire a doomed transaction every second. */
  private nextCrankAttempt = 0;
  /** What is queued to burn and not yet destroyed, for display. */
  private reserve = 0n;

  /**
   * Burn the due share of the reserve.
   *
   * The chain holds the real schedule — `crank_burn` refuses anything inside its interval —
   * so this is only a caller, and a failure to call is not a failure to burn. The
   * instruction is permissionless: if the House stops running, any holder can send it and
   * the burn continues without us.
   */
  private async maybeCrankBurn(): Promise<void> {
    if (this.cranking || Date.now() < this.nextCrankAttempt) return;
    this.cranking = true;
    try {
      const burned = await crankBurn(this.client);
      if (burned !== null && burned > 0n) {
        console.log(`[burn] destroyed ${burned} from the reserve`);
      }
      this.reserve = await burnReserveBalance(this.client);
    } catch (error) {
      // Never fatal. The burn is not on the path of anyone's money.
      console.error("[burn] crank failed:", message(error));
    } finally {
      // Re-check on a fixed cadence rather than per poll. Being late costs nothing: the
      // reserve grows in the meantime, so the next crank takes its share of a larger pile.
      this.nextCrankAttempt = Date.now() + CRANK_EVERY_SECONDS * 1000;
      this.cranking = false;
    }
  }

  /**
   * Pay everyone, immediately.
   *
   * Winning is the end of the game, not the start of an errand, and getting your entry
   * back should not depend on noticing that you can. The house sends both the moment a
   * session closes and nobody signs anything to be paid.
   *
   * It runs after the phase has already moved to `finished`, on purpose: the podium goes up
   * the instant the session closes, and payment lands underneath it. A payout that fails
   * cannot hold the screen — or the loop — hostage.
   */
  private async settleUp(): Promise<number> {
    try {
      this.snapshot = await this.chain.state();
      // The session just routed its share in, and this is the moment the results screen is
      // read. Refreshed here rather than on every poll: one call per session, not one per
      // browser tick.
      this.reserve = await burnReserveBalance(this.client).catch(() => this.reserve);
      await this.loadSeats();
      const owed = owedBy(this.snapshot, this.seats);
      if (owed.length === 0) return 0;

      const { failed } = await payOut(this.client, this.sessionId, this.mint, owed);
      this.unpaid = failed.map((one) => one.player);
      for (const one of failed) {
        // Not fatal, and not silent. The instruction is permissionless, so anyone — the
        // house on its next pass, or the player themselves — can still send it.
        console.error(`[payout] ${one.player} was not paid: ${one.reason}`);
      }

      // Counted from the chain, not from what this pass thinks it did. A payment that
      // landed while the House was restarting is still a payment.
      await this.loadSeats();
      return this.seats.filter((seat) => !seat.paid).length;
    } catch (error) {
      console.error("[payout] the pass failed:", message(error));
      return this.seats.filter((seat) => !seat.paid).length || 1;
    }
  }

  private async loadSeats(): Promise<void> {
    this.seats = await retry(() => seatsFor(this.client, this.sessionId));
  }

  /** A bot's move. Seeded, so a session replays, and varied enough to look like a crowd. */
  /** The same brain the standalone runner uses, so a demo bot and a devnet bot play alike. */
  private botMove(bot: Keypair, round: number): SignedPick {
    return botPick(
      {
        programId: this.file.programId,
        session: this.sessionId,
        round,
        rounds: Math.max(1, this.ladder.length - 1),
        seed: this.file.seed,
      },
      bot.publicKey.toBase58(),
      bot.secretKey,
    );
  }

  // ------------------------------------------------------------ the API

  async submitMove(pick: SignedPick): Promise<void> {
    await this.tick();
    if (this.phase !== "window") throw new Error("the window is shut");
    if (Date.now() >= this.deadline) throw new Error("too late — the window just shut");
    await this.runner!.submit(pick);
  }

  /**
   * Build a transaction for the player to sign.
   *
   * The browser never needs the IDL or an Anchor client: the House already has both, so
   * it assembles the instruction and hands back the bytes. The wallet still shows the
   * player exactly what they are approving, and only they can sign it — the House cannot
   * move anyone's tokens.
   */
  async buildTransaction(
    action: "claimSeat" | "paySeat",
    player: Pubkey,
  ): Promise<string> {
    await this.tick();
    const owner = new PublicKey(player);
    const common = {
      session: this.client.pdas.session(this.sessionId),
      seat: this.client.pdas.seat(this.sessionId, owner),
      vault: this.client.pdas.vault(this.sessionId),
    };

    let builder;
    if (action === "claimSeat") {
      builder = this.client.program.methods.claimSeat().accountsPartial({
        ...common,
        playerTokens: getAssociatedTokenAddressSync(this.mint, owner, false, this.tokenProgram),
        mint: this.mint,
        player: owner,
        tokenProgram: this.tokenProgram,
        systemProgram: SystemProgram.programId,
      });
    } else {
      // A payout the house already pushed. This exists only for the case where that push
      // failed — the player can send it themselves, paying their own fee. The destination
      // is still the account they pledged from; being the caller buys no say in where the
      // money goes.
      const seat = this.seats.find((s) => s.player === player);
      if (!seat) throw new Error("no seat in this session");
      builder = this.client.program.methods.paySeat().accountsPartial({
        ...common,
        playerTokens: seat.payoutTokens,
        mint: this.mint,
        caller: owner,
        tokenProgram: this.tokenProgram,
      });
    }

    const transaction = await builder.transaction();
    const { blockhash } = await this.client.connection.getLatestBlockhash();
    transaction.recentBlockhash = blockhash;
    transaction.feePayer = owner;
    return transaction.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
  }

  /** Local only: hand a connected wallet enough to hold and to pledge. */
  async fund(address: Pubkey): Promise<void> {
    if (!DEMO) throw new Error("no faucet outside a demo build");
    const player = new PublicKey(address);
    const need = BigInt(this.file.hold) + BigInt(this.file.entryFee);
    const tokens = getAssociatedTokenAddressSync(this.mint, player, false, this.tokenProgram);

    let held = 0n;
    try {
      held = (await getAccount(this.client.connection, tokens, undefined, this.tokenProgram)).amount;
    } catch {
      /* no token account yet — mintTo creates nothing, so the browser makes it first */
    }
    if (held < need) {
      await mintTo(
        this.client.connection,
        this.client.operator,
        this.mint,
        tokens,
        this.client.operator,
        need - held,
        [],
        undefined,
        this.tokenProgram,
      );
    }

    // Rent and fees, too — a fresh wallet cannot even send the pledge without them.
    if ((await this.client.connection.getBalance(player)) < LAMPORTS_PER_SOL / 10) {
      await this.client.connection.requestAirdrop(player, LAMPORTS_PER_SOL);
    }
  }

  /**
   * What the browser needs to transact against the session running right now.
   *
   * The session changes every time the loop opens a new one, so this ticks first — a
   * browser handed a stale session would sign for a game nobody is in.
   */
  async publicConfig(): Promise<{
    rpc: string;
    programId: string;
    session: number;
    mint: string;
    demo: boolean;
    testKey?: number[];
  }> {
    await this.tick();
    return {
      // NOT `this.file.rpc`. The House's own endpoint is usually a paid one with an API key
      // in the query string, and everything returned here is handed to every visitor's
      // browser. The browser genuinely needs an endpoint — it signs its own `claim_seat` —
      // but it needs a public one, not the key you pay for.
      rpc: this.file.publicRpc,
      programId: this.file.programId,
      session: this.sessionId,
      mint: this.file.mint,
      // So the browser stops offering things the server will refuse. The faucet 404s
      // outside a demo build, and a button that always fails is worse than no button.
      demo: DEMO,
      testKey: this.file.playerKeys?.[0],
    };
  }

  async state(viewer: Pubkey | null): Promise<GameState> {
    await this.tick();
    if (this.sessionId > 0 && (this.phase === "lobby" || this.snapshot === null)) {
      this.snapshot = await this.chain.state();
      await this.loadSeats();
    }

    const state = this.snapshot;
    const last = this.results[this.results.length - 1];
    const aliveSet = new Set(this.alive);
    const rounds = Math.max(1, this.ladder.length - 1);
    const spec = this.round === 0 ? sequenceFor(5)[0]! : gameFor(this.round, rounds);
    const pot = state?.pot ?? 0n;
    const rakeBps = state?.rakeBps ?? this.file.rakeBps;
    const burnBps = state?.burnBps ?? this.file.burnBps;

    return {
      programId: this.file.programId,
      session: this.sessionId,
      mint: this.file.mint,
      ladder: this.ladder,
      capacity: this.file.capacity,
      refundSeats: this.ladder.length ? this.ladder[this.refundRung]! - 3 : 0,

      pot: pot.toString(),
      seeded: (state?.seeded ?? 0n).toString(),
      entryFee: this.file.entryFee,
      holdRequirement: this.file.hold,
      rakeBps,
      burnBps,
      decimals: this.file.decimals,
      projected: this.projected(pot, rakeBps + burnBps),
      rakeTaken: this.phase === "finished" ? (state?.rakeTaken ?? 0n).toString() : null,
      burned: this.phase === "finished" ? (state?.burned ?? 0n).toString() : null,
      burnReserve: this.reserve.toString(),
      escrowed: (state?.escrowed ?? 0n).toString(),
      payingOut: this.payingOut,
      payoutPool: this.phase === "finished" ? (state?.payoutPool ?? 0n).toString() : null,

      phase: this.phase,
      // Null means "no clock", and the browser hides it rather than showing zero. A lobby
      // short of a field has no deadline worth naming: the internal one is just how soon
      // the House looks again.
      deadline:
        this.phase === "finished"
          ? null
          : this.phase === "lobby"
            ? this.countdownEndsAt
            : this.deadline,
      // How long this phase runs, so the progress rail is a fraction of the real thing.
      // The browser used to hard-code 60 for a lobby; raising LOBBY_SECONDS then pinned
      // the rail at full until the clock happened to drop under a minute.
      phaseSeconds:
        this.phase === "lobby"
          ? LOBBY_SECONDS
          : this.phase === "results"
            ? RESULTS_SECONDS
            : this.phase === "finished"
              ? PODIUM_SECONDS
              : spec.seconds,
      round: this.round,
      totalRounds: Math.max(0, this.ladder.length - 1),
      game: { key: spec.key, name: spec.name, rule: spec.rule, seconds: spec.seconds },

      seatsClaimed: this.seats.length,
      aliveCount: this.round === 0 ? this.seats.length : this.alive.length,
      survivorsThisRound: this.ladder[Math.max(this.round, 1)] ?? 0,

      you: viewer ? await this.viewer(viewer, aliveSet, state) : null,
      seats: this.seatViews(viewer, aliveSet),
      lastResult: last ? this.resultView(last, viewer) : null,
      history: this.results.map((r) => {
        const mine = viewer ? r.outcomes.find((o) => o.player === viewer) : undefined;
        return {
          round: r.round,
          name: r.name,
          survived: mine?.survived ?? false,
          detail: mine?.detail ?? "—",
          // A round you were not in is not a round you lost.
          played: mine !== undefined,
        };
      }),
      commitRoot: this.round > 0 ? this.store.rootFor(this.round) : null,
      houseError: this.lastError,
      waiting: this.waiting,
    };
  }

  /**
   * What each place is worth if the session ended on the pot as it stands.
   *
   * Before the field locks the refund tier is unknown, so this reports the podium against
   * the whole distributable — the lobby shows a ceiling.
   */
  private projected(pot: bigint, takeBps: number): [string, string, string] {
    // The rake AND the burn come off before anyone is paid — a projection that counted
    // only the rake would quote a prize the pot cannot cover.
    let net = pot - (pot * BigInt(takeBps)) / 10_000n;
    if (this.ladder.length) {
      const refunds = BigInt(this.ladder[this.refundRung]! - 3) * BigInt(this.file.entryFee);
      net = refunds >= net ? 0n : net - refunds;
    }
    const share = (bps: bigint): string => ((net * bps) / 10_000n).toString();
    return [share(SPLIT[0]!), share(SPLIT[1]!), share(SPLIT[2]!)];
  }

  private seatViews(viewer: Pubkey | null, aliveSet: ReadonlySet<string>): SeatView[] {
    return this.seats.map((s) => ({
      seat: s.seatNo,
      address: s.player,
      alive: this.round === 0 ? true : aliveSet.has(s.player),
      you: viewer !== null && s.player === viewer,
      justOut: this.justOut.has(s.player),
    }));
  }

  private async viewer(
    player: Pubkey,
    aliveSet: ReadonlySet<string>,
    state: SessionState | null,
  ): Promise<Viewer> {
    const seat = this.seats.find((s) => s.player === player);
    let balance = 0n;
    try {
      balance = (
        await getAccount(
          this.client.connection,
          getAssociatedTokenAddressSync(this.mint, new PublicKey(player), false, this.tokenProgram),
          undefined,
          this.tokenProgram,
        )
      ).amount;
    } catch {
      /* no token account yet */
    }

    const need = BigInt(this.file.hold) + BigInt(this.file.entryFee);
    const rank = state ? state.winners.indexOf(player) : -1;
    const won =
      rank >= 0 && state ? ((state.payoutPool * SPLIT[rank]!) / 10_000n).toString() : null;

    return {
      address: player,
      balance: balance.toString(),
      eligible: balance >= need,
      seat: seat?.seatNo ?? null,
      alive: aliveSet.has(player),
      sealed: this.runner?.moveFor(player) ? this.sealedMove(player) : null,
      won,
      paid: seat?.paid ?? false,
      refundDue:
        this.phase === "finished" &&
        seat !== undefined &&
        seat.lastSurvivedRound >= this.refundRung &&
        seat.lastSurvivedRound !== this.ladder.length - 1,
      entryBack: this.file.entryFee,
      escrow: (seat?.escrow ?? 0n).toString(),
    };
  }

  /** What the player sealed this round, read back from the durable store. */
  private sealedMove(player: Pubkey): Move | null {
    const stored = this.store.movesFor(this.round).find((m) => m.player === player);
    return stored?.decoded ?? null;
  }

  private resultView(outcome: RoundOutcome, viewer: Pubkey | null): RoundResultView {
    const outcomes: OutcomeView[] = outcome.outcomes.map((o) => ({
      seat: o.seat,
      address: o.player,
      move: o.move,
      survived: o.survived,
      detail: o.detail,
      rank: o.rank,
      you: viewer !== null && o.player === viewer,
    }));
    return {
      round: outcome.round,
      key: outcome.key,
      name: outcome.name,
      reveal: outcome.reveal,
      outcomes,
      survivorCount: outcome.survivors.length,
      playedCount: outcome.outcomes.length,
    };
  }
}

/**
 * Where the session's configuration comes from.
 *
 * A demo reads `.session.json`, which the local script writes and which carries keys in
 * plaintext next to the source. A deployment reads the environment, so the operator key
 * can come from a secret store and never touch the repo. Mixing the two is how a key ends
 * up committed, so they do not share a path.
 */
function loadConfig(): SessionFile {
  if (DEMO) {
    const path = join(process.cwd(), ".session.json");
    try {
      const file = JSON.parse(readFileSync(path, "utf8")) as SessionFile;
      // The demo's chain is a validator on this machine. There is nothing to protect and
      // nowhere else to point the browser.
      return { ...file, publicRpc: file.rpc };
    } catch {
      throw new Error(`no live game at ${path} — run \`npm run session\` in ../backend first`);
    }
  }

  const need = (name: string): string => {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is not set — a deployment is configured by environment`);
    return value;
  };

  return {
    rpc: need("RPC_URL"),
    // Optional, and it falls back to the cluster's own public endpoint rather than to
    // RPC_URL — a forgotten variable should degrade the browser's throughput, never
    // publish a key. Set it to a second, rate-limited key if that matters.
    publicRpc: process.env.PUBLIC_RPC_URL ?? "https://api.devnet.solana.com",
    programId: need("PROGRAM_ID"),
    mint: need("MINT"),
    treasury: need("TREASURY"),
    // The one secret. Read from the environment so it can come from a secret store, and
    // never from a file beside the code.
    operatorKey: JSON.parse(need("OPERATOR_KEY")) as number[],
    capacity: Number(need("CAPACITY")),
    hold: need("HOLD"),
    entryFee: need("ENTRY_FEE"),
    rakeBps: Number(need("RAKE_BPS")),
    burnBps: Number(process.env.BURN_BPS ?? 0),
    disputeWindow: Number(process.env.DISPUTE_WINDOW ?? 3600),
    decimals: Number(process.env.DECIMALS ?? 9),
    seed: need("PROGRAM_ID"),
  };
}

const CACHE = globalThis as unknown as { __lastThree?: House };

export function house(): House {
  if (!CACHE.__lastThree) CACHE.__lastThree = new House(loadConfig());
  return CACHE.__lastThree;
}
