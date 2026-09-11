import { keccak_256 } from "@noble/hashes/sha3.js";
import bs58 from "bs58";

/**
 * The small things every other file needs, with no chain library behind them.
 *
 * These used to come from viem. Keeping them in one place — rather than importing a
 * Solana SDK into the game logic — is what let `ladder.ts` and most of `games.ts` survive
 * a change of chain untouched.
 */

/** A base58-encoded 32-byte public key. */
export type Pubkey = string;

/** A 0x-prefixed hex string. Hashes and salts travel as these. */
export type Hex = `0x${string}`;

export function toHexString(bytes: Uint8Array): Hex {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return `0x${out}`;
}

export function fromHexString(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0) throw new Error(`odd-length hex: ${hex}`);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function keccak256(data: Uint8Array): Hex {
  return toHexString(keccak_256(data));
}

/** Hash arbitrary text — used for seeded draws, where the input is a label. */
export function keccakText(text: string): Hex {
  return keccak256(new TextEncoder().encode(text));
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ------------------------------------------------------------ little-endian

/** Solana encodes integers little-endian; every length prefix below follows Borsh. */
export function u16le(value: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value, true);
  return out;
}

export function u32le(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
}

export function u64le(value: number | bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), true);
  return out;
}

export const pubkeyBytes = (key: Pubkey): Uint8Array => bs58.decode(key);
export const bytesToPubkey = (bytes: Uint8Array): Pubkey => bs58.encode(bytes);

/** A big integer read from a hash, for deriving a bounded draw from a seed. */
export function hashToBigInt(hash: Hex): bigint {
  return BigInt(hash);
}
