import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SYSVAR_RENT_PUBKEY,
  SYSVAR_SLOT_HASHES_PUBKEY,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  createMint,
  createMintToInstruction,
  createTransferCheckedInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
  getMint,
} from "@solana/spl-token";

/**
 * The suite runs on Token-2022.
 *
 * The program takes the token interface, so it accepts either program — and this is the
 * one worth testing, because it is what most launches mint today and because it is the
 * stricter of the two: `transfer_checked` everywhere, and an associated token address that
 * differs from the classic derivation for the same wallet and mint.
 */
const TOKEN_PROGRAM_ID = TOKEN_2022_PROGRAM_ID;
import { BN, gameClient, openSession, type GameClient } from "../src/solana.js";

/**
 * What the program refuses.
 *
 * The other suites cover what the game decides — the ladder, the five games, the round
 * loop. None of that is enforcement. This one is the attack table: every check in the
 * program that stands between an operator with a hot key and the pot, exercised against a
 * real validator rather than argued about in a comment.
 *
 * The shape of each test is deliberately the same. Set up a position an attacker would
 * want, take the shot, and assert on the specific error — not merely that something threw,
 * because a typo'd account also throws and would make a hollow test look green.
 *
 * It needs `cargo build-sbf --arch v3` to have produced the program, and it runs its own
 * validator on its own ports so it can sit alongside a local game.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PROGRAM_SO = `${ROOT}/target/deploy/last_three.so`;
const IDL = `${ROOT}/target/idl/last_three.json`;
const LEDGER = `${ROOT}/.test-ledger`;
const PROGRAM_ID = "6DxmNdFbsHS6WEhCzc5zDZWPdbeXgubPftdEv3KD4mR8";

// Deliberately not the demo's ports, so a game can be running while these pass.
const RPC_PORT = 8999;
const FAUCET_PORT = 9910;
const GOSSIP_PORT = 8310;
const RPC = `http://127.0.0.1:${RPC_PORT}`;

const DECIMALS = 6;
const unit = 10n ** BigInt(DECIMALS);
const HOLD = 50_000n * unit;
const ENTRY = 10_000n * unit;
const RAKE_BPS = 500;
const BURN_BPS = 100;
const PAYOUT_BPS = [5000, 3000, 2000];
/** The production rate. The interval is not: a day per crank would be untestable. */
const BURN_RATE_BPS = 2000;
const BURN_INTERVAL = 1;

/** The smallest legal game: twelve in, two cuts, three out. */
const FIELD = 12;
const LADDER = [12, 6, 3];
/** Rung 1 is the six — three of whom miss the podium and get their entry back. */
const REFUND_RUNG = 1;

let validator: ChildProcess;
let client: GameClient;
let operator: Keypair;
let mint: PublicKey;
let treasury: Keypair;
let treasuryTokens: PublicKey;
let players: Keypair[];
/** Someone with money and no authority. Every permission test uses them. */
let stranger: Keypair;

// ---------------------------------------------------------------- harness

interface TermOverrides {
  treasury?: PublicKey;
  holdRequirement?: bigint;
  entryFee?: bigint;
  rakeBps?: number;
  burnBps?: number;
  capacity?: number;
  disputeWindow?: number;
  maxDuration?: number;
  payoutBps?: number[];
}

const terms = (over: TermOverrides = {}) => ({
  treasury: over.treasury ?? treasury.publicKey,
  holdRequirement: new BN((over.holdRequirement ?? HOLD).toString()),
  entryFee: new BN((over.entryFee ?? ENTRY).toString()),
  rakeBps: over.rakeBps ?? RAKE_BPS,
  burnBps: over.burnBps ?? BURN_BPS,
  capacity: over.capacity ?? 100,
  // One second, so a settlement can be finalised without the suite crawling. The window
  // being short does not make it absent — `finalize` still refuses inside it.
  disputeWindow: new BN(over.disputeWindow ?? 1),
  maxDuration: new BN(over.maxDuration ?? 86_400),
  payoutBps: over.payoutBps ?? PAYOUT_BPS,
});

/**
 * Assert on the error, not merely on failure.
 *
 * A test that only checks "it threw" passes when the transaction fails for a reason that
 * has nothing to do with the defence being tested — a wrong account, a stale blockhash.
 * Naming the code is what makes the test mean something.
 */
async function failsWith(code: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    const text = error instanceof Error ? `${error.message}\n${String(error)}` : String(error);
    if (!text.includes(code)) {
      throw new Error(`expected ${code}, got: ${text.slice(0, 600)}`);
    }
    return;
  }
  throw new Error(`expected ${code}, but the call succeeded`);
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function currentSession(): Promise<number> {
  const config = await client.program.account.config.fetch(client.pdas.config);
  return Number(String(config.currentSession));
}

async function phaseOf(id: number): Promise<string> {
  const session = await client.program.account.session.fetch(client.pdas.session(id));
  return Object.keys(session.phase as object)[0]!;
}

function openSessionCall(next: number, previous: PublicKey | null, signer: Keypair) {
  return client.program.methods
    .openSession()
    .accountsPartial({
      config: client.pdas.config,
      session: client.pdas.session(next),
      vault: client.pdas.vault(next),
      previous,
      mint,
      operator: signer.publicKey,
      systemProgram: SystemProgram.programId,
      tokenProgram: TOKEN_PROGRAM_ID,
      rent: SYSVAR_RENT_PUBKEY,
    })
    .signers(signer === operator ? [] : [signer]);
}

/** Abort whatever is live, then open the next lobby. */
async function freshSession(): Promise<number> {
  const current = await currentSession();
  if (current > 0 && !["finished", "aborted"].includes(await phaseOf(current))) {
    await client.program.methods
      .abort()
      .accountsPartial({
        config: client.pdas.config,
        session: client.pdas.session(current),
        operator: operator.publicKey,
      })
      .rpc();
  }
  // The REAL helper, not a hand-built account map. Every adversarial case below builds its
  // own, which is how `openSession` shipped without a `tokenProgram` account and failed on
  // the first live lobby while all fifty tests stayed green: the suite was only ever
  // testing its own copy of the call.
  const next = current + 1;
  await openSession(client, next);
  return next;
}

async function claimSeat(id: number, player: Keypair): Promise<void> {
  await client.program.methods
    .claimSeat()
    .accountsPartial({
      session: client.pdas.session(id),
      seat: client.pdas.seat(id, player.publicKey),
      vault: client.pdas.vault(id),
      playerTokens: getAssociatedTokenAddressSync(mint, player.publicKey, false, TOKEN_PROGRAM_ID),
      mint,
      player: player.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .signers([player])
    .rpc();
}

async function seatField(id: number, count = FIELD): Promise<Keypair[]> {
  const seated = players.slice(0, count);
  for (const player of seated) await claimSeat(id, player);
  return seated;
}

function lockField(id: number, ladder = LADDER, rung = REFUND_RUNG, signer = operator) {
  return client.program.methods
    .lockField(ladder, rung)
    .accountsPartial({
      config: client.pdas.config,
      session: client.pdas.session(id),
      operator: signer.publicKey,
    })
    .signers(signer === operator ? [] : [signer]);
}

async function roundNumber(id: number): Promise<number> {
  const session = await client.program.account.session.fetch(client.pdas.session(id));
  return Number(session.currentRound);
}

const ROOT_BYTES = Array.from({ length: 32 }, (_, i) => i);

function postRoot(id: number, round: number, root = ROOT_BYTES) {
  return client.program.methods.postCommitRoot(root).accountsPartial({
    config: client.pdas.config,
    session: client.pdas.session(id),
    round: client.pdas.round(id, round),
    operator: operator.publicKey,
    systemProgram: SystemProgram.programId,
  });
}

function drawSeed(id: number, round: number, caller = operator) {
  return client.program.methods
    .drawSeed()
    .accountsPartial({
      session: client.pdas.session(id),
      round: client.pdas.round(id, round),
      slotHashes: SYSVAR_SLOT_HASHES_PUBKEY,
      caller: caller.publicKey,
    })
    .signers(caller === operator ? [] : [caller]);
}

/**
 * Draw the seed, waiting for the slot it depends on to finish.
 *
 * SlotHashes only holds completed slots, so the one right after the commit takes about two
 * slots to appear. Waiting cannot change the answer — the target is the first slot after
 * the commit however long you leave it — so this is patience, not shopping.
 */
async function drawSeedNow(id: number, round: number, caller = operator): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await drawSeed(id, round, caller).rpc();
      return;
    } catch (error) {
      if (!String(error).includes("SeedTooEarly") || attempt >= 20) throw error;
      await wait(400);
    }
  }
}

const seedOf = async (id: number, round: number): Promise<string> =>
  Buffer.from(
    (await client.program.account.round.fetch(client.pdas.round(id, round))).seed as number[],
  ).toString("hex");

/** Post the root, draw the seed, post the reveal — leaving the session in Settle. */
async function openWindow(id: number): Promise<void> {
  const round = await roundNumber(id);
  await postRoot(id, round).rpc();
  await drawSeedNow(id, round);
  await client.program.methods
    .postReveal("ipfs://round")
    .accountsPartial({
      config: client.pdas.config,
      session: client.pdas.session(id),
      round: client.pdas.round(id, round),
      operator: operator.publicKey,
    })
    .rpc();
}

function settle(id: number, round: number, seats: PublicKey[], signer = operator) {
  return client.program.methods
    .settleRound()
    .accountsPartial({
      config: client.pdas.config,
      session: client.pdas.session(id),
      round: client.pdas.round(id, round),
      operator: signer.publicKey,
    })
    .remainingAccounts(seats.map((pubkey) => ({ pubkey, isWritable: true, isSigner: false })))
    .signers(signer === operator ? [] : [signer]);
}

const seatsOf = (id: number, who: Keypair[]): PublicKey[] =>
  who.map((k) => client.pdas.seat(id, k.publicKey));

/**
 * The round account `finalize` wants is the one named by `settled_round`, not the last
 * rung of the ladder. They differ exactly when rounds remain — which is the case the
 * instruction exists to refuse, so hardcoding the final round would test the wrong thing.
 */
async function finalize(id: number, tokens = treasuryTokens) {
  const session = await client.program.account.session.fetch(client.pdas.session(id));
  return client.program.methods
    .finalize()
    .accountsPartial({
      session: client.pdas.session(id),
      round: client.pdas.round(id, Number(session.settledRound)),
      vault: client.pdas.vault(id),
      treasuryTokens: tokens,
      burnReserve: client.pdas.burnReserve,
      mint,
      caller: operator.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
    });
}

/**
 * Pay one seat. Note who signs: the operator, not the player.
 *
 * Every payout in these tests is sent by someone other than the person being paid, because
 * that is how the game actually works — nobody claims anything. `tokens` defaults to the
 * account the entry was pledged from, which is the only one the program will accept.
 */
function pay(
  id: number,
  player: Keypair,
  tokens = getAssociatedTokenAddressSync(mint, player.publicKey, false, TOKEN_PROGRAM_ID),
  caller = operator,
) {
  return client.program.methods.paySeat()
    .accountsPartial({
      session: client.pdas.session(id),
      seat: client.pdas.seat(id, player.publicKey),
      vault: client.pdas.vault(id),
      playerTokens: tokens,
      mint,
      caller: caller.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .signers(caller === operator ? [] : [caller]);
}

const balanceOf = async (owner: PublicKey): Promise<bigint> =>
  (await getAccount(client.connection, getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM_ID), undefined, TOKEN_PROGRAM_ID)).amount;

/** What is queued to burn and not yet destroyed. The reserve is a PDA, not an ATA. */
const reserveBalance = async (): Promise<bigint> =>
  (await getAccount(client.connection, client.pdas.burnReserve, undefined, TOKEN_PROGRAM_ID)).amount;

const supply = async (): Promise<bigint> =>
  (await getMint(client.connection, mint, "confirmed", TOKEN_PROGRAM_ID)).supply;

const crank = (caller = operator) =>
  client.program.methods
    .crankBurn()
    .accountsPartial({
      config: client.pdas.config,
      burnReserve: client.pdas.burnReserve,
      mint,
      caller: caller.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .signers(caller === operator ? [] : [caller]);

/**
 * Play a whole session down to three.
 *
 * Returns the field in the order it finished: the podium first, then the rest of the
 * refund rung, then everyone knocked out in round one.
 */
async function playToPodium(id: number): Promise<{ podium: Keypair[]; refunded: Keypair[]; out: Keypair[] }> {
  const field = await seatField(id);
  await lockField(id).rpc();

  const roundOne = field.slice(0, LADDER[1]);
  await openWindow(id);
  await settle(id, 1, seatsOf(id, roundOne)).rpc();

  await client.program.methods
    .openCommit()
    .accountsPartial({
      config: client.pdas.config,
      session: client.pdas.session(id),
      operator: operator.publicKey,
    })
    .rpc();

  const podium = roundOne.slice(0, LADDER[2]);
  await openWindow(id);
  await settle(id, 2, seatsOf(id, podium)).rpc();

  return {
    podium,
    refunded: roundOne.slice(LADDER[2]),
    out: field.slice(LADDER[1]),
  };
}

// ---------------------------------------------------------------- setup

async function fundPlayers(count: number): Promise<Keypair[]> {
  const made: Keypair[] = [];
  for (let at = 0; at < count; at += 4) {
    const batch = Array.from({ length: Math.min(4, count - at) }, () => Keypair.generate());
    const tx = new Transaction();
    for (const player of batch) {
      const ata = getAssociatedTokenAddressSync(mint, player.publicKey, false, TOKEN_PROGRAM_ID);
      tx.add(
        SystemProgram.transfer({
          fromPubkey: operator.publicKey,
          toPubkey: player.publicKey,
          lamports: LAMPORTS_PER_SOL,
        }),
        createAssociatedTokenAccountInstruction(operator.publicKey, ata, player.publicKey, mint, TOKEN_PROGRAM_ID),
        // Enough to enter many sessions: the hold stays put and only the entry is spent.
        // One gate PER SESSION, not one in total. With the gate escrowed, every seat costs
        // hold + entry up front and the gate only comes back when the session is paid out —
        // so a suite that abandons sessions never recovers them. Same reason a real player
        // cannot sit in two lobbies at once.
        createMintToInstruction(
          mint,
          ata,
          operator.publicKey,
          HOLD * 30n + ENTRY * 60n,
          [],
          TOKEN_PROGRAM_ID,
        ),
      );
    }
    await sendAndConfirmTransaction(client.connection, tx, [operator], { commitment: "confirmed" });
    made.push(...batch);
  }
  return made;
}

beforeAll(async () => {
  if (!existsSync(PROGRAM_SO)) {
    throw new Error(
      `${PROGRAM_SO} is missing — run \`cargo build-sbf --arch v3\` in the repo root first. ` +
        `The arch matters: the default (v0) builds something the validator refuses to load.`,
    );
  }
  rmSync(LEDGER, { recursive: true, force: true });

  // Preloaded at genesis rather than deployed. It is instant, and it means the suite never
  // depends on a deploy succeeding — that is a separate concern with its own failure mode.
  validator = spawn(
    "solana-test-validator",
    [
      "--reset",
      "--quiet",
      "--ledger", LEDGER,
      "--rpc-port", String(RPC_PORT),
      "--faucet-port", String(FAUCET_PORT),
      // Gossip does NOT come out of the dynamic range — it defaults to a fixed 8000 and
      // has to be moved by name, or the suite cannot start while a game is running.
      "--gossip-port", String(GOSSIP_PORT),
      // Wide enough for TPU, TVU, repair and the rest. Too narrow and the validator exits
      // before it binds anything, which reads from the outside as a slow start.
      "--dynamic-port-range", "8320-8360",
      "--bpf-program", PROGRAM_ID, PROGRAM_SO,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  // Keep the validator's own complaint, from both streams — it reports a bad flag on
  // stdout. Without this a bad flag looks identical to a slow boot: sixty seconds of
  // connection refused and no idea why.
  let complaint = "";
  const keep = (chunk: Buffer): void => void (complaint += chunk.toString());
  validator.stdout?.on("data", keep);
  validator.stderr?.on("data", keep);
  // `--quiet` sends everything, panics included, to the ledger's log file rather than to
  // either stream — so read that too, or a crash arrives as an exit code and nothing else.
  const why = (): string => {
    const log = `${LEDGER}/validator.log`;
    const tail = existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(-15).join("\n") : "";
    return `${complaint.trim()}\n${tail}`.trim();
  };
  let died: string | null = null;
  validator.on("exit", (code) => (died = `validator exited ${code}\n${why()}`));

  operator = Keypair.generate();
  for (let attempt = 0; ; attempt++) {
    if (died) throw new Error(died);
    try {
      client = gameClient(RPC, IDL, operator, "confirmed", TOKEN_PROGRAM_ID);
      await client.connection.getVersion();
      break;
    } catch (error) {
      if (attempt >= 60) throw new Error(`validator never answered on ${RPC}\n${why()}`);
      await wait(1000);
    }
  }

  for (const who of [operator.publicKey]) {
    const signature = await client.connection.requestAirdrop(who, 500 * LAMPORTS_PER_SOL);
    await client.connection.confirmTransaction(signature, "confirmed");
  }

  mint = await createMint(
    client.connection,
    operator,
    operator.publicKey,
    null,
    DECIMALS,
    undefined,
    undefined,
    TOKEN_PROGRAM_ID,
  );

  treasury = Keypair.generate();
  treasuryTokens = getAssociatedTokenAddressSync(mint, treasury.publicKey, false, TOKEN_PROGRAM_ID);
  const setup = new Transaction().add(
    createAssociatedTokenAccountInstruction(
      operator.publicKey,
      treasuryTokens,
      treasury.publicKey,
      mint,
      TOKEN_PROGRAM_ID,
    ),
  );
  await sendAndConfirmTransaction(client.connection, setup, [operator], { commitment: "confirmed" });

  players = await fundPlayers(FIELD + 2);
  stranger = (await fundPlayers(1))[0]!;

  await client.program.methods
    // A one-second burn interval, so the tests can crank twice without waiting a day.
    .initialize(terms(), BURN_RATE_BPS, new BN(BURN_INTERVAL))
    .accountsPartial({
      config: client.pdas.config,
      mint,
      burnReserve: client.pdas.burnReserve,
      authority: operator.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
}, 300_000);

afterAll(() => {
  validator?.kill();
  rmSync(LEDGER, { recursive: true, force: true });
});

// ---------------------------------------------------------------- the terms

describe("terms", () => {
  it("refuses a rake above the ceiling", async () => {
    await failsWith("RakeTooHigh", () =>
      client.program.methods
        .setTerms(terms({ rakeBps: 1001 }))
        .accountsPartial({ config: client.pdas.config, authority: operator.publicKey })
        .rpc(),
    );
  });

  it("refuses a payout split that is not the whole pot", async () => {
    await failsWith("BadPayout", () =>
      client.program.methods
        .setTerms(terms({ payoutBps: [5000, 3000, 1999] }))
        .accountsPartial({ config: client.pdas.config, authority: operator.publicKey })
        .rpc(),
    );
  });

  it("refuses a capacity below the minimum field", async () => {
    await failsWith("FieldTooSmall", () =>
      client.program.methods
        .setTerms(terms({ capacity: FIELD - 1 }))
        .accountsPartial({ config: client.pdas.config, authority: operator.publicKey })
        .rpc(),
    );
  });

  it("lets nobody but the authority retune them", async () => {
    await failsWith("NotAuthority", () =>
      client.program.methods
        .setTerms(terms({ rakeBps: 0 }))
        .accountsPartial({ config: client.pdas.config, authority: stranger.publicKey })
        .signers([stranger])
        .rpc(),
    );
  });

  it("lets nobody but the authority appoint the operator", async () => {
    await failsWith("NotAuthority", () =>
      client.program.methods
        .setOperator(stranger.publicKey)
        .accountsPartial({ config: client.pdas.config, authority: stranger.publicKey })
        .signers([stranger])
        .rpc(),
    );
  });
});

// ---------------------------------------------------------------- the loop

describe("opening a session", () => {
  it("opens the first one", async () => {
    const id = await freshSession();
    expect(await phaseOf(id)).toBe("registration");
  });

  it("refuses while the previous session is still live", async () => {
    const live = await currentSession();
    expect(["finished", "aborted"]).not.toContain(await phaseOf(live));
    await failsWith("PreviousSessionLive", () =>
      openSessionCall(live + 1, client.pdas.session(live), operator).rpc(),
    );
  });

  it("refuses even when the previous session is simply left out", async () => {
    // The guard lives on an optional account, and an omitted optional account is a
    // constraint that never runs. Naming nothing must not be a way to name nothing bad.
    const live = await currentSession();
    await failsWith("PreviousSessionLive", () =>
      openSessionCall(live + 1, null, operator).rpc(),
    );
  });

  it("lets nobody but the operator open one", async () => {
    const live = await currentSession();
    await failsWith("NotOperator", () =>
      openSessionCall(live + 1, client.pdas.session(live), stranger).rpc(),
    );
  });
});

// ---------------------------------------------------------------- seats

describe("taking a seat", () => {
  it("refuses a wallet that cannot cover the hold on top of the entry", async () => {
    const id = await freshSession();
    const poor = (await fundPlayers(1))[0]!;
    // Spend down to exactly one short of hold + entry.
    const ata = getAssociatedTokenAddressSync(mint, poor.publicKey, false, TOKEN_PROGRAM_ID);
    const balance = (await getAccount(client.connection, ata, undefined, TOKEN_PROGRAM_ID)).amount;
    const burn = balance - (HOLD + ENTRY) + 1n;
    const tx = new Transaction().add(
      createMintToInstruction(mint, treasuryTokens, operator.publicKey, 0n, [], TOKEN_PROGRAM_ID),
    );
    // Move the excess out rather than burn it: the point is the balance, not the method.
    tx.add(
      createTransferCheckedInstruction(
        ata,
        mint,
        treasuryTokens,
        poor.publicKey,
        burn,
        DECIMALS,
        [],
        TOKEN_PROGRAM_ID,
      ),
    );
    await sendAndConfirmTransaction(client.connection, tx, [operator, poor], {
      commitment: "confirmed",
    });

    await failsWith("HoldTooSmall", () => claimSeat(id, poor));
  });

  it("refuses a second seat from the same wallet", async () => {
    const id = await currentSession();
    await claimSeat(id, players[0]!);
    await failsWith("already in use", () => claimSeat(id, players[0]!));
  });

  it("refuses a seat once the field is locked", async () => {
    const id = await currentSession();
    for (const player of players.slice(1, FIELD)) await claimSeat(id, player);
    await lockField(id).rpc();
    await failsWith("WrongPhase", () => claimSeat(id, players[FIELD]!));
  });

  it("counts the pot as the entries only, and holds the gates beside it", async () => {
    const id = await currentSession();
    const session = await client.program.account.session.fetch(client.pdas.session(id));
    // The vault holds both; only one of them is at stake. Conflating the two would rake
    // and burn a share of money that was never wagered.
    expect(String(session.pot)).toBe(String(ENTRY * BigInt(FIELD)));
    expect(String(session.escrowed)).toBe(String(HOLD * BigInt(FIELD)));
    const vault = await getAccount(client.connection, client.pdas.vault(id), undefined, TOKEN_PROGRAM_ID);
    expect(vault.amount).toBe((ENTRY + HOLD) * BigInt(FIELD));
  });
});

// ---------------------------------------------------------------- the ladder

describe("locking the field", () => {
  it("refuses a field below the minimum", async () => {
    const id = await freshSession();
    await seatField(id, FIELD - 1);
    await failsWith("FieldTooSmall", () => lockField(id, [FIELD - 1, 6, 3]).rpc());
  });

  it("refuses a ladder that does not start at the field", async () => {
    const id = await currentSession();
    await claimSeat(id, players[FIELD - 1]!);
    await failsWith("BadLadder", () => lockField(id, [FIELD + 1, 6, 3]).rpc());
  });

  it("refuses a ladder that does not shrink", async () => {
    const id = await currentSession();
    await failsWith("BadLadder", () => lockField(id, [FIELD, FIELD, 3]).rpc());
  });

  it("refuses a ladder that does not end on the podium", async () => {
    const id = await currentSession();
    await failsWith("BadLadder", () => lockField(id, [FIELD, 6, 4]).rpc());
  });

  it("refuses a refund rung that is the podium or the whole field", async () => {
    const id = await currentSession();
    await failsWith("BadRefundRung", () => lockField(id, LADDER, 0).rpc());
    await failsWith("BadRefundRung", () => lockField(id, LADDER, 2).rpc());
  });

  it("lets nobody but the operator lock it", async () => {
    const id = await currentSession();
    await failsWith("NotOperator", () => lockField(id, LADDER, REFUND_RUNG, stranger).rpc());
  });
});

// ---------------------------------------------------------------- settlement

/**
 * The seed is what makes the game fair against the house rather than only against the
 * players. If any of these break, an operator that runs players can grind outcomes.
 */
describe("drawing the seed", () => {
  it("does not come from the commit root", async () => {
    // The operator computes the root, so a seed derived from it is a seed the operator can
    // grind by altering one of its own bots' moves and recomputing.
    const id = await freshSession();
    await seatField(id);
    await lockField(id).rpc();
    await postRoot(id, 1).rpc();
    await drawSeedNow(id, 1);

    const seed = await seedOf(id, 1);
    expect(seed).not.toBe(Buffer.from(ROOT_BYTES).toString("hex"));
    expect(seed).not.toMatch(/^0+$/);
  });

  it("gives a different seed for the same root in a different round", async () => {
    // Same root bytes, a later slot: proof the slot hash is really in the mix and the root
    // is not quietly deciding everything on its own.
    const id = await currentSession();
    const first = await seedOf(id, 1);
    await client.program.methods
      .postReveal("ipfs://round")
      .accountsPartial({
        config: client.pdas.config,
        session: client.pdas.session(id),
        round: client.pdas.round(id, 1),
        operator: operator.publicKey,
      })
      .rpc();
    await settle(id, 1, seatsOf(id, players.slice(0, LADDER[1]))).rpc();
    await client.program.methods
      .openCommit()
      .accountsPartial({
        config: client.pdas.config,
        session: client.pdas.session(id),
        operator: operator.publicKey,
      })
      .rpc();
    await postRoot(id, 2).rpc();
    await drawSeedNow(id, 2);

    expect(await seedOf(id, 2)).not.toBe(first);
  });

  it("refuses to redraw a seed that is already fixed", async () => {
    // A redraw is a re-roll, which is the whole thing being prevented.
    const id = await currentSession();
    await failsWith("SeedAlreadyDrawn", () => drawSeed(id, 2).rpc());
  });

  it("lets anyone draw it, so the operator cannot sit on a round", async () => {
    const id = await freshSession();
    await seatField(id);
    await lockField(id).rpc();
    await postRoot(id, 1).rpc();
    await drawSeedNow(id, 1, stranger);
    expect(await seedOf(id, 1)).not.toMatch(/^0+$/);
  });

  it("refuses to publish a reveal before the seed is drawn", async () => {
    // Ordering enforced on chain, not by the operator's good manners: results cannot be
    // announced for a round whose randomness was still free to move.
    const id = await freshSession();
    await seatField(id);
    await lockField(id).rpc();
    await postRoot(id, 1).rpc();

    await failsWith("SeedNotDrawn", () =>
      client.program.methods
        .postReveal("ipfs://round")
        .accountsPartial({
          config: client.pdas.config,
          session: client.pdas.session(id),
          round: client.pdas.round(id, 1),
          operator: operator.publicKey,
        })
        .rpc(),
    );
  });
});

describe("recording survivors", () => {
  it("refuses a seat belonging to another session", async () => {
    const other = await freshSession();
    const field = await seatField(other);
    await lockField(other).rpc();

    const id = await freshSession();
    await seatField(id);
    await lockField(id).rpc();
    await openWindow(id);

    // A real seat, a real player, the wrong game.
    await failsWith("WrongSession", () =>
      settle(id, 1, [client.pdas.seat(other, field[0]!.publicKey)]).rpc(),
    );
  });

  it("refuses an account that is not a seat at all", async () => {
    const id = await currentSession();
    await failsWith("Error", () => settle(id, 1, [mint]).rpc());
  });

  it("refuses to resurrect someone eliminated in an earlier round", async () => {
    const id = await freshSession();
    const field = await seatField(id);
    await lockField(id).rpc();
    await openWindow(id);

    const survivors = field.slice(0, LADDER[1]);
    await settle(id, 1, seatsOf(id, survivors)).rpc();
    await client.program.methods
      .openCommit()
      .accountsPartial({
        config: client.pdas.config,
        session: client.pdas.session(id),
        operator: operator.publicKey,
      })
      .rpc();
    await openWindow(id);

    // Someone cut in round one, offered as a round-two survivor.
    const dead = field[LADDER[1]!]!;
    await failsWith("NotAlive", () => settle(id, 2, seatsOf(id, [dead])).rpc());
  });

  it("refuses the same survivor listed twice", async () => {
    const id = await currentSession();
    const seat = client.pdas.seat(id, players[0]!.publicKey);
    // Two entries, well inside the rung, so the cursor guard cannot be what stops it: the
    // first pass moves them to this round, and the duplicate no longer reads round - 1.
    await failsWith("NotAlive", () => settle(id, 2, [seat, seat]).rpc());
  });

  it("refuses more survivors than the rung allows", async () => {
    const id = await freshSession();
    const field = await seatField(id);
    await lockField(id).rpc();
    await openWindow(id);
    await failsWith("TooManySurvivors", () =>
      settle(id, 1, seatsOf(id, field.slice(0, LADDER[1]! + 1))).rpc(),
    );
  });

  it("lets nobody but the operator record them", async () => {
    const id = await currentSession();
    await failsWith("NotOperator", () =>
      settle(id, 1, seatsOf(id, players.slice(0, LADDER[1])), stranger).rpc(),
    );
  });

  it("settles across chunks and only then counts the round done", async () => {
    const id = await currentSession();
    const survivors = players.slice(0, LADDER[1]);
    const half = LADDER[1]! / 2;

    await settle(id, 1, seatsOf(id, survivors.slice(0, half))).rpc();
    let session = await client.program.account.session.fetch(client.pdas.session(id));
    expect(session.settleCursor).toBe(half);
    // Half a round is not a round: nothing downstream may treat it as settled.
    expect(Number(session.settledRound)).toBe(0);

    await settle(id, 1, seatsOf(id, survivors.slice(half))).rpc();
    session = await client.program.account.session.fetch(client.pdas.session(id));
    expect(Number(session.settledRound)).toBe(1);
    expect(session.aliveCount).toBe(LADDER[1]);
  });

  it("refuses to settle the same round twice", async () => {
    const id = await currentSession();
    await failsWith("AlreadySettled", () => settle(id, 1, []).rpc());
  });
});

// ---------------------------------------------------------------- payout

describe("finishing", () => {
  it("refuses to finalise while rounds remain", async () => {
    const id = await freshSession();
    const field = await seatField(id);
    await lockField(id).rpc();
    await openWindow(id);
    await settle(id, 1, seatsOf(id, field.slice(0, LADDER[1]))).rpc();
    await failsWith("RoundsRemain", async () => (await finalize(id)).rpc());
  });

  it("refuses to finalise inside the dispute window", async () => {
    // A window long enough that the test is about the rule, not about timing.
    await client.program.methods
      .setTerms(terms({ disputeWindow: 600 }))
      .accountsPartial({ config: client.pdas.config, authority: operator.publicKey })
      .rpc();

    const id = await freshSession();
    await playToPodium(id);
    await failsWith("DisputeWindowOpen", async () => (await finalize(id)).rpc());

    await client.program.methods
      .setTerms(terms())
      .accountsPartial({ config: client.pdas.config, authority: operator.publicKey })
      .rpc();
  });

  it("refuses a treasury account the treasury does not own", async () => {
    // The rake is the one payment nobody claims, so the destination is the one address a
    // caller must not be able to choose. This is the check that was wrong in the client
    // for a whole session's worth of play.
    const id = await freshSession();
    await playToPodium(id);
    await wait(1500);
    const notTheirs = getAssociatedTokenAddressSync(mint, stranger.publicKey, false, TOKEN_PROGRAM_ID);
    await failsWith("ConstraintRaw", async () => (await finalize(id, notTheirs)).rpc());
  });

  it("takes the rake, queues its burn share, funds the refunds, and leaves the rest to the three", async () => {
    const id = await currentSession();
    const before = await balanceOf(treasury.publicKey);
    const supplyBefore = (await getMint(client.connection, mint, "confirmed", TOKEN_PROGRAM_ID)).supply;
    const reserveBefore = await reserveBalance();
    await (await finalize(id)).rpc();

    const session = await client.program.account.session.fetch(client.pdas.session(id));
    const pot = ENTRY * BigInt(FIELD);
    const rake = (pot * BigInt(RAKE_BPS)) / 10_000n;
    const burn = (pot * BigInt(BURN_BPS)) / 10_000n;
    const refunds = BigInt(LADDER[REFUND_RUNG]! - 3) * ENTRY;

    expect(String(session.pot)).toBe(String(pot));
    expect(String(session.rakeTaken)).toBe(String(rake));
    expect(String(session.burned)).toBe(String(burn));
    expect(String(session.refundPool)).toBe(String(refunds));
    expect(String(session.payoutPool)).toBe(String(pot - rake - burn - refunds));
    // Every token is spoken for: nothing is stranded in the vault by the arithmetic.
    expect(rake + burn + refunds + BigInt(String(session.payoutPool))).toBe(pot);
    expect((await balanceOf(treasury.publicKey)) - before).toBe(rake);

    // The burn share leaves the vault here but does NOT leave the supply here: it is queued
    // in the reserve and destroyed later, on the reserve's own schedule.
    expect((await reserveBalance()) - reserveBefore).toBe(burn);
    const supplyAfter = (await getMint(client.connection, mint, "confirmed", TOKEN_PROGRAM_ID)).supply;
    expect(supplyAfter).toBe(supplyBefore);
  });

  it("caps the rake and the burn TOGETHER, not one at a time", async () => {
    // 6% + 5% is 11%. Neither half breaks the 10% ceiling on its own, and a check that
    // looked at the rake alone would wave this through and let the take exceed the cap.
    await failsWith("RakeTooHigh", () =>
      client.program.methods
        .setTerms(terms({ rakeBps: 600, burnBps: 500 }))
        .accountsPartial({ config: client.pdas.config, authority: operator.publicKey })
        .rpc(),
    );
  });
});

describe("claiming", () => {
  let id: number;
  let podium: Keypair[];
  let refunded: Keypair[];
  let out: Keypair[];

  beforeAll(async () => {
    id = await freshSession();
    ({ podium, refunded, out } = await playToPodium(id));
    await wait(1500);
    await (await finalize(id)).rpc();
  }, 120_000);

  it("pays the podium their prize AND their gate back, without any winner signing", async () => {
    const session = await client.program.account.session.fetch(client.pdas.session(id));
    const pool = BigInt(String(session.payoutPool));

    for (const [rank, winner] of podium.entries()) {
      const before = await balanceOf(winner.publicKey);
      await pay(id, winner).rpc();
      const share = (pool * BigInt(PAYOUT_BPS[rank]!)) / 10_000n;
      // One payment, both parts. A prize without the escrow would leave a winner unable to
      // enter the next lobby with money the vault is still sitting on.
      expect((await balanceOf(winner.publicKey)) - before).toBe(share + HOLD);
    }
  });

  it("returns the entry and the gate to everyone who reached the refund rung", async () => {
    for (const player of refunded) {
      const before = await balanceOf(player.publicKey);
      await pay(id, player).rpc();
      expect((await balanceOf(player.publicKey)) - before).toBe(ENTRY + HOLD);
    }
  });

  it("returns the gate — and only the gate — to everyone knocked out", async () => {
    // Losing costs the entry. It never costs the gate: that was collateral, not a stake.
    for (const player of out.slice(0, 3)) {
      const before = await balanceOf(player.publicKey);
      await pay(id, player).rpc();
      expect((await balanceOf(player.publicKey)) - before).toBe(HOLD);
    }
  });

  it("refuses to pay the same seat twice", async () => {
    await failsWith("AlreadyClaimed", () => pay(id, podium[0]!).rpc());
    await failsWith("AlreadyClaimed", () => pay(id, refunded[0]!).rpc());
  });

  it("empties the vault exactly — escrow out, pot out, nothing stranded", async () => {
    for (const player of out.slice(3)) await pay(id, player).rpc();
    const vault = await getAccount(client.connection, client.pdas.vault(id), undefined, TOKEN_PROGRAM_ID);
    expect(vault.amount).toBe(0n);
  });
});

/**
 * The properties that make pushing money safe, and the one that makes the gate a lock.
 *
 * These are the ones to break first if you want to know whether the design still holds.
 */
describe("escrow and pushing a payout", () => {
  let id: number;
  let podium: Keypair[];
  let refunded: Keypair[];

  beforeAll(async () => {
    id = await freshSession();
    ({ podium, refunded } = await playToPodium(id));
    await wait(1500);
    await (await finalize(id)).rpc();
  }, 120_000);

  it("takes the gate out of the wallet, so it cannot be forwarded to another", async () => {
    // The whole point. A gate that stays in the wallet can walk to the next wallet and
    // claim another seat; a gate in the vault cannot. This is what makes seat-stuffing
    // cost real capital per wallet instead of one bag passed down a line.
    const id2 = await freshSession();
    const player = players[0]!;
    const tokens = getAssociatedTokenAddressSync(mint, player.publicKey, false, TOKEN_PROGRAM_ID);
    const before = (await getAccount(client.connection, tokens, undefined, TOKEN_PROGRAM_ID)).amount;
    await claimSeat(id2, player);
    const after = (await getAccount(client.connection, tokens, undefined, TOKEN_PROGRAM_ID)).amount;
    expect(before - after).toBe(HOLD + ENTRY);
  });

  it("counts only the entry as the pot — the escrow is never at stake", async () => {
    const id2 = await currentSession();
    const session = await client.program.account.session.fetch(client.pdas.session(id2));
    // One seat claimed in the test above.
    expect(String(session.pot)).toBe(String(ENTRY));
    expect(String(session.escrowed)).toBe(String(HOLD));
  });

  it("will not send a payment anywhere but the account the entry came from", async () => {
    // The caller supplies the accounts, so the destination is the thing an operator would
    // reach for. It is pinned at pledge time and there is nothing to negotiate. A perfectly
    // valid token account for the right mint, owned by someone else, is refused.
    const theirs = getAssociatedTokenAddressSync(mint, stranger.publicKey, false, TOKEN_PROGRAM_ID);
    await failsWith("WrongTokenAccount", () => pay(id, podium[0]!, theirs).rpc());
    await failsWith("WrongTokenAccount", () => pay(id, refunded[0]!, theirs).rpc());
  });

  it("lets anyone send it — including a player, if the house has stopped", async () => {
    // Nobody's money depends on the operator being up. A stranger pays the fee and the
    // winner gets paid.
    const winner = podium[0]!;
    const before = await balanceOf(winner.publicKey);
    await pay(id, winner, undefined, stranger).rpc();
    expect(await balanceOf(winner.publicKey)).toBeGreaterThan(before);
  });

  it("pays each seat in its own instruction, so one bad account blocks nobody", async () => {
    // Second and third are paid after first has already been paid above — if payment were
    // bundled per session rather than per seat, one failure would have stranded them.
    for (const winner of podium.slice(1)) {
      const before = await balanceOf(winner.publicKey);
      await pay(id, winner).rpc();
      expect(await balanceOf(winner.publicKey)).toBeGreaterThan(before);
    }
  });

  it("hands back the gate AND the entry when a session is aborted", async () => {
    // An abort means the game did not happen. Nothing is forfeit, gate included.
    const id2 = await freshSession();
    const field = await seatField(id2);
    await client.program.methods
      .abort()
      .accountsPartial({
        config: client.pdas.config,
        session: client.pdas.session(id2),
        operator: operator.publicKey,
      })
      .rpc();

    const player = field[0]!;
    const before = await balanceOf(player.publicKey);
    await pay(id2, player).rpc();
    expect((await balanceOf(player.publicKey)) - before).toBe(HOLD + ENTRY);
  });

  it("refuses to pay an aborted seat twice", async () => {
    const id2 = await currentSession();
    await failsWith("AlreadyClaimed", () => pay(id2, players[0]!).rpc());
  });
});

// ---------------------------------------------------------------- the burn reserve

describe("the burn reserve", () => {
  it("destroys a share of the reserve, and supply actually falls", async () => {
    // A finished session ahead of this suite has already routed its burn share here.
    const before = await reserveBalance();
    expect(before).toBeGreaterThan(0n);
    const supplyBefore = await supply();

    await wait(1500);
    await crank().rpc();

    const expected = (before * BigInt(BURN_RATE_BPS)) / 10_000n;
    expect(before - (await reserveBalance())).toBe(expected);
    // Destroyed, not moved. A "burn" that shuffled tokens to an unspendable address would
    // pass every other assertion in this file; only supply can tell the difference.
    expect(supplyBefore - (await supply())).toBe(expected);
  });

  it("records the running total across cranks", async () => {
    const config = await client.program.account.config.fetch(client.pdas.config);
    const totalBefore = BigInt(String(config.burnedTotal));
    const reserve = await reserveBalance();

    await wait(1500);
    await crank().rpc();

    const after = await client.program.account.config.fetch(client.pdas.config);
    const expected = (reserve * BigInt(BURN_RATE_BPS)) / 10_000n;
    expect(BigInt(String(after.burnedTotal)) - totalBefore).toBe(expected);
  });

  it("refuses a second crank inside the interval", async () => {
    await wait(1500);
    await crank().rpc();
    // Immediately again. Without the rate limit the whole reserve could be drained in one
    // transaction, which is the spiky burn this mechanism exists to prevent.
    await failsWith("BurnTooSoon", () => crank().rpc());
  });

  it("lets anyone crank it, so the burn does not depend on the house running", async () => {
    await wait(1500);
    const before = await reserveBalance();
    await crank(stranger).rpc();
    expect(await reserveBalance()).toBeLessThan(before);
  });

  it("refuses to change the schedule for anyone but the authority", async () => {
    await failsWith("NotAuthority", () =>
      client.program.methods
        .setBurnSchedule(1000, new BN(BURN_INTERVAL))
        .accountsPartial({ config: client.pdas.config, authority: stranger.publicKey })
        .signers([stranger])
        .rpc(),
    );
  });

  it("refuses a zero rate, which would strand the reserve forever", async () => {
    // The one state this design must not reach: a balance accumulating with no way out is
    // indistinguishable from a house stash, whatever the comments say.
    await failsWith("BadBurnSchedule", () =>
      client.program.methods
        .setBurnSchedule(0, new BN(BURN_INTERVAL))
        .accountsPartial({ config: client.pdas.config, authority: operator.publicKey })
        .rpc(),
    );
  });

  it("has no instruction that moves tokens out of the reserve except burning", () => {
    // Structural, not behavioural: the guarantee is the ABSENCE of a withdrawal path, and
    // absence is not something a runtime test can demonstrate by exercising it. The IDL is
    // the complete list of what this program can be asked to do.
    const touchesReserve = client.program.idl.instructions.filter((ix) =>
      ix.accounts.some((account) => account.name === "burnReserve"),
    );
    // Anchor camelCases these on the way into the TS client; the JSON itself is snake_case.
    expect(touchesReserve.map((ix) => ix.name).sort()).toEqual(["crankBurn", "finalize", "initialize"]);
  });
});

// ---------------------------------------------------------------- escape hatches

describe("aborting", () => {
  it("refuses a permissionless abort before the deadline", async () => {
    const id = await freshSession();
    await seatField(id);
    await failsWith("DeadlineNotReached", () =>
      client.program.methods
        .forceAbort()
        .accountsPartial({ session: client.pdas.session(id), caller: stranger.publicKey })
        .signers([stranger])
        .rpc(),
    );
  });

});
