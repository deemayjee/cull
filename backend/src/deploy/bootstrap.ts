import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  ExtensionType,
  createAssociatedTokenAccount,
  createMint,
  getAssociatedTokenAddressSync,
  getMint,
  getTransferFeeConfig,
  getExtensionTypes,
} from "@solana/spl-token";
import anchor from "@coral-xyz/anchor";

const { BN } = anchor;
import { configState, gameClient, tokenProgramFor } from "../solana.js";

/**
 * Configure a deployed program on a real cluster.
 *
 * The counterpart to `demo/start-session.ts`, and deliberately not the same file. The demo
 * spawns a validator, mints its own token and invents a treasury; none of that is anything
 * you want pointed at a chain other people can reach. This script assumes the program is
 * already deployed, takes every value from the environment, and refuses far more than it
 * creates.
 *
 *   npx tsx src/deploy/bootstrap.ts [--create-mint] [--create-treasury-ata] [--dry-run]
 *
 * It is safe to run twice. If the config account already exists it prints what is there and
 * changes nothing — retuning terms afterwards is `set_terms` and `set_burn_schedule`, which
 * are authority-only and do not go through here.
 */

const FLAGS = new Set(process.argv.slice(2));
const has = (flag: string): boolean => FLAGS.has(`--${flag}`);

const IDL = fileURLToPath(new URL("../../../target/idl/last_three.json", import.meta.url));

/** Enough for the config account, the reserve token account, and fees with room to spare. */
const MIN_OPERATOR_SOL = 0.05;

const log = (message: string): void => console.log(`\x1b[38;5;198m○ △ □\x1b[0m  ${message}`);
const warn = (message: string): void => console.log(`\x1b[38;5;214m   ⚠\x1b[0m  ${message}`);

class Refused extends Error {}

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Refused(`${name} is not set`);
  return value;
}

/** `OPERATOR_KEY` as a JSON array, or `OPERATOR_KEYPAIR` as a path to one. */
function loadOperator(): Keypair {
  const inline = process.env["OPERATOR_KEY"];
  if (inline) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(inline) as number[]));

  const path = process.env["OPERATOR_KEYPAIR"];
  if (!path) throw new Refused("set OPERATOR_KEY (a JSON array) or OPERATOR_KEYPAIR (a path)");
  if (!existsSync(path)) throw new Refused(`no keypair at ${path}`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8")) as number[]));
}

function payoutBps(): [number, number, number] {
  const raw = process.env["PAYOUT_BPS"] ?? "5000,3000,2000";
  const parts = raw.split(",").map((p) => Number(p.trim()));
  if (parts.length !== 3 || parts.some((p) => !Number.isInteger(p) || p < 0)) {
    throw new Refused(`PAYOUT_BPS must be three integers, got "${raw}"`);
  }
  return parts as [number, number, number];
}

/**
 * Everything the program itself would reject, checked here first.
 *
 * Not redundant. A failed `initialize` on a real cluster costs a transaction and returns a
 * hex error code; a failure here names the variable that is wrong.
 */
function validate(terms: {
  rakeBps: number;
  burnBps: number;
  capacity: number;
  payout: [number, number, number];
  burnRateBps: number;
  burnInterval: number;
  hold: bigint;
  entry: bigint;
}): void {
  const take = terms.rakeBps + terms.burnBps;
  if (take > 1000) throw new Refused(`RAKE_BPS + BURN_BPS is ${take}; the program caps the total at 1000 (10%)`);
  if (terms.capacity < 12) throw new Refused(`CAPACITY is ${terms.capacity}; the minimum field is 12`);
  const sum = terms.payout.reduce((a, b) => a + b, 0);
  if (sum !== 10_000) throw new Refused(`PAYOUT_BPS sums to ${sum}, not 10000`);
  if (terms.burnRateBps < 1 || terms.burnRateBps > 10_000) {
    throw new Refused(`BURN_RATE_BPS is ${terms.burnRateBps}; it must be between 1 and 10000`);
  }
  if (terms.burnInterval < 1) throw new Refused(`BURN_INTERVAL must be positive`);
  if (terms.entry >= terms.hold) {
    // Not a program rule, but a game that stakes more than it gates is a different game:
    // one loss would drop a player below the gate and out of the next session.
    warn(`ENTRY_FEE (${terms.entry}) is not smaller than HOLD (${terms.hold}) — one loss puts a player under the gate`);
  }
}

async function main(): Promise<void> {
  const rpc = need("RPC_URL");
  const programId = new PublicKey(need("PROGRAM_ID"));
  const treasury = new PublicKey(need("TREASURY"));
  const decimals = Number(need("DECIMALS"));
  const operator = loadOperator();

  const terms = {
    hold: BigInt(need("HOLD")),
    entry: BigInt(need("ENTRY_FEE")),
    rakeBps: Number(need("RAKE_BPS")),
    burnBps: Number(process.env["BURN_BPS"] ?? 0),
    capacity: Number(need("CAPACITY")),
    disputeWindow: Number(process.env["DISPUTE_WINDOW"] ?? 3600),
    maxDuration: Number(process.env["MAX_DURATION"] ?? 86_400),
    payout: payoutBps(),
    burnRateBps: Number(process.env["BURN_RATE_BPS"] ?? 2000),
    burnInterval: Number(process.env["BURN_INTERVAL"] ?? 86_400),
  };
  validate(terms);

  log(`cluster ${rpc}`);
  log(`operator ${operator.publicKey.toBase58()}`);

  let client = gameClient(rpc, IDL, operator);
  const connection = client.connection;

  // ---------------------------------------------------------------- preflight
  const sol = (await connection.getBalance(operator.publicKey)) / LAMPORTS_PER_SOL;
  log(`operator holds ${sol.toFixed(4)} SOL`);
  if (sol < MIN_OPERATOR_SOL) {
    throw new Refused(
      `the operator needs at least ${MIN_OPERATOR_SOL} SOL to pay rent for the config and the burn reserve`,
    );
  }

  const program = await connection.getAccountInfo(programId);
  if (!program) throw new Refused(`nothing is deployed at ${programId.toBase58()} — run \`solana program deploy\` first`);
  if (!program.executable) throw new Refused(`${programId.toBase58()} exists but is not executable`);
  log(`program live at ${programId.toBase58()}`);

  // ---------------------------------------------------------------- the mint
  let mintAddress: PublicKey;
  if (has("create-mint") && has("dry-run")) {
    // A dry run that creates a mint is not a dry run. There is no useful middle answer
    // here: without a mint the checks below have nothing to check.
    throw new Refused("--dry-run and --create-mint are contradictory; create the mint first, then dry-run against it");
  }
  if (has("create-mint")) {
    // Devnet convenience, off by default. A mint this script creates has the operator as
    // its mint authority, which is exactly what you do NOT want in production — there, pass
    // a mint you already made and whose authority you have already revoked.
    warn("creating a throwaway mint with the operator as mint authority — never do this on mainnet");
    mintAddress = await createMint(
      connection,
      operator,
      operator.publicKey,
      null, // no freeze authority, ever
      decimals,
      undefined,
      undefined,
      TOKEN_2022_PROGRAM_ID,
    );
    log(`minted ${mintAddress.toBase58()}`);
  } else {
    mintAddress = new PublicKey(need("MINT"));
  }

  const tokenProgram = await tokenProgramFor(connection, mintAddress);
  const mint = await getMint(connection, mintAddress, "confirmed", tokenProgram);
  log(`mint ${mintAddress.toBase58()} (${tokenProgram.equals(TOKEN_2022_PROGRAM_ID) ? "Token-2022" : "SPL"})`);

  if (mint.decimals !== decimals) {
    throw new Refused(
      `DECIMALS is ${decimals} but the mint says ${mint.decimals} — every figure on screen would be off by a factor of ${10 ** Math.abs(decimals - mint.decimals)}`,
    );
  }

  if (mint.freezeAuthority && !has("allow-freeze-authority")) {
    throw new Refused(
      `this mint has a freeze authority (${mint.freezeAuthority.toBase58()}).\n` +
        `   Whoever holds it can freeze a winner's payout account, which quietly undoes every\n` +
        `   other guarantee about not being able to touch player money. Revoke it, or pass\n` +
        `   --allow-freeze-authority if you are testing and know what you are giving up.`,
    );
  }

  // A fee-on-transfer token breaks the pot: the vault receives less than the entry, so the
  // session promises payouts it cannot fund. There is no partial support to offer here.
  if (tokenProgram.equals(TOKEN_2022_PROGRAM_ID)) {
    const fee = getTransferFeeConfig(mint);
    if (fee) throw new Refused("this mint charges a transfer fee; the pot cannot be accounted for correctly");
    const extensions = getExtensionTypes(mint.tlvData).filter(
      (e) => e !== ExtensionType.TransferFeeConfig,
    );
    if (extensions.length > 0) {
      warn(`mint carries Token-2022 extensions (${extensions.join(", ")}) — only plain transfers are exercised by the tests`);
    }
  }

  // ---------------------------------------------------------------- the treasury
  const treasuryAta = getAssociatedTokenAddressSync(mintAddress, treasury, true, tokenProgram);
  const existing = await connection.getAccountInfo(treasuryAta);
  if (!existing) {
    if (!has("create-treasury-ata")) {
      throw new Refused(
        `the treasury has no token account for this mint.\n` +
          `   Expected: ${treasuryAta.toBase58()}\n` +
          `   Without it the rake transfer fails and the FIRST session wedges at finalize with\n` +
          `   every player's money still in the vault. Create it, or re-run with --create-treasury-ata.`,
      );
    }
    log("creating the treasury's associated token account");
    await createAssociatedTokenAccount(connection, operator, mintAddress, treasury, undefined, tokenProgram);
  }
  log(`treasury ${treasury.toBase58()} → ${treasuryAta.toBase58()}`);

  // ---------------------------------------------------------------- idempotence
  client = gameClient(rpc, IDL, operator, "confirmed", tokenProgram);
  const alreadyThere = await connection.getAccountInfo(client.pdas.config);
  if (alreadyThere) {
    const current = await configState(client);
    log("this program is already initialized — nothing to do");
    console.log("");
    console.log(`  authority      ${current.authority}`);
    console.log(`  operator       ${current.operator}`);
    console.log(`  mint           ${current.mint}`);
    console.log(`  session        ${current.currentSession}`);
    console.log(`  hold / entry   ${current.holdRequirement} / ${current.entryFee}`);
    console.log(`  rake / burn    ${current.rakeBps} / ${current.burnBps} bps`);
    console.log(`  burn schedule  ${current.burnRateBps} bps every ${current.burnInterval}s`);
    console.log(`  burned so far  ${current.burnedTotal}`);
    console.log("");
    console.log("  Terms are changed with `set_terms`; the burn schedule with `set_burn_schedule`.");
    console.log("  Both are authority-only and neither is done by this script.");
    if (current.mint !== mintAddress.toBase58()) {
      warn(`MINT does not match the configured mint — the mint is fixed at initialize and cannot be changed`);
    }
    return;
  }

  if (has("dry-run")) {
    log("preflight passed — stopping before initialize because --dry-run was given");
    return;
  }

  // ---------------------------------------------------------------- initialize
  log("initializing");
  await client.program.methods
    .initialize(
      {
        treasury,
        holdRequirement: new BN(terms.hold.toString()),
        entryFee: new BN(terms.entry.toString()),
        rakeBps: terms.rakeBps,
        burnBps: terms.burnBps,
        capacity: terms.capacity,
        disputeWindow: new BN(terms.disputeWindow),
        maxDuration: new BN(terms.maxDuration),
        payoutBps: terms.payout,
      },
      terms.burnRateBps,
      new BN(terms.burnInterval),
    )
    .accountsPartial({
      config: client.pdas.config,
      mint: mintAddress,
      burnReserve: client.pdas.burnReserve,
      authority: operator.publicKey,
      tokenProgram,
      systemProgram: SystemProgram.programId,
    })
    .rpc();

  // Read it back rather than trusting the send. A confirmed transaction and a correctly
  // configured program are not the same claim.
  const written = await configState(client);
  const reserve = await connection.getAccountInfo(client.pdas.burnReserve);
  if (!reserve) throw new Error("initialize succeeded but the burn reserve was not created");

  console.log("");
  log("initialized");
  console.log("");
  console.log(`  config PDA     ${client.pdas.config.toBase58()}`);
  console.log(`  burn reserve   ${client.pdas.burnReserve.toBase58()}`);
  console.log(`  authority      ${written.authority}`);
  console.log(`  operator       ${written.operator}`);
  console.log(`  burn schedule  ${written.burnRateBps} bps every ${written.burnInterval}s`);
  console.log("");
  console.log("  Publish the burn reserve address. It accumulates between burns, and the only");
  console.log("  answer to \"why are those tokens still there\" is that anyone can watch it drain.");
  console.log("");
  console.log("  The authority is the operator key right now. Move it to a multisig with");
  console.log("  `set_authority` before this takes real money.");
  console.log("");

  if (has("create-mint")) {
    console.log(`  Add to your environment:  MINT=${mintAddress.toBase58()}`);
    console.log("");
  }
}

main().catch((error: unknown) => {
  if (error instanceof Refused) {
    console.error(`\n\x1b[38;5;203m   ✕\x1b[0m  ${error.message}\n`);
    process.exit(1);
  }
  console.error(error);
  process.exit(1);
});
