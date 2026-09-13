import { fileURLToPath } from "node:url";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { gameClient, tokenProgramFor, SolanaSession } from "../solana.js";

/**
 * Read a session's phase straight off the chain.
 *
 *   npx tsx src/deploy/check-session.ts 35
 *
 * `admin show` reports the config, which carries the *current* session id and nothing
 * about any given session's state — so after an abort there was no way to confirm the
 * abort had landed short of sending another transaction and seeing it revert.
 */

const IDL = fileURLToPath(new URL("../../../target/idl/last_three.json", import.meta.url));

async function main(): Promise<void> {
  const rpc = process.env["RPC_URL"]!;
  const key = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(process.env["OPERATOR_KEY"]!) as number[]),
  );
  const connection = new Connection(rpc, "confirmed");
  const tp = await tokenProgramFor(connection, new PublicKey(process.env["MINT"]!));
  const client = gameClient(rpc, IDL, key, "confirmed", tp);

  for (const arg of process.argv.slice(2)) {
    const s = await new SolanaSession(client, Number(arg)).state();
    console.log(`  session ${arg}  phase=${s.phase}  round=${s.currentRound}`);
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
