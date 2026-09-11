import { NextResponse } from "next/server";
import { house } from "@/lib/server-season";
import { asPubkey } from "@/lib/pubkey";

export const dynamic = "force-dynamic";

type Action = "claimSeat" | "paySeat";
const ALLOWED: Action[] = ["claimSeat", "paySeat"];

/**
 * Hand the browser an unsigned transaction to approve.
 *
 * The House builds it because it already holds the IDL and the PDAs; the player signs it
 * because only they can. Nothing here can move a player's tokens — `claimSeat` names them
 * as the authority, so an unsigned transaction is inert.
 *
 * `paySeat` is here as a fallback, not as the normal path. The house pushes every seat
 * the moment a session closes; this is what a player uses if that push could not reach
 * them. Being the caller buys no say in the destination — the program only pays the
 * account the entry was pledged from.
 */
export async function POST(request: Request) {
  try {
    const { action, player } = (await request.json()) as { action: Action; player: string };
    if (!ALLOWED.includes(action)) throw new Error(`unknown action: ${action}`);

    const address = asPubkey(player);
    if (!address) throw new Error("no player address");

    return NextResponse.json({ transaction: await house().buildTransaction(action, address) });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 400 },
    );
  }
}
