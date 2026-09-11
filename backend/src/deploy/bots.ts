import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
  unpackAccount,
} from "@solana/spl-token";
import { botPick } from "../bot.js";
import { configState, gameClient, tokenProgramFor, type GameClient } from "../solana.js";

/**
 * A field of players for a deployed game.
 *
 * The demo's bots live inside the House, which is right for a laptop and wrong for anything
 * else — a house that plays against its own customers is not a game. These are separate
 * processes holding their own keys, claiming their own seats and posting their own signed
 * moves through the public API. They are indistinguishable from twelve people with wallets,
 * which is the point: what they exercise is the path a real player takes.
 *
 *   npx tsx src/deploy/bots.ts [--fund-only] [--airdrop]
 *
 * For testing a deployment before anyone else is there, and for the cold start — a lobby
 * needs twelve to begin, and the first real twelve will not arrive simultaneously.
 */

const IDL = fileURLToPath(new URL("../../../target/idl/last_three.json", import.meta.url));

const FLAGS = new Set(process.argv.slice(2));
const has = (flag: string): boolean => FLAGS.has(`--${flag}`);

const API = process.env["API_URL"] ?? "http://localhost:3400";
const COUNT = Number(process.env["BOT_COUNT"] ?? 12);
/** Persisted so a restart reuses funded wallets instead of stranding them. */
const KEYS_FILE = process.env["BOT_KEYS"] ?? ".bots.json";
/** Mixed into every move. Change it and the same field plays differently. */
const SEED = process.env["BOT_SEED"] ?? "bots";
/** How many sessions a bot should be able to play before needing a top-up. */
const SESSIONS_OF_RUNWAY = Number(process.env["BOT_RUNWAY"] ?? 20);
/** Below this a bot cannot pay its own transaction fees. */
const MIN_SOL = 0.02;
const TOP_UP_SOL = 0.05;
/**
 * How fast the lobby fills.
 *
 * Configurable because it decides the SIZE of the field, not just the pace. The countdown
 * starts at the twelfth seat and runs for LOBBY_SECONDS, so everything seated after that
 * is what the game is played with — too slow and a 60-bot run locks a field of 30, which
 * is four games instead of five.
 */
const SEATS_PER_SECOND = Number(process.env["SEATS_PER_SECOND"] ?? 0.4);
/**
 * A pause between wallets while funding.
 *
 * The public devnet endpoint (`api.devnet.solana.com`) is shared by everyone and returns
 * 429 long before twelve wallets are funded. Pacing costs seconds; not pacing costs the
 * run. A dedicated RPC — Helius, QuickNode, Triton — makes this setting irrelevant, and
 * is worth having before any serious devnet work.
 */
const RPC_PACE_MS = Number(process.env["RPC_PACE_MS"] ?? 400);
/**
 * How often to ask the API what is happening.
 *
 * Each read advances the House's clock, which reads the chain — so this is a chain poll
 * rate, not a cheap HTTP one. Still comfortably faster than any phase can change.
 */
const POLL_MS = Number(process.env["POLL_MS"] ?? 1500);

const log = (message: string): void => console.log(`\x1b[38;5;198m○ △ □\x1b[0m  ${message}`);
const warn = (message: string): void => console.log(`\x1b[38;5;214m   ⚠\x1b[0m  ${message}`);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const short = (key: PublicKey): string => key.toBase58().slice(0, 4);
/** Solana errors carry a whole simulation log; the first line is the half that says why. */
const why = (error: unknown): string => {
  const text = String(error);
  return text.split("\n")[0] ?? text;
};

/**
 * Retry what the chain will answer differently next time.
 *
 * Rate limits, transient server errors, and an expired blockhash — that last one is not a
 * rejected transaction but a stale reference to a block, and a fresh attempt fetches a
 * fresh one. A transaction the program actually refused is NOT here: it will be refused
 * just as firmly the second time, and should surface immediately rather than after six
 * increasingly slow identical failures.
 */
const TRANSIENT = ["429", "Too Many Requests", "503", "Blockhash not found", "block height exceeded"];

async function rpc<T>(work: () => Promise<T>, attempts = 6): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      const text = String(error);
      const transient = TRANSIENT.some((needle) => text.includes(needle));
      if (!transient || attempt >= attempts) throw error;
      // Doubling, because a fixed retry against a rate limiter is just a slower flood.
      await sleep(500 * 2 ** (attempt - 1));
    }
  }
}

interface StateView {
  session: number;
  phase: "lobby" | "window" | "results" | "finished";
  round: number;
  totalRounds: number;
  seatsClaimed: number;
  payingOut: number;
  /** When the current phase ends. Identifies a window, not just the round it belongs to. */
  deadline: number | null;
  /** Every seat and whether it is still alive — one read covering the whole field. */
  seats: { address: string | null; alive: boolean }[];
  you: { seat: number | null; alive: boolean; sealed: unknown } | null;
}

async function view(address?: PublicKey): Promise<StateView> {
  const url = address ? `${API}/api/state?address=${address.toBase58()}` : `${API}/api/state`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} → ${response.status}`);
  return (await response.json()) as StateView;
}

function loadBots(): Keypair[] {
  if (existsSync(KEYS_FILE)) {
    const saved = JSON.parse(readFileSync(KEYS_FILE, "utf8")) as number[][];
    if (saved.length >= COUNT) {
      log(`reusing ${COUNT} wallets from ${KEYS_FILE}`);
      return saved.slice(0, COUNT).map((k) => Keypair.fromSecretKey(Uint8Array.from(k)));
    }
    // Keep the ones already funded and add to them, rather than abandoning tokens in
    // wallets whose keys we are about to overwrite.
    const kept = saved.map((k) => Keypair.fromSecretKey(Uint8Array.from(k)));
    const added = Array.from({ length: COUNT - saved.length }, () => Keypair.generate());
    const all = [...kept, ...added];
    writeFileSync(KEYS_FILE, JSON.stringify(all.map((b) => [...b.secretKey])));
    log(`kept ${kept.length} wallets and generated ${added.length} more`);
    return all;
  }

  const bots = Array.from({ length: COUNT }, () => Keypair.generate());
  writeFileSync(KEYS_FILE, JSON.stringify(bots.map((b) => [...b.secretKey])));
  log(`generated ${COUNT} wallets → ${KEYS_FILE}`);
  return bots;
}

/**
 * Give every bot enough SOL for fees and enough tokens to play.
 *
 * SOL comes from the operator by transfer rather than from the faucet. Devnet airdrops are
 * rate-limited hard enough that funding twelve wallets fails halfway through more often
 * than it works, and half-funded wallets are worse than none: they claim seats and then
 * cannot move.
 */
async function fund(client: GameClient, bots: Keypair[], mint: PublicKey, tokenProgram: PublicKey): Promise<void> {
  const operator = client.operator;
  const config = await configState(client);
  // The gate is escrowed per session and returned when it closes, so one gate plus n
  // entries covers n sessions — but only if the payouts land, which is why runway is
  // generous rather than exact.
  const target = config.holdRequirement + config.entryFee * BigInt(SESSIONS_OF_RUNWAY);

  if (has("airdrop")) {
    const balance = await client.connection.getBalance(operator.publicKey);
    if (balance < 2 * LAMPORTS_PER_SOL) {
      log("requesting an airdrop for the operator");
      try {
        const signature = await client.connection.requestAirdrop(operator.publicKey, 2 * LAMPORTS_PER_SOL);
        await client.connection.confirmTransaction(signature, "confirmed");
      } catch (error) {
        warn(`airdrop refused (${String(error)}) — fund the operator manually and re-run`);
      }
    }
  }

  const operatorSol = (await client.connection.getBalance(operator.publicKey)) / LAMPORTS_PER_SOL;
  const needed = COUNT * TOP_UP_SOL;
  if (operatorSol < needed) {
    throw new Error(
      `the operator holds ${operatorSol.toFixed(3)} SOL but needs about ${needed.toFixed(2)} to fund ${COUNT} bots`,
    );
  }

  let done = 0;
  for (const bot of bots) {
    // Two reads and at most one write per wallet. The obvious version — balance, create
    // the token account, read it back, mint — is seven round trips, and a public devnet
    // endpoint answers the seventh with a 429 somewhere around the third wallet.
    const ata = getAssociatedTokenAddressSync(mint, bot.publicKey, false, tokenProgram);
    const [lamports, ataInfo] = await rpc(() =>
      Promise.all([
        client.connection.getBalance(bot.publicKey),
        client.connection.getAccountInfo(ata),
      ]),
    );
    // Decoded from the account we already fetched rather than asked for again.
    const held = ataInfo ? unpackAccount(ata, ataInfo, tokenProgram).amount : 0n;

    const work = new Transaction();
    if (lamports / LAMPORTS_PER_SOL < MIN_SOL) {
      work.add(
        SystemProgram.transfer({
          fromPubkey: operator.publicKey,
          toPubkey: bot.publicKey,
          lamports: Math.round(TOP_UP_SOL * LAMPORTS_PER_SOL),
        }),
      );
    }
    if (!ataInfo) {
      work.add(
        createAssociatedTokenAccountInstruction(
          operator.publicKey,
          ata,
          bot.publicKey,
          mint,
          tokenProgram,
        ),
      );
    }
    if (held < target) {
      // Needs the operator to still hold mint authority, which is true of a throwaway
      // devnet mint and false of anything real. Against a real mint, transfer instead.
      work.add(
        createMintToInstruction(mint, ata, operator.publicKey, target - held, [], tokenProgram),
      );
    }

    if (work.instructions.length > 0) {
      await rpc(() =>
        sendAndConfirmTransaction(client.connection, work, [operator], { commitment: "confirmed" }),
      );
    }
    done += 1;
    process.stdout.write(`\r   funded ${done}/${bots.length} — ${short(bot.publicKey)}   `);
    await sleep(RPC_PACE_MS);
  }
  process.stdout.write("\r");
  log(`${COUNT} wallets funded — ${target} base units each`);
}

/** Take a seat. The same instruction a browser sends, signed by the bot's own key. */
async function claimSeat(client: GameClient, bot: Keypair, session: number, mint: PublicKey, tokenProgram: PublicKey): Promise<void> {
  await client.program.methods
    .claimSeat()
    .accountsPartial({
      session: client.pdas.session(session),
      seat: client.pdas.seat(session, bot.publicKey),
      vault: client.pdas.vault(session),
      playerTokens: getAssociatedTokenAddressSync(mint, bot.publicKey, false, tokenProgram),
      mint,
      player: bot.publicKey,
      tokenProgram,
      systemProgram: SystemProgram.programId,
    })
    .signers([bot])
    .rpc();
}

async function postMove(programId: string, bot: Keypair, session: number, round: number, rounds: number): Promise<void> {
  const pick = botPick(
    { programId, session, round, rounds, seed: SEED },
    bot.publicKey.toBase58(),
    bot.secretKey,
  );
  const response = await fetch(`${API}/api/move`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(pick),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `move rejected with ${response.status}`);
  }
}

async function main(): Promise<void> {
  const rpc = process.env["RPC_URL"];
  const programId = process.env["PROGRAM_ID"];
  const operatorKey = process.env["OPERATOR_KEY"];
  if (!rpc || !programId || !operatorKey) {
    throw new Error("RPC_URL, PROGRAM_ID and OPERATOR_KEY must all be set");
  }

  const operator = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(operatorKey) as number[]));
  const bare = gameClient(rpc, IDL, operator);
  const config = await configState(bare);
  const mint = new PublicKey(config.mint);
  const tokenProgram = await tokenProgramFor(bare.connection, mint);
  const client = gameClient(rpc, IDL, operator, "confirmed", tokenProgram);

  log(`cluster ${rpc}`);
  log(`mint ${config.mint}`);
  log(`api ${API}`);

  const bots = loadBots();
  await fund(client, bots, mint, tokenProgram);
  if (has("fund-only")) return;

  // Seats claimed per session, so a new session starts from an empty set rather than
  // believing everyone is already in.
  let seated = new Set<string>();
  let session = 0;
  let lobbyOpenedAt = Date.now();
  /** One move per bot per round; the API rejects a second, but not sending it is cheaper. */
  let moved = new Set<string>();
  let round = 0;
  /** session:round:deadline — changes whenever a new move window opens. */
  let windowKey = "";

  log(`playing — ${COUNT} wallets, ctrl-c to stop`);

  for (;;) {
    try {
      const state = await view();

      if (state.session !== session) {
        session = state.session;
        seated = new Set();
        moved = new Set();
        round = 0;
        lobbyOpenedAt = Date.now();
        log(`session ${session} — lobby open`);
      }

      // Keyed on the WINDOW, not the round. A House that restarts mid-round reopens the
      // same round with a fresh deadline, and moves posted to the process it replaced are
      // gone. Remembering "I played round 1" across that boundary means never playing it
      // again — the field goes quiet and the round can never reach its survivor count.
      const key = `${state.session}:${state.round}:${state.deadline ?? 0}`;
      if (key !== windowKey) {
        windowKey = key;
        round = state.round;
        moved = new Set();
      }

      if (state.phase === "lobby" && state.payingOut === 0) {
        // Staggered, not all at once: a lobby that fills instantly tells you nothing about
        // how one behaves while it is filling, and that is the state most players see.
        const elapsed = (Date.now() - lobbyOpenedAt) / 1000;
        const want = Math.min(bots.length, Math.floor(elapsed * SEATS_PER_SECOND));
        for (const bot of bots.slice(0, want)) {
          const id = bot.publicKey.toBase58();
          if (seated.has(id)) continue;
          seated.add(id);
          try {
            await claimSeat(client, bot, session, mint, tokenProgram);
            log(`  seat ${seated.size} → ${short(bot.publicKey)}`);
          } catch (error) {
            // Most often a seat already claimed after a restart, which is fine. Anything
            // else is worth seeing but not worth stopping for.
            warn(`${short(bot.publicKey)} could not take a seat: ${why(error)}`);
          }
        }
      }

      if (state.phase === "window" && state.round > 0) {
        const rounds = Math.max(1, state.totalRounds);
        // Who is still in, taken from the field the state call already carried. Asking the
        // API once per bot instead would be twelve reads a second, and every one of them
        // makes the House hit the chain.
        const alive = new Set(
          state.seats.filter((seat) => seat.alive && seat.address).map((seat) => seat.address!),
        );
        for (const bot of bots) {
          const id = bot.publicKey.toBase58();
          if (moved.has(id)) continue;
          if (!alive.has(id)) {
            moved.add(id);
            continue;
          }
          try {
            await postMove(programId, bot, session, state.round, rounds);
            moved.add(id);
          } catch (error) {
            warn(`${short(bot.publicKey)} round ${state.round}: ${why(error)}`);
          }
        }
      }
    } catch (error) {
      // The API being briefly unreachable is not a reason to stop playing; the next pass
      // picks up wherever the game got to.
      warn(why(error));
    }
    await sleep(POLL_MS);
  }
}

main().catch((error: unknown) => {
  console.error(`\n\x1b[38;5;203m   ✕\x1b[0m  ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
