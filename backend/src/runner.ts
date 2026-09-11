import type { Hex, Pubkey } from "./primitives.js";
import { getProof, sealRound, type SealedRound } from "./merkle.js";
import { validatePick, type PickContext, type SignedPick } from "./signing.js";
import { gameFor, resolveRound, type GameSpec, type RoundOutcome, type Submission } from "./games.js";
import { MemoryMoveStore, type MoveStore, type StoredPick } from "./store.js";

/**
 * Drives one round from open to settlement.
 *
 * The ordering here is the whole security model, so it is enforced rather than
 * documented: moves are only accepted while the window is open, the root goes on chain
 * before anything is revealed, the move set is published after, and the survivor list
 * is checked against the ladder before it is sent to a contract that would revert on it
 * in front of the whole field.
 */

/**
 * The contract, as this round needs it.
 *
 * Every call carries the session because one contract now runs all of them; the caller
 * binds a session once and this interface never sees the id.
 */
export interface SeasonContract {
  currentRound(): Promise<number>;
  openCommit(): Promise<void>;
  postCommitRoot(root: Hex): Promise<void>;
  /**
   * Fix this round's randomness and hand it back.
   *
   * Idempotent: a round whose seed is already drawn returns the one it has, because a
   * seed that could be redrawn would be a seed the house could shop for.
   */
  drawSeed(): Promise<Hex>;
  postReveal(uri: string): Promise<void>;
  settleRound(survivors: readonly Pubkey[]): Promise<void>;
  finalize(): Promise<void>;
}

export interface RevealPayload {
  readonly round: number;
  readonly root: Hex;
  readonly moves: readonly {
    player: Pubkey;
    move: readonly string[];
    salt: Hex;
    signature: Hex;
    proof: Hex[];
  }[];
}

export type RoundPhase = "idle" | "open" | "sealed" | "settled";

export class RoundRunner {
  private readonly picks = new Map<string, StoredPick>();
  private sealed: SealedRound | undefined;
  /** Drawn on chain at seal time. Undefined until then, and re-read on a resume. */
  private seed: Hex | undefined;
  private phase: RoundPhase = "idle";
  /** Set when resuming a round whose reveal already went on chain. */
  private revealPosted = false;
  readonly spec: GameSpec;

  constructor(
    private readonly contract: SeasonContract,
    readonly round: number,
    private readonly ctx: PickContext,
    private readonly seats: ReadonlyMap<string, number>,
    private readonly ladder: readonly number[],
    /** Where moves go the instant they are accepted. Defaults to forgetting them. */
    private readonly store: MoveStore = new MemoryMoveStore(),
  ) {
    this.rounds = ladder.length - 1;
    this.spec = gameFor(round, this.rounds);
  }

  /** How many rounds this game runs. Derived from the ladder, never assumed. */
  readonly rounds: number;

  get state(): RoundPhase {
    return this.phase;
  }

  get pickCount(): number {
    return this.picks.size;
  }

  hasPickFrom(player: Pubkey): boolean {
    return this.picks.has(player);
  }

  moveFor(player: Pubkey): readonly string[] | null {
    return this.picks.get(player)?.move ?? null;
  }

  /** Open the window on chain, then start accepting moves. */
  async open(): Promise<void> {
    if (this.phase !== "idle") throw new Error(`round ${this.round} already opened`);
    await this.contract.openCommit();
    this.phase = "open";
  }

  /**
   * Start accepting moves for a round the chain has already opened.
   *
   * `Season.lockField` opens round one as part of fixing the ladder, so calling
   * `openCommit` for it would revert — the contract is in Commit, not Settle.
   */
  markOpen(): void {
    if (this.phase !== "idle") throw new Error(`round ${this.round} already opened`);
    this.phase = "open";
  }

  /**
   * Accept a move — and put it beyond the reach of a crash before saying so.
   *
   * The store write happens before the in-memory map, and both happen before this
   * resolves, so a move the player was told was accepted is a move that survives. Doing
   * it the other way round leaves a window in which the field believes it has committed
   * to something the house can no longer produce.
   */
  async submit(pick: SignedPick): Promise<void> {
    if (this.phase !== "open") throw new Error(`round ${this.round} is not accepting moves (${this.phase})`);
    await validatePick({ ...this.ctx, rounds: this.rounds }, pick, new Set(this.picks.keys()));

    const seat = this.seats.get(pick.player);
    if (seat === undefined) throw new Error(`${pick.player} holds no seat`);

    const stored: StoredPick = { ...pick, seat };
    this.store.putMove(this.round, stored);
    this.picks.set(pick.player, stored);
  }

  /**
   * Rebuild a round that was already running before the house was restarted.
   *
   * The chain says which phase the round is in; the store hands back the moves. For a
   * round whose root is already posted this reconstructs the identical tree — `sealRound`
   * orders by player address, so the root does not depend on the order moves arrived or
   * the order the database returns them — which is what makes a round that was sealed but
   * not settled recoverable rather than lost.
   */
  restore(phase: "open" | "sealed", revealPosted = false): void {
    if (this.phase !== "idle") throw new Error(`round ${this.round} already opened`);
    this.revealPosted = revealPosted;

    for (const pick of this.store.movesFor(this.round)) {
      this.picks.set(pick.player, pick);
    }

    if (phase === "sealed") {
      if (this.picks.size === 0) {
        throw new Error(`round ${this.round} is sealed on chain but no moves were stored`);
      }
      this.sealed = sealRound(this.round, [...this.picks.values()]);

      const posted = this.store.rootFor(this.round);
      if (posted && posted !== this.sealed.root) {
        throw new Error(
          `round ${this.round} rebuilt to ${this.sealed.root}, but ${posted} was posted`,
        );
      }
    }

    this.phase = phase;
  }

  /**
   * Shut the window, pin the root, and draw the seed.
   *
   * Two separate commitments, and the order is the point. The root fixes WHAT was played,
   * and the house computes it — so it cannot also be what decides the outcome, or a house
   * that runs players could grind it. The seed comes second, from a slot that had not
   * happened when the root went up, and it is the thing the doll's turning point, the team
   * draw and the safe panels are all derived from.
   */
  async seal(): Promise<SealedRound> {
    if (this.phase !== "open") throw new Error(`round ${this.round} is not open`);

    const required = this.ladder[this.round];
    if (required === undefined) throw new Error(`round ${this.round} is not on the ladder`);
    if (this.picks.size < required) {
      // Missing the window is elimination, but if too few players moved there is no way
      // to fill the rung the contract demands.
      throw new Error(
        `only ${this.picks.size} moves in round ${this.round}, ladder needs ${required} survivors`,
      );
    }

    this.sealed = sealRound(this.round, [...this.picks.values()]);
    // Recorded before the transaction, not after: a root that lands on chain while the
    // house is dying still has to be checkable against the one we rebuild later.
    this.store.putRoot(this.round, this.sealed.root);
    await this.contract.postCommitRoot(this.sealed.root);
    this.seed = await this.contract.drawSeed();
    this.phase = "sealed";
    return this.sealed;
  }

  /** Everything the field needs to check the round for themselves. */
  revealPayload(): RevealPayload {
    const sealed = this.requireSealed();
    return {
      round: sealed.round,
      root: sealed.root,
      moves: sealed.picks.map((pick, index) => {
        const signed = this.picks.get(pick.player)!;
        return {
          player: pick.player,
          move: pick.move,
          salt: pick.salt,
          signature: signed.signature,
          proof: getProof(sealed.tree, index),
        };
      }),
    };
  }

  /**
   * Resolve the game and record who survived.
   *
   * Scored from the sealed set, not the live map, so a move that somehow arrived after
   * the root cannot influence anything.
   */
  async settle(uri: string): Promise<RoundOutcome> {
    if (this.phase !== "sealed") throw new Error(`round ${this.round} is not sealed`);
    const sealed = this.requireSealed();
    // A resumed round may already be past Reveal on chain; posting again reverts.
    if (!this.revealPosted) await this.contract.postReveal(uri);

    const submissions: Submission[] = sealed.picks.map((pick) => {
      const signed = this.picks.get(pick.player)!;
      return { player: pick.player, seat: signed.seat, move: signed.decoded };
    });

    const required = this.ladder[this.round]!;
    // The seed, not the root. A resumed round re-reads it rather than recomputing, because
    // the chain is the only place it was ever decided.
    const seed = this.seed ?? (await this.contract.drawSeed());
    const outcome = resolveRound(this.spec, submissions, seed, required);
    assertMatchesLadder(outcome, this.ladder);

    await this.contract.settleRound(outcome.survivors);
    this.phase = "settled";
    return outcome;
  }

  private requireSealed(): SealedRound {
    if (!this.sealed) throw new Error(`round ${this.round} has not been sealed`);
    return this.sealed;
  }
}

/**
 * Guard the contract call.
 *
 * `Season.settleRound` reverts on a wrong count, and a revert at the moment of
 * elimination is a far worse failure than throwing here.
 */
export function assertMatchesLadder(outcome: RoundOutcome, ladder: readonly number[]): void {
  const expected = ladder[outcome.round];
  if (expected === undefined) throw new Error(`round ${outcome.round} is not on the ladder`);
  if (outcome.survivors.length !== expected) {
    throw new Error(
      `round ${outcome.round} produced ${outcome.survivors.length} survivors, ladder demands ${expected}`,
    );
  }
  const unique = new Set(outcome.survivors.map((a) => a));
  if (unique.size !== outcome.survivors.length) {
    throw new Error(`round ${outcome.round} survivor list contains duplicates`);
  }
}
