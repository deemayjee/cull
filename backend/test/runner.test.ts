import { beforeEach, describe, expect, it } from "vitest";
import { Keypair } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { keccakText, toHexString, type Hex, type Pubkey } from "../src/primitives.js";
import { messageBytes, moveMessage, type SignedPick } from "../src/signing.js";
import { verifyProof } from "../src/merkle.js";
import { BRIDGE_STEPS, encodeMove, gameFor, sequenceFor, type Move } from "../src/games.js";
import { RoundRunner, type SeasonContract } from "../src/runner.js";

const PROGRAM_ID: Pubkey = "6DxmNdFbsHS6WEhCzc5zDZWPdbeXgubPftdEv3KD4mR8";
const SESSION = 1;
/** A short ladder so a round runs without seating a hundred wallets. */
const LADDER = [8, 4, 2];

class FakeSeason implements SeasonContract {
  readonly calls: string[] = [];
  root: Hex | undefined;
  seed: Hex | undefined;
  uri: string | undefined;
  survivors: readonly Pubkey[] | undefined;

  async currentRound(): Promise<number> {
    return 1;
  }
  async openCommit(): Promise<void> {
    this.calls.push("openCommit");
  }
  async postCommitRoot(root: Hex): Promise<void> {
    this.calls.push("postCommitRoot");
    this.root = root;
  }
  /**
   * A seed the house could not have chosen, standing in for a slot hash.
   *
   * Deliberately unrelated to the root: a fake that returned the root would let a
   * regression reintroducing root-as-seed pass every test in this file.
   */
  async drawSeed(): Promise<Hex> {
    this.calls.push("drawSeed");
    this.seed ??= keccakText(`slot-hash:${this.calls.length}`);
    return this.seed;
  }
  async postReveal(uri: string): Promise<void> {
    this.calls.push("postReveal");
    this.uri = uri;
  }
  async settleRound(survivors: readonly Pubkey[]): Promise<void> {
    this.calls.push("settleRound");
    this.survivors = survivors;
  }
  async finalize(): Promise<void> {
    this.calls.push("finalize");
  }
}

const accounts: Keypair[] = Array.from({ length: 8 }, (_, i) =>
  Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, k) => (k === 31 ? i + 1 : 0))),
);

async function signMove(
  account: Keypair,
  decoded: Move,
  round = 1,
  encodeAs?: string[],
): Promise<SignedPick> {
  const key = encodeAs ? "red_light" : decoded.panels ? "glass_bridge" : gameFor(round, 5).key;
  const move = encodeAs ?? encodeMove(key, decoded);
  const salt = keccakText(`salt-${account.publicKey.toBase58()}-${round}`);
  const unsigned = { session: SESSION, round, player: account.publicKey.toBase58(), move, salt };
  const signature = toHexString(
    ed25519.sign(messageBytes(moveMessage(PROGRAM_ID, unsigned)), account.secretKey.slice(0, 32)),
  );
  return { ...unsigned, decoded, signature, committedAt: Date.now() };
}

let contract: FakeSeason;
let runner: RoundRunner;

beforeEach(() => {
  contract = new FakeSeason();
  runner = new RoundRunner(
    contract,
    1,
    { programId: PROGRAM_ID, session: SESSION, round: 1, rounds: LADDER.length - 1, field: accounts.map((a) => a.publicKey.toBase58()) },
    new Map(accounts.map((a, i) => [a.publicKey.toBase58(), i + 1])),
    LADDER,
  );
});

async function submitAll(): Promise<void> {
  await runner.open();
  for (const [i, account] of accounts.entries()) {
    await runner.submit(await signMove(account, { light: "green" as const }));
  }
}

describe("the move window", () => {
  it("refuses moves before the round opens", async () => {
    await expect(runner.submit(await signMove(accounts[0]!, { light: "green" }))).rejects.toThrow(
      /not accepting moves \(idle\)/,
    );
  });

  it("refuses moves once the root is posted", async () => {
    await submitAll();
    await runner.seal();
    await expect(runner.submit(await signMove(accounts[0]!, { light: "green" }))).rejects.toThrow(
      /not accepting moves \(sealed\)/,
    );
  });

  it("rejects a signature that does not verify for the player", async () => {
    await runner.open();
    const pick = await signMove(accounts[0]!, { light: "green" });
    await expect(runner.submit({ ...pick, player: accounts[1]!.publicKey.toBase58() })).rejects.toThrow(
      /signature does not verify/,
    );
  });

  it("rejects a move the game itself would refuse", async () => {
    await runner.open();
    await expect(runner.submit(await signMove(accounts[0]!, { light: "amber" as never }, 1, ["light", "amber"]))).rejects.toThrow(
      /run on green or freeze on red/,
    );
  });

  it("rejects a player who is not in the field", async () => {
    await runner.open();
    const outsider = Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => 9));
    await expect(runner.submit(await signMove(outsider, { light: "green" }))).rejects.toThrow(/is not alive/);
  });

  it("rejects a second move from the same player", async () => {
    await runner.open();
    await runner.submit(await signMove(accounts[0]!, { light: "green" }));
    await expect(runner.submit(await signMove(accounts[0]!, { light: "red" }))).rejects.toThrow(
      /already sealed/,
    );
  });

  it("rejects a move aimed at another round", async () => {
    await runner.open();
    // Encoded explicitly: round 2 is a different game, so encodeMove would produce a
    // round-2 shape rather than the light this test is about.
    await expect(
      runner.submit(await signMove(accounts[0]!, { light: "green" }, 2, ["light", "green"])),
    ).rejects.toThrow(/for round 2, not 1/);
  });
});

describe("sealing", () => {
  it("posts the root before anything is revealed", async () => {
    await submitAll();
    const sealed = await runner.seal();
    expect(contract.root).toBe(sealed.root);
    expect(contract.calls).toEqual(["openCommit", "postCommitRoot", "drawSeed"]);
  });

  it("refuses to seal a round too thin to fill the rung", async () => {
    await runner.open();
    for (let i = 0; i < 3; i++) {
      await runner.submit(await signMove(accounts[i]!, { light: "green" as const }));
    }
    await expect(runner.seal()).rejects.toThrow(/only 3 moves.*needs 4 survivors/);
    expect(contract.root).toBeUndefined();
  });

  it("refuses to settle before sealing", async () => {
    await submitAll();
    await expect(runner.settle("local://x")).rejects.toThrow(/not sealed/);
  });
});

describe("the reveal payload", () => {
  it("gives every player a proof that checks against the posted root", async () => {
    await submitAll();
    const sealed = await runner.seal();
    const payload = runner.revealPayload();

    expect(payload.root).toBe(sealed.root);
    expect(payload.moves).toHaveLength(8);
    for (const entry of payload.moves) {
      const index = sealed.picks.findIndex((p) => p.player === entry.player);
      expect(verifyProof(sealed.leaves[index]!, entry.proof, sealed.root)).toBe(true);
    }
  });

  it("publishes signatures so anyone can check the moves are the players' own", async () => {
    await submitAll();
    await runner.seal();
    for (const entry of runner.revealPayload().moves) {
      expect(entry.signature).toMatch(/^0x[0-9a-f]{128}$/i);
    }
  });
});

/**
 * The wedge.
 *
 * A four-round game hung at its last round. Three separate call sites asked which game a
 * round plays without saying how long the game was, so all three answered from the
 * five-round sequence: the bots played Marbles, the validator checked for Marbles, and
 * the runner scored the Glass Bridge. Every move was rejected, the round could never be
 * sealed, and the retry then built a fresh runner over a round the chain had already
 * opened.
 */
describe("regression: a four-round game", () => {
  const SHORT_LADDER = [8, 6, 5, 4, 3]; // four rounds

  function shortRunner(round: number): RoundRunner {
    return new RoundRunner(
      new FakeSeason(),
      round,
      {
        programId: PROGRAM_ID,
        session: SESSION,
        round,
        rounds: SHORT_LADDER.length - 1,
        field: accounts.map((a) => a.publicKey.toBase58()),
      },
      new Map(accounts.map((a, i) => [a.publicKey.toBase58(), i + 1])),
      SHORT_LADDER,
    );
  }

  it("plays the Bridge in round four, not Marbles", () => {
    expect(gameFor(4, 4).key).toBe("glass_bridge");
    // The value the old default produced, and the reason nothing matched.
    expect(gameFor(4, 5).key).toBe("marbles");
  });

  it("asks the same question of every call site and gets the same answer", () => {
    for (let rounds = 1; rounds <= 5; rounds++) {
      const seq = sequenceFor(rounds);
      for (let round = 1; round <= rounds; round++) {
        expect(gameFor(round, rounds).key).toBe(seq[round - 1]!.key);
      }
    }
  });

  it("takes the move the round actually asks for", async () => {
    const runner = shortRunner(4);
    runner.markOpen();
    const panels = Array.from({ length: BRIDGE_STEPS }, () => "L" as const);
    await runner.submit(await signMove(accounts[0]!, { panels }, 4));
    expect(runner.pickCount).toBe(1);
  });

  it("rejects a move meant for a different game — which is what happened to the bots", async () => {
    const runner = shortRunner(4);
    runner.markOpen();
    // A Marbles move, as the five-round default would have produced for round four.
    await expect(
      runner.submit(await signMove(accounts[0]!, { parity: "odd" }, 4, ["parity", "odd"])),
    ).rejects.toThrow(/all 8 panels/);
  });

  it("takes the whole field through the last round and seals it", async () => {
    const runner = shortRunner(4);
    runner.markOpen();
    const panels = Array.from({ length: BRIDGE_STEPS }, () => "L" as const);
    for (const account of accounts) {
      await runner.submit(await signMove(account, { panels }, 4));
    }
    const sealed = await runner.seal();
    expect(sealed.picks).toHaveLength(accounts.length);

    const outcome = await runner.settle("local://x");
    expect(outcome.key).toBe("glass_bridge");
    expect(outcome.survivors).toHaveLength(3);
  });
});

/**
 * The second half of the wedge: a step that throws is retried, and the retry must not
 * replace a runner the chain has already opened.
 */
describe("regression: opening a round twice", () => {
  it("refuses to reopen a round that is already live", async () => {
    await runner.open();
    await expect(runner.open()).rejects.toThrow(/already opened/);
    await expect(async () => runner.markOpen()).rejects.toThrow(/already opened/);
    expect(runner.state).toBe("open");
  });

  it("keeps the moves it already took", async () => {
    await submitAll();
    expect(runner.pickCount).toBe(8);
    await expect(runner.open()).rejects.toThrow(/already opened/);
    expect(runner.pickCount).toBe(8);
    expect(runner.state).toBe("open");
  });
});

describe("settlement", () => {
  it("runs the full sequence in order and records survivors", async () => {
    await submitAll();
    await runner.seal();
    const outcome = await runner.settle("local://round-1");

    // The order is the fairness property, not a formality. The root fixes what was played
    // before the seed decides what happens, and the seed is drawn before anything is
    // revealed — so nothing about the outcome is knowable while it could still be changed.
    expect(contract.calls).toEqual([
      "openCommit",
      "postCommitRoot",
      "drawSeed",
      "postReveal",
      "settleRound",
    ]);
    expect(contract.uri).toBe("local://round-1");
    expect(outcome.survivors).toHaveLength(4);
    expect(contract.survivors).toEqual(outcome.survivors);
    expect(["red", "green"]).toContain(outcome.reveal.light);
    expect(runner.state).toBe("settled");
  });

  it("does not send a survivor set the contract would reject", async () => {
    const wrong = new RoundRunner(
      contract,
      1,
      { programId: PROGRAM_ID, session: SESSION, round: 1, rounds: LADDER.length - 1, field: accounts.map((a) => a.publicKey.toBase58()) },
      new Map(accounts.map((a, i) => [a.publicKey.toBase58(), i + 1])),
      [8, 99, 2], // rung larger than the field
    );
    await wrong.open();
    for (const [i, account] of accounts.entries()) {
      await wrong.submit(await signMove(account, { light: "green" as const }));
    }
    await expect(wrong.seal()).rejects.toThrow(/only 8 moves.*needs 99 survivors/);
  });

  it("refuses to open the same round twice", async () => {
    await runner.open();
    await expect(runner.open()).rejects.toThrow(/already opened/);
  });
});
