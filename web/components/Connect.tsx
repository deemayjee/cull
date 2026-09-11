"use client";

import { useEffect, useState } from "react";
import type { Connection_ as Wallet, DiscoveredWallet } from "@/lib/wallet";
import { connectTestWallet, connectWallet, discoverWallets, rememberKind } from "@/lib/wallet";
import type { ChainConfig } from "@/lib/client-config";

/**
 * One button, top right, and a modal behind it.
 *
 * Connecting is not the game, so it does not get the stage. The lobby fills and the pot
 * climbs whether or not you have a wallet; this is the door you go through when you
 * decide to actually play.
 */
export function WalletModal({
  config,
  onConnect,
  onClose,
}: {
  config: ChainConfig;
  onConnect: (c: Wallet) => void;
  onClose: () => void;
}) {
  const [wallets, setWallets] = useState<DiscoveredWallet[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Every installed wallet announces itself; the legacy window.ethereum slot only ever
  // holds one of them, which is how Phantom ends up blocking MetaMask.
  useEffect(() => discoverWallets(setWallets), []);

  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);

  const connect = async (wallet: DiscoveredWallet) => {
    setBusy(wallet.id);
    setError(null);
    try {
      const connection = await connectWallet(wallet);
      rememberKind("injected");
      onConnect(connection);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message.split("\n")[0]! : String(e));
    }
    setBusy(null);
  };

  const useTestWallet = async () => {
    setBusy("test");
    setError(null);
    try {
      const connection = await connectTestWallet(config.testKey!);
      rememberKind("test");
      onConnect(connection);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy(null);
  };

  return (
    <div className="modal-scrim" onClick={onClose} role="presentation">
      <div
        className="modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Connect a wallet"
      >
        <div className="modal-head">
          <h2 className="modal-title">Connect a wallet</h2>
          <button className="modal-x" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        {error && <div className="err">{error}</div>}

        <div className="wallet-list">
          {wallets.map((wallet) => (
            <button
              key={wallet.id}
              className="wallet-row"
              onClick={() => void connect(wallet)}
              disabled={busy !== null}
            >
              {wallet.icon ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={wallet.icon} alt="" className="wr-icon" />
              ) : (
                <span className="wr-icon placeholder" />
              )}
              <span className="wr-name">{wallet.name}</span>
              <span className="wr-go">{busy === wallet.id ? "connecting…" : "→"}</span>
            </button>
          ))}

          {wallets.length === 0 && (
            <div className="wallet-empty">No browser wallet detected.</div>
          )}

          {/* Only ever offered when the server is willing to hand out a key, which it
              is not outside a demo build. */}
          {config.testKey && (
            <button
              className="wallet-row test"
              onClick={() => void useTestWallet()}
              disabled={busy !== null}
            >
              <span className="wr-icon placeholder rust" />
              <span className="wr-name">
                Test wallet
                <em>pre-funded key, no extension — local play only</em>
              </span>
              <span className="wr-go">{busy === "test" ? "connecting…" : "→"}</span>
            </button>
          )}
        </div>

        <p className="modal-note">
          Any wallet that announces itself through the Wallet Standard appears here — Phantom,
          Solflare, Backpack. Sealing a move is a signature, not a transaction, so it costs nothing
          and asks for nothing but your approval.
        </p>
      </div>
    </div>
  );
}
