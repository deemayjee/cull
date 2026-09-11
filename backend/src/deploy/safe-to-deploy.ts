import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import { configState, gameClient, loadKeypair, SolanaSession } from "../solana.js";

/**
 * Is it safe to restart the House right now?
 *
 * Deploying mid-round does not inconvenience a session — it destroys it. The seed for a
 * round is drawn from the slot hash immediately after its commit slot, and SlotHashes
 * retains roughly 512 slots, about three and a half minutes. A container restart takes
 * about that long. If the House posts a commit root and then goes away, it can come back
 * to find the slot has scrolled out of the sysvar: `draw_seed` fails permanently, nothing
 * can be revealed, and the only way out is `abort`.
 *
 * Nobody loses money — every entry and gate comes back — but the game is gone, and a
 * player watching it is shown a house that appears broken.
 *
 * So this refuses unless the chain is somewhere a restart cannot hurt: a lobby that has
 * not locked, or a session already over.
 *
 *   npx tsx src/deploy/safe-to-deploy.ts && railway up --detach
 *
 * Exits 0 when safe, 1 when not, so `&&` does the right thing.
 */

const IDL = fileURLToPath(new URL("../../../target/idl/last_three.json", import.meta.url));

/** Phases where nothing is mid-flight. Anything else is a round in progress. */
const SAFE = new Set(["registration", "finished", "aborted"]);

async function main(): Promise<void> {
  const rpc = process.env["RPC_URL"];
  if (!rpc) throw new Error("RPC_URL is not set");

  // Any key will do: this only reads. `loadKeypair` takes a path, so an inline
  // OPERATOR_KEY is parsed here rather than written to a temporary file.
  const inline = process.env["OPERATOR_KEY"];
  const keypair = inline
    ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(inline) as number[]))
    : loadKeypair(`${process.env["HOME"]}/.config/solana/id.json`);

  const client = gameClient(rpc, IDL, keypair);
  const config = await configState(client);
  if (config.currentSession === 0) {
    console.log("○ △ □  no session has ever opened — safe to deploy");
    return;
  }

  const state = await new SolanaSession(client, config.currentSession).state();
  const phase = String(state.phase);

  if (SAFE.has(phase)) {
    console.log(`○ △ □  session ${config.currentSession} is ${phase} — safe to deploy`);
    return;
  }

  console.error(
    `\n   ✕  session ${config.currentSession} is mid-round (${phase}, round ${state.currentRound}).\n` +
      `      Restarting now can strand the round: the seed must be drawn within ~512 slots\n` +
      `      of its commit, and a deploy takes longer than that. Wait for the podium, or\n` +
      `      pass --force if you accept losing this session.\n`,
  );
  process.exit(1);
}

if (process.argv.includes("--force")) {
  console.log("○ △ □  --force: skipping the check");
} else {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
