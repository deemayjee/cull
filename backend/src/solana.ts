// Anchor ships CommonJS, and the two loaders that run this file disagree about what that
// means. Node's ESM loader hands the whole module back as `default` and offers no named
// exports; webpack, which bundles this file into the Next server, puts the named exports
// on the namespace and leaves `default` undefined. A plain default import works under one
// and throws under the other, so take whichever the loader actually filled in.
import * as anchorNamespace from "@coral-xyz/anchor";
import type { Program as ProgramType } from "@coral-xyz/anchor";

type AnchorModule = typeof import("@coral-xyz/anchor");
const anchor = ((anchorNamespace as { default?: AnchorModule }).default ??
  anchorNamespace) as AnchorModule;

const { AnchorProvider, BN, Program, Wallet } = anchor;

// Re-exported so callers get the same BN the Program was built with. Two copies of BN in
// one process fail `instanceof` against each other, and the failure is silent.
export { BN };
import type { LastThree } from "../../target/types/last_three.js";
import {
  Connection,
  Keypair,
  PublicKey,
  SYSVAR_SLOT_HASHES_PUBKEY,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
  type Commitment,
  type TransactionInstruction,
  type TransactionSignature,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import bs58 from "bs58";
import { readFileSync } from "node:fs";
import type { SeasonContract } from "./runner.js";
import { fromHexString, toHexString, type Hex, type Pubkey } from "./primitives.js";

/**
 * The chain layer.
 *
 * Everything that knows Solana exists lives here and in `signing.ts`. The game logic
 * above it — the ladder, the five games, the round lifecycle — never imports a chain
 * library, which is why moving off the EVM cost those files a type import and nothing
 * more.
 */

export const CONFIG_SEED = Buffer.from("config");
export const SESSION_SEED = Buffer.from("session");
export const VAULT_SEED = Buffer.from("vault");
export const SEAT_SEED = Buffer.from("seat");
export const ROUND_SEED = Buffer.from("round");
export const BURN_SEED = Buffer.from("burn");

/**
 * How many survivors fit in one settle transaction.
 *
 * A Solana transaction caps at 1232 bytes, and each survivor costs a 32-byte seat
 * address in the message plus its metadata. Twenty leaves comfortable headroom for the
 * signature, the fixed accounts and the instruction data; the operator sends as many
 * batches as the rung needs, and the round settles when the last one lands.
 */
export const SETTLE_CHUNK = 20;

const u64 = (value: number | bigint): Buffer => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value));
  return out;
};

const u16 = (value: number): Buffer => {
  const out = Buffer.alloc(2);
  out.writeUInt16LE(value);
  return out;
};

export interface Pdas {
  config: PublicKey;
  /** The burn reserve. One per deployment, like the config. */
  burnReserve: PublicKey;
  session: (id: number) => PublicKey;
  vault: (id: number) => PublicKey;
  seat: (id: number, player: PublicKey) => PublicKey;
  round: (id: number, round: number) => PublicKey;
}

export function pdas(programId: PublicKey): Pdas {
  const find = (seeds: Buffer[]): PublicKey =>
    PublicKey.findProgramAddressSync(seeds, programId)[0];

  return {
    config: find([CONFIG_SEED]),
    burnReserve: find([BURN_SEED]),
    session: (id) => find([SESSION_SEED, u64(id)]),
    vault: (id) => find([VAULT_SEED, u64(id)]),
    seat: (id, player) => find([SEAT_SEED, u64(id), player.toBuffer()]),
    round: (id, round) => find([ROUND_SEED, u64(id), u16(round)]),
  };
}

export function loadKeypair(path: string): Keypair {
  const secret = JSON.parse(readFileSync(path, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}

export function loadIdl(path: string): LastThree {
  return JSON.parse(readFileSync(path, "utf8")) as LastThree;
}

export interface GameClient {
  readonly program: ProgramType<LastThree>;
  readonly programId: PublicKey;
  readonly pdas: Pdas;
  readonly operator: Keypair;
  readonly connection: Connection;
  /**
   * Which token program the game's mint belongs to.
   *
   * Not a constant. Most memecoins minted today are Token-2022, plenty of older ones are
   * the classic program, and an associated token address derived against the wrong one is
   * a different address entirely — so this is read from the mint rather than assumed.
   */
  readonly tokenProgram: PublicKey;
}

/** Which token program owns a mint. The chain knows; nothing else needs to guess. */
export async function tokenProgramFor(
  connection: Connection,
  mint: PublicKey,
): Promise<PublicKey> {
  const account = await connection.getAccountInfo(mint);
  if (!account) throw new Error(`no mint at ${mint.toBase58()}`);
  return account.owner;
}

export function gameClient(
  rpc: string,
  idlPath: string,
  operator: Keypair,
  commitment: Commitment = "confirmed",
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): GameClient {
  const connection = new Connection(rpc, commitment);
  const provider = new AnchorProvider(connection, new Wallet(operator), {
    commitment,
    preflightCommitment: commitment,
  });
  const idl = loadIdl(idlPath);
  const program = new Program<LastThree>(idl, provider);
  return {
    program,
    programId: program.programId,
    pdas: pdas(program.programId),
    operator,
    connection,
    tokenProgram,
  };
}

/**
 * One session, bound to an id.
 *
 * Every instruction on the program takes a session, and threading that through every
 * caller would be noise — the round loop only ever works on one. Bind it here and the
 * rest of the code never sees it.
 */
export class SolanaSession implements SeasonContract {
  constructor(
    private readonly client: GameClient,
    readonly session: number,
  ) {}

  private get accounts() {
    return {
      config: this.client.pdas.config,
      session: this.client.pdas.session(this.session),
      operator: this.client.operator.publicKey,
    };
  }

  async currentRound(): Promise<number> {
    const state = await this.state();
    return state.currentRound;
  }

  /** The session account as the program stores it. */
  async state(): Promise<SessionState> {
    const raw = await this.client.program.account.session.fetch(
      this.client.pdas.session(this.session),
    );
    return readSession(raw);
  }

  async openCommit(): Promise<void> {
    await this.client.program.methods
      .openCommit()
      .accountsPartial(this.accounts)
      .rpc();
  }

  async postCommitRoot(root: Hex): Promise<void> {
    await this.client.program.methods
      .postCommitRoot([...fromHexString(root)])
      .accountsPartial({
        ...this.accounts,
        round: this.client.pdas.round(this.session, await this.currentRound()),
        systemProgram: PublicKey.default,
      })
      .rpc();
  }

  /**
   * Fix this round's randomness, and hand back what it is.
   *
   * Idempotent by necessity rather than by convenience. The seed is derived from the first
   * slot after the commit, so it is the same value whoever asks and however many times —
   * but a client that could redraw it would hand the house exactly the re-roll the design
   * exists to remove. A round that already has one is read, never redrawn.
   */
  async drawSeed(): Promise<Hex> {
    const roundNo = await this.currentRound();
    const roundPda = this.client.pdas.round(this.session, roundNo);
    const read = async (): Promise<Hex | null> => {
      const raw = await this.client.program.account.round.fetch(roundPda);
      const seed = hexRoot((raw as unknown as { seed: number[] }).seed);
      return /^0x0+$/.test(seed) ? null : seed;
    };

    const already = await read();
    if (already) return already;

    const draw = this.client.program.methods
      .drawSeed()
      .accountsPartial({
        session: this.client.pdas.session(this.session),
        round: roundPda,
        slotHashes: SYSVAR_SLOT_HASHES_PUBKEY,
        caller: this.client.operator.publicKey,
      });

    // SlotHashes only holds slots that have finished, so the slot immediately after the
    // commit is not in it yet — the draw has to wait about two slots. Waiting is safe and
    // is not a way to shop for a hash: the target slot is the first one after the commit
    // whenever you ask, so a later call gets the same answer, not a different one.
    for (let attempt = 0; ; attempt++) {
      try {
        await draw.rpc();
        break;
      } catch (error) {
        const tooEarly = String(error).includes("SeedTooEarly");
        if (!tooEarly || attempt >= 20) throw error;
        await new Promise((r) => setTimeout(r, 400));
      }
    }

    const drawn = await read();
    if (!drawn) throw new Error(`round ${roundNo} still has no seed after drawing it`);
    return drawn;
  }

  async postReveal(uri: string): Promise<void> {
    await this.client.program.methods
      .postReveal(uri)
      .accountsPartial({
        ...this.accounts,
        round: this.client.pdas.round(this.session, await this.currentRound()),
      })
      .rpc();
  }

  /**
   * Record survivors, a batch at a time.
   *
   * The transaction size cap is the reason this is chunked rather than one call: fifty
   * seat addresses do not fit in 1232 bytes. Each batch advances a cursor in the session
   * account, and the round is settled — and only then payable — when the cursor reaches
   * the rung.
   */
  async settleRound(survivors: readonly Pubkey[]): Promise<void> {
    const round = await this.currentRound();
    const roundPda = this.client.pdas.round(this.session, round);

    for (let at = 0; at < survivors.length; at += SETTLE_CHUNK) {
      const batch = survivors.slice(at, at + SETTLE_CHUNK);
      await this.client.program.methods
        .settleRound()
        .accountsPartial({ ...this.accounts, round: roundPda })
        .remainingAccounts(
          batch.map((player) => ({
            pubkey: this.client.pdas.seat(this.session, new PublicKey(player)),
            isWritable: true,
            isSigner: false,
          })),
        )
        .rpc();
    }
  }

  async finalize(): Promise<void> {
    const state = await this.state();
    const config = await configState(this.client);
    await this.client.program.methods
      .finalize()
      .accountsPartial({
        session: this.client.pdas.session(this.session),
        round: this.client.pdas.round(this.session, state.settledRound),
        vault: this.client.pdas.vault(this.session),
        burnReserve: this.client.pdas.burnReserve,
        // `terms.treasury` names the wallet that owns the rake, not the account the rake
        // lands in. The program will take any token account that wallet owns, which is
        // what keeps a closed account from wedging the session forever — but the account
        // still has to exist, so hand it the associated one.
        treasuryTokens: getAssociatedTokenAddressSync(
          new PublicKey(config.mint),
          state.treasury,
          true,
          this.client.tokenProgram,
        ),
        mint: new PublicKey(config.mint),
        caller: this.client.operator.publicKey,
        tokenProgram: this.client.tokenProgram,
      })
      .rpc();
  }
}

export interface SessionState {
  id: number;
  phase: string;
  ladder: number[];
  refundRung: number;
  currentRound: number;
  settledRound: number;
  settleCursor: number;
  seatCount: number;
  aliveCount: number;
  pot: bigint;
  seeded: bigint;
  rakeTaken: bigint;
  escrowed: bigint;
  burned: bigint;
  payoutPool: bigint;
  refundPool: bigint;
  winners: Pubkey[];
  entryFee: bigint;
  holdRequirement: bigint;
  rakeBps: number;
  burnBps: number;
  capacity: number;
  /** The wallet the rake belongs to — NOT a token account. See `finalize`. */
  treasury: PublicKey;
  deadline: number;
}

/** Anchor returns u64 as BN and smaller integers as plain numbers; accept both. */
const isBn = (v: unknown): v is { toString(): string } => v instanceof BN;

/** Anchor hands back BNs and tagged enums; the rest of the code wants plain values. */
function readSession(raw: unknown): SessionState {
  const s = raw as Record<string, unknown>;
  const terms = s["terms"] as Record<string, unknown>;
  const num = (v: unknown): number => (isBn(v) ? Number(v.toString()) : Number(v));
  const big = (v: unknown): bigint => BigInt(isBn(v) ? v.toString() : String(v));

  return {
    id: num(s["id"]),
    // Anchor encodes a unit enum as `{ registration: {} }`.
    phase: Object.keys(s["phase"] as object)[0]!,
    ladder: (s["ladder"] as number[]).map(Number),
    refundRung: num(s["refundRung"]),
    currentRound: num(s["currentRound"]),
    settledRound: num(s["settledRound"]),
    settleCursor: num(s["settleCursor"]),
    seatCount: num(s["seatCount"]),
    aliveCount: num(s["aliveCount"]),
    pot: big(s["pot"]),
    seeded: big(s["seeded"]),
    rakeTaken: big(s["rakeTaken"]),
    escrowed: big(s["escrowed"]),
    burned: big(s["burned"]),
    payoutPool: big(s["payoutPool"]),
    refundPool: big(s["refundPool"]),
    winners: (s["winners"] as PublicKey[]).map((w) => w.toBase58()),
    entryFee: big(terms["entryFee"]),
    holdRequirement: big(terms["holdRequirement"]),
    rakeBps: num(terms["rakeBps"]),
    burnBps: num(terms["burnBps"]),
    capacity: num(terms["capacity"]),
    treasury: terms["treasury"] as PublicKey,
    deadline: num(s["deadline"]),
  };
}

export const hexRoot = (bytes: number[] | Uint8Array): Hex => toHexString(Uint8Array.from(bytes));

export type { TransactionSignature };

// ---------------------------------------------------------------- reading the field

/**
 * Seat account layout, for the offset a filter needs.
 *
 * discriminator(8) │ session(8) │ player(32) │ seat_no(2) │ last_survived(2) │ …
 */
const SEAT_SESSION_OFFSET = 8;

export interface SeatState {
  player: Pubkey;
  seatNo: number;
  lastSurvivedRound: number;
  entry: bigint;
  /** The gate, held by the vault for the session and returned when it closes. */
  escrow: bigint;
  /** Where this seat's money goes back to, pinned when the entry was pledged. */
  payoutTokens: PublicKey;
  paid: boolean;
}

/**
 * Every seat in a session, in seat order.
 *
 * There is no array to read: a seat is its own account, which is what lets each player
 * pay their own rent and keeps the session account a fixed size however many turn up. The
 * cost is that listing the field is a `getProgramAccounts` scan filtered on the session,
 * rather than one field read.
 */
export async function seatsFor(client: GameClient, session: number): Promise<SeatState[]> {
  const accounts = await client.program.account.seat.all([
    { memcmp: { offset: SEAT_SESSION_OFFSET, bytes: bs58.encode(u64(session)) } },
  ]);

  return accounts
    .map(({ account }) => {
      const a = account as unknown as Record<string, unknown>;
      const n = (v: unknown): number => Number(isBn(v) ? v.toString() : v);
      return {
        player: (a["player"] as PublicKey).toBase58(),
        seatNo: n(a["seatNo"]),
        lastSurvivedRound: n(a["lastSurvivedRound"]),
        entry: BigInt(String(a["entry"])),
        escrow: BigInt(String(a["escrow"])),
        payoutTokens: a["payoutTokens"] as PublicKey,
        paid: Boolean(a["paid"]),
      };
    })
    .sort((a, b) => a.seatNo - b.seatNo);
}

// ---------------------------------------------------------------- paying out

/**
 * How many payouts ride in one transaction.
 *
 * Each takes six accounts, and the 1232-byte cap is the same one that forces settlement to
 * chunk. Five leaves room for the signature and the fixed overhead.
 */
export const PAYOUT_BATCH = 5;

export interface Owed {
  player: Pubkey;
  /** The account the entry came from. The program will not accept any other. */
  tokens: PublicKey;
}

export interface PaidOut {
  paid: Pubkey[];
  failed: { player: Pubkey; reason: string }[];
}

/**
 * Send everyone what they are owed.
 *
 * Nobody claims anything. The house pays the moment a session closes, and the player never
 * signs — the destination was fixed when they pledged, so there is nothing for them to
 * authorise and nothing for the house to redirect.
 *
 * The batching has one rule that matters: **a batch that fails is retried one payment at a
 * time.** Bundling is only a fee optimisation, and it must never become a way for one
 * unreachable account to hold up everyone else's money. That was the property the old
 * pull-based design existed to guarantee, and it survives here by being explicit.
 */
export async function payOut(
  client: GameClient,
  session: number,
  mint: PublicKey,
  owed: readonly Owed[],
): Promise<PaidOut> {
  const paid: Pubkey[] = [];
  const failed: { player: Pubkey; reason: string }[] = [];

  const build = async (one: Owed): Promise<TransactionInstruction> =>
    client.program.methods.paySeat()
      .accountsPartial({
        session: client.pdas.session(session),
        seat: client.pdas.seat(session, new PublicKey(one.player)),
        vault: client.pdas.vault(session),
        playerTokens: one.tokens,
        mint,
        caller: client.operator.publicKey,
        tokenProgram: client.tokenProgram,
      })
      .instruction();

  const send = async (batch: readonly Owed[]): Promise<void> => {
    const transaction = new Transaction();
    for (const one of batch) transaction.add(await build(one));
    await sendAndConfirmTransaction(client.connection, transaction, [client.operator], {
      commitment: "confirmed",
    });
  };

  for (let at = 0; at < owed.length; at += PAYOUT_BATCH) {
    const batch = owed.slice(at, at + PAYOUT_BATCH);
    try {
      await send(batch);
      paid.push(...batch.map((one) => one.player));
    } catch {
      // One of them is bad. Find out which by paying each on its own, so the rest still get
      // their money in this same pass rather than waiting for anyone to intervene.
      for (const one of batch) {
        try {
          await send([one]);
          paid.push(one.player);
        } catch (error) {
          failed.push({
            player: one.player,
            reason: error instanceof Error ? error.message.split("\n")[0]! : String(error),
          });
        }
      }
    }
  }

  return { paid, failed };
}

/**
 * Who is owed what, from the chain's own record.
 *
 * Derived from seat state rather than from anything the house remembers, so a restart in
 * the middle of paying picks up exactly where it left off — the `paid` flags on chain are
 * the only bookkeeping, and a payment already made is simply not in the list.
 */
export function owedBy(session: SessionState, seats: readonly SeatState[]): Owed[] {
  // Every seat is owed something once a session closes, because every seat has a gate
  // sitting in the vault — winners, the refund tier and everyone knocked out alike. What
  // differs is only the amount, and the program works that out for itself.
  if (session.phase !== "finished" && session.phase !== "aborted") return [];
  return seats
    .filter((seat) => !seat.paid)
    .map((seat) => ({ player: seat.player, tokens: seat.payoutTokens }));
}

export interface ConfigState {
  authority: Pubkey;
  operator: Pubkey;
  mint: Pubkey;
  currentSession: number;
  entryFee: bigint;
  holdRequirement: bigint;
  rakeBps: number;
  burnBps: number;
  capacity: number;
  treasury: PublicKey;
  /** Share of the burn reserve destroyed per crank. */
  burnRateBps: number;
  /** Seconds between cranks. */
  burnInterval: number;
  /** Unix seconds of the last crank. The next is due at this plus the interval. */
  lastBurnAt: number;
  /** Everything actually destroyed so far, across every session. */
  burnedTotal: bigint;
}

export async function configState(client: GameClient): Promise<ConfigState> {
  const raw = await client.program.account.config.fetch(client.pdas.config);
  const c = raw as unknown as Record<string, unknown>;
  const terms = c["terms"] as Record<string, unknown>;
  return {
    authority: (c["authority"] as PublicKey).toBase58(),
    operator: (c["operator"] as PublicKey).toBase58(),
    mint: (c["mint"] as PublicKey).toBase58(),
    currentSession: Number(String(c["currentSession"])),
    entryFee: BigInt(String(terms["entryFee"])),
    holdRequirement: BigInt(String(terms["holdRequirement"])),
    rakeBps: Number(terms["rakeBps"]),
    burnBps: Number(terms["burnBps"]),
    capacity: Number(terms["capacity"]),
    treasury: terms["treasury"] as PublicKey,
    burnRateBps: Number(c["burnRateBps"]),
    burnInterval: Number(String(c["burnInterval"])),
    lastBurnAt: Number(String(c["lastBurnAt"])),
    burnedTotal: BigInt(String(c["burnedTotal"])),
  };
}

/** What is queued to burn but not yet destroyed. */
export async function burnReserveBalance(client: GameClient): Promise<bigint> {
  const account = await client.connection.getTokenAccountBalance(client.pdas.burnReserve);
  return BigInt(account.value.amount);
}

/**
 * Destroy the due share of the burn reserve.
 *
 * Permissionless, so this is a convenience rather than a privilege — any holder can run it
 * if the house does not. Resolves to what was burned, or null when it was not yet due or
 * the reserve was empty: both are ordinary outcomes of running this on a timer, not errors
 * worth waking anyone for.
 */
export async function crankBurn(client: GameClient): Promise<bigint | null> {
  const before = await burnReserveBalance(client);
  try {
    await client.program.methods
      .crankBurn()
      .accountsPartial({
        config: client.pdas.config,
        burnReserve: client.pdas.burnReserve,
        mint: (await configState(client)).mint,
        caller: client.operator.publicKey,
        tokenProgram: client.tokenProgram,
      })
      .rpc();
  } catch (error) {
    const message = String(error);
    if (message.includes("BurnTooSoon") || message.includes("BurnReserveEmpty")) return null;
    throw error;
  }
  return before - (await burnReserveBalance(client));
}

/** Open the next lobby. Only the operator may, and only once the last session is over. */
export async function openSession(client: GameClient, next: number): Promise<void> {
  await client.program.methods
    .openSession()
    .accountsPartial({
      config: client.pdas.config,
      session: client.pdas.session(next),
      vault: client.pdas.vault(next),
      previous: next > 1 ? client.pdas.session(next - 1) : null,
      mint: (await configState(client)).mint,
      operator: client.operator.publicKey,
      systemProgram: SystemProgram.programId,
      // Not optional, and not inferable. Anchor can fill in a `Program<Token>` because its
      // address is a constant; an `Interface<TokenInterface>` has no fixed address, so
      // every caller has to say which token program the mint belongs to.
      tokenProgram: client.tokenProgram,
    })
    .rpc();
}
