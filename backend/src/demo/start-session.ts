import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair, LAMPORTS_PER_SOL, SystemProgram } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  createAssociatedTokenAccount,
  createMint,
  mintTo,
} from "@solana/spl-token";
import anchor from "@coral-xyz/anchor";

const { BN } = anchor;
import { gameClient, loadKeypair, type GameClient } from "../solana.js";

/**
 * The demo mints Token-2022, because that is what most launches produce now and it is the
 * harder of the two paths. The program accepts either — it takes the token interface
 * rather than a fixed program — so a classic SPL mint works here unchanged.
 */
const TOKEN_PROGRAM = TOKEN_2022_PROGRAM_ID;

/**
 * A local game, end to end.
 *
 * Spawns a validator, deploys the program, mints a token, funds bots and sets the terms.
 * It opens no session — the web server runs the loop, so it decides when the first lobby
 * starts and every one after it. That means the demo exercises the same path production
 * will, rather than a shortcut only the demo takes.
 */

const PORT = Number(process.env["RPC_PORT"] ?? 8899);
const RPC = `http://127.0.0.1:${PORT}`;
/** Clear of both the defaults and the test suite's block (8310-8360). */
const GOSSIP_PORT = Number(process.env["GOSSIP_PORT"] ?? 8100);
/**
 * NOT `PORT + 1`. The validator puts its websocket endpoint one above the RPC port, and
 * `solana program deploy` needs it — taking 8900 for the faucet made the deploy panic
 * inside its pubsub client, which reads as a broken deploy rather than a port clash.
 */
const FAUCET_PORT = Number(process.env["FAUCET_PORT"] ?? 9900);
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const STATE_FILE = new URL("../../../web/.session.json", import.meta.url);
const IDL = fileURLToPath(new URL("../../../target/idl/last_three.json", import.meta.url));

const CAPACITY = 100;
const BOTS = Number(process.env["BOTS"] ?? 60);
const DECIMALS = 6;
const unit = 10n ** BigInt(DECIMALS);
/** The gate. Escrowed for the length of a session and returned when it closes. */
const HOLD = 9_999_000n * unit;
/** Pledged into the pot: 5% of the gate. Forfeited if you are eliminated. */
const ENTRY = 499_950n * unit;
/** What the house takes. Low, because at a session every five minutes the rake compounds
 *  against every bankroll that keeps playing. */
const RAKE_BPS = 500;
/** Routed to the burn reserve with the rake. From a player's seat the two are one 6% take. */
const BURN_BPS = 100;
/** 20% of the reserve per crank. In production the interval is a day; here it is ten
 *  seconds, so a demo run long enough to finish two sessions also shows a burn happen. */
const BURN_RATE_BPS = 2000;
const BURN_INTERVAL = Number(process.env["BURN_INTERVAL"] ?? 10);
/** Short enough that the results pause outlasts it. */
const DISPUTE = 5;

const log = (message: string): void => console.log(`\x1b[38;5;198m○ △ □\x1b[0m  ${message}`);

async function main(): Promise<void> {
  const seed = process.env["SEED"] ?? Math.random().toString(36).slice(2, 8);

  log("starting a validator");
  // Every port pinned, none left to a default. `solana-test-validator` binds gossip on
  // 8000 unless told otherwise, and the test suite's validator takes that port too — so
  // running the tests and the demo at the same time made one of them die on startup with
  // nothing on stdout to say why, because `--quiet` sends the panic to the ledger log.
  const validator = spawn(
    "solana-test-validator",
    [
      "--reset",
      "--quiet",
      "--ledger", `${ROOT}/.ledger`,
      "--rpc-port", String(PORT),
      "--faucet-port", String(FAUCET_PORT),
      "--gossip-port", String(GOSSIP_PORT),
      "--dynamic-port-range", `${GOSSIP_PORT + 10}-${GOSSIP_PORT + 50}`,
    ],
    { stdio: "ignore" },
  );
  const stop = (): void => void validator.kill();
  process.on("SIGINT", () => {
    stop();
    process.exit(0);
  });
  process.on("exit", stop);

  const operator = loadKeypair(`${process.env["HOME"]}/.config/solana/id.json`);
  const client = await waitForValidator(operator);

  // `--arch v3` is not optional. Agave 4 refuses to deploy an older sbpf binary outright
  // — "Detected sbpf_version required by the executable which are not enabled" — and the
  // build defaults to v0, so a plain `cargo build-sbf` produces something undeployable.
  log("building the program");
  await run("cargo", ["build-sbf", "--arch", "v3"]);

  log("deploying the program");
  await run("solana", [
    "program",
    "deploy",
    "target/deploy/last_three.so",
    "--program-id",
    "target/deploy/last_three-keypair.json",
    "--url",
    RPC,
  ]);

  log("minting the token");
  const mint = await createMint(
    client.connection,
    operator,
    operator.publicKey,
    // No freeze authority. Keeping it would let the house freeze a winner's payout account,
    // which quietly undoes everything else about not being able to touch player money.
    null,
    DECIMALS,
    undefined,
    undefined,
    TOKEN_PROGRAM,
  );
  // The treasury is a wallet, and deliberately not the operator's. The terms record who
  // owns the rake; the token account it lands in is derived from that at finalize time,
  // so the two must never be confused for one another.
  const treasuryOwner = Keypair.generate();
  const treasuryTokens = await createAssociatedTokenAccount(
    client.connection,
    operator,
    mint,
    treasuryOwner.publicKey,
    undefined,
    TOKEN_PROGRAM,
  );

  log(`funding ${BOTS} bots — each ready to pledge ${ENTRY / unit}`);
  const bots = Array.from({ length: BOTS }, () => Keypair.generate());
  const players = [Keypair.generate()];
  for (const account of [...bots, ...players]) {
    await client.connection.requestAirdrop(account.publicKey, LAMPORTS_PER_SOL);
    const ata = await createAssociatedTokenAccount(
      client.connection,
      operator,
      mint,
      account.publicKey,
      undefined,
      TOKEN_PROGRAM,
    );
    // Enough for many sessions. The gate is ESCROWED, so a seat costs hold + entry up
    // front — but the gate comes back when the session pays out, and the House will not
    // open the next lobby until it has. So one gate plus n entries covers n games.
    await mintTo(client.connection, operator, mint, ata, operator, HOLD + ENTRY * 20n, [], undefined, TOKEN_PROGRAM);
  }

  log("setting the terms");
  await client.program.methods
    .initialize({
      treasury: treasuryOwner.publicKey,
      holdRequirement: new BN(HOLD.toString()),
      entryFee: new BN(ENTRY.toString()),
      rakeBps: RAKE_BPS,
      burnBps: BURN_BPS,
      capacity: CAPACITY,
      disputeWindow: new BN(DISPUTE),
      maxDuration: new BN(86_400),
      payoutBps: [5000, 3000, 2000],
    },
      BURN_RATE_BPS,
      new BN(BURN_INTERVAL),
    )
    .accountsPartial({
      config: client.pdas.config,
      mint,
      burnReserve: client.pdas.burnReserve,
      authority: operator.publicKey,
      tokenProgram: TOKEN_PROGRAM,
      systemProgram: SystemProgram.programId,
    })
    .rpc();

  writeFileSync(
    STATE_FILE,
    JSON.stringify(
      {
        rpc: RPC,
        programId: client.programId.toBase58(),
        mint: mint.toBase58(),
        treasury: treasuryOwner.publicKey.toBase58(),
        treasuryTokens: treasuryTokens.toBase58(),
        tokenProgram: TOKEN_PROGRAM.toBase58(),
        operatorKey: [...operator.secretKey],
        botKeys: bots.map((b) => [...b.secretKey]),
        playerKeys: players.map((p) => [...p.secretKey]),
        capacity: CAPACITY,
        hold: HOLD.toString(),
        entryFee: ENTRY.toString(),
        rakeBps: RAKE_BPS,
        burnBps: BURN_BPS,
        burnRateBps: BURN_RATE_BPS,
        burnInterval: BURN_INTERVAL,
        disputeWindow: DISPUTE,
        decimals: DECIMALS,
        seed,
      },
      null,
      2,
    ),
  );

  console.log("");
  log(`program live at ${client.programId.toBase58()}`);
  log("no session yet — the web server opens one, then another each time a session ends");
  log(`entry ${ENTRY / unit} · rake ${RAKE_BPS / 100}% · burn ${BURN_BPS / 100}% · ${BOTS} bots ready to walk in`);
  log(`burn reserve drains ${BURN_RATE_BPS / 100}% every ${BURN_INTERVAL}s (a day in production)`);
  log(`seed "${seed}"`);
  console.log("");
  console.log("  next:  cd ../web && npm run dev   →  http://localhost:3400");
  console.log("  (leave this running; ctrl-c tears the validator down)\n");

  await new Promise(() => {});
}

async function waitForValidator(operator: Keypair): Promise<GameClient> {
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      const client = gameClient(RPC, IDL, operator, "confirmed", TOKEN_PROGRAM);
      await client.connection.getVersion();
      await client.connection.requestAirdrop(operator.publicKey, 100 * LAMPORTS_PER_SOL);
      await new Promise((r) => setTimeout(r, 1200));
      return client;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const log = `${ROOT}/.ledger/validator.log`;
  const why = existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(-12).join("\n") : "";
  throw new Error(`validator never came up on ${RPC}\n${why}`);
}

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", cwd: ROOT });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`))));
  });
}

void main();
