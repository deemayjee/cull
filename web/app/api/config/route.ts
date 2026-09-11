import { existsSync } from "node:fs";
import { join } from "node:path";
import { NextResponse } from "next/server";
import { house } from "@/lib/server-season";
import { DEMO } from "@/lib/mode";

export const dynamic = "force-dynamic";

/**
 * Chain and contract details the browser needs to transact for itself.
 *
 * `testKey` is one of anvil's own keys, offered as a one-click way in for anyone
 * without a browser wallet. It is only ever safe against a throwaway local chain, so it
 * is omitted entirely outside a demo build — the browser then never offers the option,
 * because the option is the key.
 */
export async function GET() {
  try {
    const config = await house().publicConfig();
    return NextResponse.json({
      ...config,
      testKey: DEMO ? config.testKey : undefined,
      // Checked here rather than probed from the browser: a HEAD for a file that is
      // usually absent logs a 404 in every visitor's console for no reason.
      hasTheme: existsSync(join(process.cwd(), "public", "theme.mp3")),
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 503 },
    );
  }
}
