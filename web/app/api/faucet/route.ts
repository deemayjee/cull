import { NextResponse } from "next/server";
import { house } from "@/lib/server-season";
import { asPubkey } from "@/lib/pubkey";
import { DEMO } from "@/lib/mode";

export const dynamic = "force-dynamic";

/**
 * Local-chain faucet.
 *
 * A freshly connected wallet holds no tokens and no gas, so without this the entry
 * button is disabled forever and there is no way into the pool. A real deployment has
 * no equivalent — you arrive already holding the token.
 *
 * Answers 404 outside a demo build, so the route does not merely refuse in production,
 * it does not appear to exist.
 */
export async function POST(request: Request) {
  if (!DEMO) return new NextResponse(null, { status: 404 });
  try {
    const raw = new URL(request.url).searchParams.get("address");
    const address = asPubkey(raw);
    if (!address) throw new Error("no address");
    await house().fund(address);
    return NextResponse.json(await house().state(address));
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 400 },
    );
  }
}
