import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import anchor from "@coral-xyz/anchor";

const { BN } = anchor;
import { configState, gameClient, tokenProgramFor } from "../solana.js";

/**
 * The four things the authority can do, and nothing else.
 *
 * These instructions existed in the program from the start with no way to call them, which
 * is its own kind of bug: an emergency you cannot respond to is indistinguishable from one
 * you did not plan for. Rotating a leaked operator key at three in the morning should not
 * begin with writing a script.
 *
 *   npx tsx src/deploy/admin.ts show
 *   npx tsx src/deploy/admin.ts abort              [session]   (operator signs this one)
 *   npx tsx src/deploy/admin.ts set-operator       <pubkey>
 *   npx tsx src/deploy/admin.ts set-burn-schedule  <rateBps> <intervalSeconds>
 *   npx tsx src/deploy/admin.ts set-terms                       (values from the environment)
 *   npx tsx src/deploy/admin.ts set-authority      <pubkey> --yes
 *
 * The authority signs all of them. `AUTHORITY_KEY` if set, otherwise `OPERATOR_KEY` —
 * because `initialize` leaves the two the same, and the whole point of `set-authority` is
 * to stop that being true.
 */

const IDL = fileURLToPath(new URL("../../../target/idl/last_three.json", import.meta.url));

const log = (message: string): void => console.log(`\x1b[38;5;198m○ △ □\x1b[0m  ${message}`);
const warn = (message: string): void => console.log(`\x1b[38;5;214m   ⚠\x1b[0m  ${message}`);

class Refused extends Error {}

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Refused(`${name} is not set`);
  return value;
}

function loadKey(...names: string[]): Keypair {
  for (const name of names) {
    const inline = process.env[name];
    if (inline) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(inline) as number[]));
    const path = process.env[`${name}PAIR`];
    if (path && existsSync(path)) {
      return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8")) as number[]));
    }
  }
  throw new Refused(`set one of: ${names.join(", ")}`);
}

function pubkey(raw: string | undefined, what: string): PublicKey {
  if (!raw) throw new Refused(`${what} is required`);
  try {
    return new PublicKey(raw);
  } catch {
    throw new Refused(`"${raw}" is not a valid ${what}`);
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const args = rest.filter((a) => !a.startsWith("--"));
  const flags = new Set(rest.filter((a) => a.startsWith("--")));

  const rpc = need("RPC_URL");
  const authority = loadKey("AUTHORITY_KEY", "OPERATOR_KEY");

  const bare = gameClient(rpc, IDL, authority);
  const current = await configState(bare);
  const tokenProgram = await tokenProgramFor(bare.connection, new PublicKey(current.mint));
  const client = gameClient(rpc, IDL, authority, "confirmed", tokenProgram);

  const accounts = { config: client.pdas.config, authority: authority.publicKey };

  // `abort` is the operator's, not the authority's, and the two diverge the moment the
  // authority moves to a multisig — which is exactly when you most want to be able to
  // abandon a stuck session quickly.
  if (command === "abort") {
    const operator = loadKey("OPERATOR_KEY");
    if (operator.publicKey.toBase58() !== current.operator) {
      throw new Refused(
        `signing with ${operator.publicKey.toBase58()} but the operator is ${current.operator}`,
      );
    }
    const id = args[0] ? Number(args[0]) : current.currentSession;
    if (!Number.isInteger(id) || id < 1) throw new Refused(`"${args[0]}" is not a session id`);

    const operatorClient = gameClient(rpc, IDL, operator, "confirmed", tokenProgram);
    log(`aborting session ${id}`);
    // Aborting is not losing anyone's money: every entry AND every gate comes back, and
    // `pay_seat` is permissionless, so the sweep happens whether or not the House is up.
    await operatorClient.program.methods
      .abort()
      .accountsPartial({
        config: operatorClient.pdas.config,
        session: operatorClient.pdas.session(id),
        operator: operator.publicKey,
      })
      .rpc();
    log("done — every entry and gate is refundable, and the next lobby can open");
    return;
  }

  if (authority.publicKey.toBase58() !== current.authority && command !== "show") {
    throw new Refused(
      `the key you are signing with is ${authority.publicKey.toBase58()},\n` +
        `   but the configured authority is ${current.authority}.\n` +
        `   Set AUTHORITY_KEY to the right one — the program will reject this otherwise.`,
    );
  }

  switch (command) {
    case "show": {
      console.log("");
      console.log(`  cluster        ${rpc.split("?")[0]}`);
      console.log(`  authority      ${current.authority}`);
      console.log(`  operator       ${current.operator}`);
      console.log(`  mint           ${current.mint}`);
      console.log(`  treasury       ${current.treasury.toBase58()}`);
      console.log(`  session        ${current.currentSession}`);
      console.log(`  hold / entry   ${current.holdRequirement} / ${current.entryFee}`);
      console.log(`  rake / burn    ${current.rakeBps} / ${current.burnBps} bps`);
      console.log(`  burn schedule  ${current.burnRateBps} bps every ${current.burnInterval}s`);
      console.log(`  burned total   ${current.burnedTotal}`);
      console.log("");
      if (current.authority === current.operator) {
        warn("authority and operator are the SAME key — a stolen hot key can retune the game");
      }
      return;
    }

    case "set-operator": {
      const next = pubkey(args[0], "operator pubkey");
      log(`operator ${current.operator} → ${next.toBase58()}`);
      await client.program.methods.setOperator(next).accountsPartial(accounts).rpc();
      log("done — the old key can no longer run a session");
      return;
    }

    case "set-burn-schedule": {
      const rate = Number(args[0]);
      const interval = Number(args[1]);
      if (!Number.isInteger(rate) || rate < 1 || rate > 10_000) {
        throw new Refused(`rate must be 1..10000 bps, got "${args[0]}"`);
      }
      if (!Number.isInteger(interval) || interval < 1) {
        throw new Refused(`interval must be a positive number of seconds, got "${args[1]}"`);
      }
      log(`burn ${current.burnRateBps}bps/${current.burnInterval}s → ${rate}bps/${interval}s`);
      await client.program.methods
        .setBurnSchedule(rate, new BN(interval))
        .accountsPartial(accounts)
        .rpc();
      log("done — takes effect at the next crank");
      return;
    }

    case "set-terms": {
      // Read from the environment, like `bootstrap`, so there is one description of what
      // the terms are rather than a set of numbers typed at a prompt.
      const terms = {
        treasury: pubkey(need("TREASURY"), "treasury"),
        holdRequirement: new BN(need("HOLD")),
        entryFee: new BN(need("ENTRY_FEE")),
        rakeBps: Number(need("RAKE_BPS")),
        burnBps: Number(process.env["BURN_BPS"] ?? 0),
        capacity: Number(need("CAPACITY")),
        disputeWindow: new BN(process.env["DISPUTE_WINDOW"] ?? 3600),
        maxDuration: new BN(process.env["MAX_DURATION"] ?? 86_400),
        payoutBps: (process.env["PAYOUT_BPS"] ?? "5000,3000,2000")
          .split(",")
          .map((p) => Number(p.trim())) as [number, number, number],
      };
      log(`hold ${current.holdRequirement} → ${terms.holdRequirement.toString()}`);
      log(`entry ${current.entryFee} → ${terms.entryFee.toString()}`);
      log(`rake/burn ${current.rakeBps}/${current.burnBps} → ${terms.rakeBps}/${terms.burnBps} bps`);
      // Worth stating plainly, because it is the reassuring half: a session already open
      // keeps the terms it opened with. Nobody is repriced mid-game.
      log("sessions already open are unaffected — terms are copied in at open_session");
      await client.program.methods.setTerms(terms).accountsPartial(accounts).rpc();
      log("done — applies to the next session opened");
      return;
    }

    case "set-authority": {
      const next = pubkey(args[0], "authority pubkey");
      if (!flags.has("--yes")) {
        throw new Refused(
          `this hands control of the terms to ${next.toBase58()} and CANNOT be undone\n` +
            `   from this key — only the new authority can hand it back. If that address is\n` +
            `   wrong, or is a multisig you cannot actually sign with, the terms are frozen\n` +
            `   forever. Re-run with --yes once you have verified it.`,
        );
      }
      log(`authority ${current.authority} → ${next.toBase58()}`);
      await client.program.methods.setAuthority(next).accountsPartial(accounts).rpc();

      const after = await configState(client);
      if (after.authority !== next.toBase58()) throw new Error("authority did not change");
      log(`done — authority is now ${after.authority}`);
      log("this key can no longer change the terms, the operator, or the burn schedule");
      return;
    }

    default:
      throw new Refused(
        `unknown command ${command ? `"${command}"` : ""}\n` +
          `   show | abort | set-operator | set-burn-schedule | set-terms | set-authority`,
      );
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
