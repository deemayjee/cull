import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Keypair } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { keccakText, toHexString, type Hex, type Pubkey } from "../src/primitives.js";
import { SqliteMoveStore } from "../src/store.js";
import { RoundRunner, type SeasonContract } from "../src/runner.js";
import { sealRound } from "../src/merkle.js";
import { encodeMove, gameFor, type Move } from "../src/games.js";
import { messageBytes, moveMessage, type SignedPick } from "../src/signing.js";

const PROGRAM_ID: Pubkey = "6DxmNdFbsHS6WEhCzc5zDZWPdbeXgubPftdEv3KD4mR8";
const SESSION = 1;
/** A store is keyed by the program it belongs to, then by session. */
const GAME = PROGRAM_ID;
const LADDER = [8, 5, 3];

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "last-three-store-"));
  dbPath = join(dir, "moves.db");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const accounts = Array.from({ length: 8 }, (_, i) =>
  Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, k) => (k === 31 ? i + 1 : 0))),
);

async function signed(round: number, index: number, move: Move): Promise<SignedPick> {
  const account = accounts[index]!;
  const encoded = encodeMove(gameFor(round, LADDER.length - 1).key, move);
  const salt = `0x${String(index + 1).padStart(64, "7")}` as Hex;
  const unsigned = {
    session: SESSION,
    round,
    player: account.publicKey.toBase58(),
    move: encoded,
    salt,
  };
  const signature = toHexString(
    ed25519.sign(messageBytes(moveMessage(PROGRAM_ID, unsigned)), account.secretKey.slice(0, 32)),
  );
  return {
    ...unsigned,
    decoded: move,
    signature,
    committedAt: Date.now() + index,
  };
}

/** Records what went on chain without needing one. */
function stubContract(): SeasonContract & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    currentRound: async () => 1,
    openCommit: async () => void calls.push("openCommit"),
    postCommitRoot: async () => void calls.push("postCommitRoot"),
    drawSeed: async () => {
      calls.push("drawSeed");
      return keccakText("slot-hash");
    },
    postReveal: async () => void calls.push("postReveal"),
    settleRound: async () => void calls.push("settleRound"),
    finalize: async () => void calls.push("finalize"),
  };
}

const seats = new Map(accounts.map((a, i) => [a.publicKey.toBase58(), i + 1]));
const ctx = (round: number) => ({
  programId: PROGRAM_ID,
  session: SESSION,
  round,
  rounds: LADDER.length - 1,
  field: accounts.map((a) => a.publicKey.toBase58()),
});

const runnerOn = (store: SqliteMoveStore, round: number, contract: SeasonContract) =>
  new RoundRunner(contract, round, ctx(round), seats, LADDER, store);

describe("the move store", () => {
  it("keeps a move across a process that no longer exists", async () => {
    const first = new SqliteMoveStore(dbPath, GAME, SESSION);
    const runner = runnerOn(first, 1, stubContract());
    runner.markOpen();
    await runner.submit(await signed(1, 0, { light: "green" as const }));
    first.close();

    // Nothing of the first process survives but the file.
    const second = new SqliteMoveStore(dbPath, GAME, SESSION);
    const moves = second.movesFor(1);
    expect(moves).toHaveLength(1);
    expect(moves[0]!.decoded).toEqual({ light: "green" as const });
    expect(moves[0]!.seat).toBe(1);
    second.close();
  });

  /**
   * A local node redeploys to the same address every run, so the address alone is not a
   * game's identity. Keying on it handed a fresh game the previous one's moves — and
   * since a stored move is never overwritten, the stale row blocked the real one.
   */
  it("does not hand a redeployed game the previous run's moves", async () => {
    const store = new SqliteMoveStore(dbPath, GAME, SESSION);
    const runner = runnerOn(store, 1, stubContract());
    runner.markOpen();
    await runner.submit(await signed(1, 0, { light: "green" as const }));
    store.putOutcome({ round: 1, name: "x", survivors: [], outcomes: [], reveal: null } as never);
    store.close();

    // Same contract address, next run.
    const next = new SqliteMoveStore(dbPath, GAME, SESSION + 1);
    expect(next.movesFor(1)).toEqual([]);
    expect(next.outcomes()).toEqual([]);

    // And the fresh game can record a move from the same player at the same seat.
    const after = runnerOn(next, 1, stubContract());
    after.markOpen();
    await after.submit(await signed(1, 0, { light: "red" as const }));
    expect(next.movesFor(1)[0]!.decoded).toEqual({ light: "red" as const });
    next.close();
  });

  it("keeps rounds apart", async () => {
    const store = new SqliteMoveStore(dbPath, GAME, SESSION);
    const r1 = runnerOn(store, 1, stubContract());
    r1.markOpen();
    await r1.submit(await signed(1, 0, { light: "green" as const }));

    expect(store.movesFor(1)).toHaveLength(1);
    expect(store.movesFor(2)).toHaveLength(0);
    store.close();
  });

  it("survives a replayed write without duplicating a player", async () => {
    const store = new SqliteMoveStore(dbPath, GAME, SESSION);
    const pick = await signed(1, 0, { light: "green" as const });
    store.putMove(1, { ...pick, seat: 1 });
    store.putMove(1, { ...pick, seat: 1 });
    expect(store.movesFor(1)).toHaveLength(1);
    store.close();
  });
});

describe("resuming a round", () => {
  it("carries an open window's moves into a new runner", async () => {
    const store = new SqliteMoveStore(dbPath, GAME, SESSION);
    const before = runnerOn(store, 1, stubContract());
    before.markOpen();
    for (let i = 0; i < 6; i++) await before.submit(await signed(1, i, { light: i % 2 ? "red" as const : "green" as const }));
    expect(before.pickCount).toBe(6);

    const after = runnerOn(store, 1, stubContract());
    after.restore("open");

    expect(after.pickCount).toBe(6);
    expect(after.hasPickFrom(accounts[3]!.publicKey.toBase58())).toBe(true);
    // Still open, so a straggler can still get a move in.
    await after.submit(await signed(1, 6, { light: "green" as const }));
    expect(after.pickCount).toBe(7);
    store.close();
  });

  /**
   * The whole reason the store exists. Once the root is on chain the moves behind it are
   * the only thing that can produce it again.
   */
  it("rebuilds a sealed round to the very same root", async () => {
    const store = new SqliteMoveStore(dbPath, GAME, SESSION);
    const contract = stubContract();
    const before = runnerOn(store, 1, contract);
    before.markOpen();
    for (let i = 0; i < 8; i++) await before.submit(await signed(1, i, { light: i % 2 ? "red" as const : "green" as const }));
    const sealedRoot = (await before.seal()).root;

    const after = runnerOn(store, 1, stubContract());
    after.restore("sealed");

    const rebuilt = sealRound(1, store.movesFor(1));
    expect(rebuilt.root).toBe(sealedRoot);
    expect(after.state).toBe("sealed");
    store.close();
  });

  it("settles a round the house died in the middle of", async () => {
    const store = new SqliteMoveStore(dbPath, GAME, SESSION);
    const before = runnerOn(store, 1, stubContract());
    before.markOpen();
    for (let i = 0; i < 8; i++) await before.submit(await signed(1, i, { light: i % 2 ? "red" as const : "green" as const }));
    await before.seal();

    const contract = stubContract();
    const after = runnerOn(store, 1, contract);
    after.restore("sealed");
    const outcome = await after.settle("local://replay");

    expect(outcome.survivors).toHaveLength(LADDER[1]!);
    // `drawSeed` reappears because a resumed round re-reads its seed from the chain
    // rather than trusting anything the dead process had in memory.
    expect(contract.calls).toEqual(["postReveal", "drawSeed", "settleRound"]);
    store.close();
  });

  it("does not post a reveal that already went on chain", async () => {
    const store = new SqliteMoveStore(dbPath, GAME, SESSION);
    const before = runnerOn(store, 1, stubContract());
    before.markOpen();
    for (let i = 0; i < 8; i++) await before.submit(await signed(1, i, { light: i % 2 ? "red" as const : "green" as const }));
    await before.seal();

    const contract = stubContract();
    const after = runnerOn(store, 1, contract);
    after.restore("sealed", true);
    await after.settle("local://replay");

    // `postReveal` reverts once the contract has left Reveal, which would strand the game.
    expect(contract.calls).toEqual(["drawSeed", "settleRound"]);
    store.close();
  });

  it("refuses a sealed round whose moves are missing rather than inventing one", () => {
    const store = new SqliteMoveStore(dbPath, GAME, SESSION);
    const runner = runnerOn(store, 1, stubContract());
    expect(() => runner.restore("sealed")).toThrow(/no moves were stored/);
    store.close();
  });

  it("catches a store that disagrees with the root it posted", async () => {
    const store = new SqliteMoveStore(dbPath, GAME, SESSION);
    const before = runnerOn(store, 1, stubContract());
    before.markOpen();
    for (let i = 0; i < 8; i++) await before.submit(await signed(1, i, { light: i % 2 ? "red" as const : "green" as const }));
    await before.seal();

    // A root that does not match what the moves rebuild to means the two have drifted,
    // and settling anyway would publish a reveal nobody's proof verifies against.
    store.putRoot(1, `0x${"ab".repeat(32)}` as Hex);
    const after = runnerOn(store, 1, stubContract());
    expect(() => after.restore("sealed")).toThrow(/but 0xabab/);
    store.close();
  });
});

describe("outcomes", () => {
  it("come back in round order so a restart can still show a player their run", async () => {
    const store = new SqliteMoveStore(dbPath, GAME, SESSION);
    const contract = stubContract();
    const runner = runnerOn(store, 1, contract);
    runner.markOpen();
    for (let i = 0; i < 8; i++) await runner.submit(await signed(1, i, { light: i % 2 ? "red" as const : "green" as const }));
    await runner.seal();
    store.putOutcome(await runner.settle("local://x"));
    store.close();

    const reopened = new SqliteMoveStore(dbPath, GAME, SESSION);
    const outcomes = reopened.outcomes();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.round).toBe(1);
    expect(outcomes[0]!.survivors).toHaveLength(LADDER[1]!);
    reopened.close();
  });
});
