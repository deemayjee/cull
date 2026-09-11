"use client";

import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import {
  SolanaSignAndSendTransaction,
  SolanaSignMessage,
  type SolanaSignAndSendTransactionFeature,
  type SolanaSignMessageFeature,
} from "@solana/wallet-standard-features";
import { StandardConnect, type StandardConnectFeature } from "@wallet-standard/features";
import { Connection, Keypair, PublicKey, Transaction, type Commitment } from "@solana/web3.js";

/**
 * Finding and using a wallet.
 *
 * Solana wallets announce themselves through the Wallet Standard, which is the same idea
 * as EIP-6963 on the EVM side and exists for the same reason: a single `window.solana`
 * slot means whichever extension loads last wins, and the others become invisible.
 *
 * There is a small irony worth recording. The first user-facing bug this project ever hit
 * was Phantom refusing a custom EVM chain — Phantom is a Solana wallet, and the audience
 * this game is for mostly holds one. On this chain it is a first-class citizen.
 */

export type WalletKind = "injected" | "test";

export interface Connection_ {
  readonly address: string;
  readonly kind: WalletKind;
  /** Sign a move. No transaction, no fee — this is the whole point of sealed moves. */
  signMessage(message: Uint8Array): Promise<Uint8Array>;
  /** Send a transaction the player pays for: pledging, claiming. */
  signAndSend(transaction: Transaction, connection: Connection): Promise<string>;
}

export interface DiscoveredWallet {
  readonly name: string;
  readonly icon: string | undefined;
  readonly id: string;
  readonly wallet: Wallet;
}

const supports = (wallet: Wallet): boolean =>
  StandardConnect in wallet.features &&
  SolanaSignMessage in wallet.features &&
  SolanaSignAndSendTransaction in wallet.features;

/**
 * Watch for wallets, and keep watching.
 *
 * Extensions register asynchronously and some register late, so a one-shot read at mount
 * misses whatever had not loaded yet. The returned function unsubscribes.
 */
export function discoverWallets(onChange: (wallets: DiscoveredWallet[]) => void): () => void {
  const { get, on } = getWallets();

  const publish = (): void =>
    onChange(
      get()
        .filter(supports)
        .map((wallet) => ({
          name: wallet.name,
          icon: wallet.icon,
          id: wallet.name,
          wallet,
        })),
    );

  publish();
  const offRegister = on("register", publish);
  const offUnregister = on("unregister", publish);
  return () => {
    offRegister();
    offUnregister();
  };
}

export async function connectWallet(found: DiscoveredWallet): Promise<Connection_> {
  const wallet = found.wallet;
  const connect = (wallet.features as StandardConnectFeature)[StandardConnect];
  const { accounts } = await connect.connect();
  const account = accounts[0];
  if (!account) throw new Error(`${wallet.name} returned no account`);

  return fromAccount(wallet, account);
}

/**
 * Which chain to tell the wallet we are on.
 *
 * This was hardcoded to `solana:localnet`, which is true of exactly one deployment — the
 * demo. A wallet asked to sign a localnet transaction while set to devnet either refuses
 * or signs against the wrong cluster, and neither failure says why.
 *
 * Read from the endpoint, then checked against what the account actually supports: a
 * wallet that does not offer the chain we inferred is better served by its own first
 * choice than by a string it will reject.
 */
function chainFor(connection: Connection, account: WalletAccount): `solana:${string}` {
  const endpoint = connection.rpcEndpoint.toLowerCase();
  const guess: `solana:${string}` = endpoint.includes("devnet")
    ? "solana:devnet"
    : endpoint.includes("testnet")
      ? "solana:testnet"
      : endpoint.includes("localhost") || endpoint.includes("127.0.0.1")
        ? "solana:localnet"
        : "solana:mainnet";

  const supported = account.chains as readonly string[] | undefined;
  if (supported && supported.length > 0 && !supported.includes(guess)) {
    const fallback = supported.find((c) => c.startsWith("solana:"));
    if (fallback) return fallback as `solana:${string}`;
  }
  return guess;
}

function fromAccount(wallet: Wallet, account: WalletAccount): Connection_ {
  const sign = (wallet.features as SolanaSignMessageFeature)[SolanaSignMessage];
  const send = (wallet.features as SolanaSignAndSendTransactionFeature)[
    SolanaSignAndSendTransaction
  ];

  return {
    address: account.address,
    kind: "injected",
    async signMessage(message) {
      const [result] = await sign.signMessage({ account, message });
      if (!result) throw new Error("the wallet returned no signature");
      return result.signature;
    },
    async signAndSend(transaction, connection) {
      const { blockhash } = await connection.getLatestBlockhash();
      transaction.recentBlockhash = blockhash;
      // A Wallet Standard account's `publicKey` is RAW BYTES, not a web3.js PublicKey.
      // Assigning it straight across type-checked only because of an `as never` that
      // silenced exactly the error it should have raised: `serialize()` then calls
      // `feePayer.toJSON()`, a Uint8Array has no such method, and the pledge dies with
      // "this.feePayer.toJSON is not a function".
      transaction.feePayer = new PublicKey(account.publicKey);
      const [result] = await send.signAndSendTransaction({
        account,
        chain: chainFor(connection, account),
        transaction: transaction.serialize({ requireAllSignatures: false, verifySignatures: false }),
      });
      if (!result) throw new Error("the wallet returned no signature");
      return bs58Encode(result.signature);
    },
  };
}

/**
 * A throwaway keypair the local game hands out, for playing without an extension.
 *
 * Only ever safe against a local validator with fake money, which is why the server does
 * not serve the key outside a demo build — see `lib/mode.ts`.
 */
export function connectTestWallet(secret: number[], commitment: Commitment = "confirmed"): Connection_ {
  const keypair = Keypair.fromSecretKey(Uint8Array.from(secret));
  return {
    address: keypair.publicKey.toBase58(),
    kind: "test",
    async signMessage(message) {
      const { ed25519 } = await import("@noble/curves/ed25519.js");
      return ed25519.sign(message, keypair.secretKey.slice(0, 32));
    },
    async signAndSend(transaction, connection) {
      const { sendAndConfirmTransaction } = await import("@solana/web3.js");
      return sendAndConfirmTransaction(connection, transaction, [keypair], { commitment });
    },
  };
}

function bs58Encode(bytes: Uint8Array): string {
  // Imported lazily so the encoder is not in the bundle for wallets that never sign.
  //
  // Both shapes, because bs58 v6 is ESM and `require` of it returns the namespace — the
  // encoder sits on `.default`, and reaching for `.encode` gets undefined. The failure
  // lands AFTER the wallet has signed and the transaction has gone through, so the seat
  // is claimed and the screen still shows an error, which is the most confusing shape a
  // bug can take.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require("bs58") as {
    encode?: (b: Uint8Array) => string;
    default?: { encode: (b: Uint8Array) => string };
  };
  const encode = mod.encode ?? mod.default?.encode;
  if (!encode) throw new Error("bs58 exposed no encoder");
  return encode(bytes);
}

const KIND_KEY = "last-three:wallet-kind";

export function rememberKind(kind: WalletKind | null): void {
  try {
    if (kind === null) localStorage.removeItem(KIND_KEY);
    else localStorage.setItem(KIND_KEY, kind);
  } catch {
    /* private browsing; the game works without remembering */
  }
}

export const rpcConnection = (rpc: string, commitment: Commitment = "confirmed"): Connection =>
  new Connection(rpc, commitment);
