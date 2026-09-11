import { NextResponse } from "next/server";
import { house } from "@/lib/server-season";
import { asPubkey } from "@/lib/pubkey";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const raw = new URL(request.url).searchParams.get("address");
    const viewer = asPubkey(raw);
    return NextResponse.json(await house().state(viewer));
  } catch (error) {
    // The browser only ever sees one line of this; the stack is the half that says why.
    console.error("[state] read failed:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 503 },
    );
  }
}
