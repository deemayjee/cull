import { NextResponse } from "next/server";
import type { Move } from "@backend/games";
import { house } from "@/lib/server-season";
import { asPubkey } from "@/lib/pubkey";

export const dynamic = "force-dynamic";

import type { Hex, Pubkey } from "@backend/primitives";

interface Body {
  session: number;
  round: number;
  player: Pubkey;
  move: string[];
  decoded: Move;
  salt: Hex;
  signature: Hex;
}

/**
 * Seal a move.
 *
 * Checked exactly as it would be in production: wrong round, wrong signer, a move the
 * game itself refuses, or a second submission are all rejected before the round's
 * Merkle root is built.
 */
export async function POST(request: Request) {
  const h = house();
  let body: Body;
  try {
    body = (await request.json()) as Body;
    await h.submitMove({ ...body, committedAt: Date.now() });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 400 },
    );
  }
  return NextResponse.json(await h.state(body.player));
}
