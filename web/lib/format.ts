/**
 * Whole tokens, comma-grouped. Everything on screen is a round number of tokens.
 *
 * The decimals come from the mint and are handed down with the game state, because they
 * are a property of whatever token this deployment runs on. Hardcoding them is how this
 * function spent the move to Solana dividing by 10^18 — right for an ERC20, wrong by a
 * factor of a billion for an SPL mint, and rendering every amount on every screen as 0.
 */
export function tokens(raw: string | null | undefined, decimals: number): string {
  if (!raw) return "0";
  return (BigInt(raw) / 10n ** BigInt(decimals)).toLocaleString("en-US");
}

export const seatNo = (n: number): string => `#${String(n).padStart(3, "0")}`;

/** `4Nd9…8fQx` — enough of an address to recognise, short enough to sit in a pill. */
export const shortAddress = (a: string): string => `${a.slice(0, 4)}…${a.slice(-4)}`;

/** Seconds remaining until `deadline`, never negative. */
export function secondsLeft(deadline: number | null): number {
  if (deadline === null) return 0;
  return Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
}
