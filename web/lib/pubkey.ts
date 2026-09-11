import { PublicKey } from "@solana/web3.js";

/** A base58 pubkey, or null. Parsing is the validation. */
export function asPubkey(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return new PublicKey(raw).toBase58();
  } catch {
    return null;
  }
}
