/** What the browser needs to talk to the program, fetched fresh on every phase change. */
export interface ChainConfig {
  rpc: string;
  /** The program every session runs in. */
  programId: string;
  /** The session running right now. It changes when the loop opens the next one. */
  session: number;
  /** The SPL mint players hold and pledge. */
  mint: string;
  /**
   * Whether this is a demo build.
   *
   * Gates the things that only exist against a throwaway chain — the faucet above all.
   * The server refuses them regardless; this only stops the UI offering them.
   */
  demo: boolean;
  /** A throwaway key for playing without an extension. Absent outside a demo build. */
  testKey?: number[];
  /** True when `public/theme.mp3` exists; otherwise the theme is synthesised. */
  hasTheme: boolean;
}

export async function fetchConfig(): Promise<ChainConfig> {
  const res = await fetch("/api/config", { cache: "no-store" });
  if (!res.ok) throw new Error(((await res.json()) as { error: string }).error);
  return (await res.json()) as ChainConfig;
}
