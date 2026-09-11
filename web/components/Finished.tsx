"use client";

import { useState } from "react";
import type { GameState } from "@/lib/types";
import type { Connection_ as Wallet } from "@/lib/wallet";
import type { ChainConfig } from "@/lib/client-config";
import { rpcConnection } from "@/lib/wallet";
import { seatNo, shortAddress, tokens } from "@/lib/format";

const PLACES = ["1st", "2nd", "3rd"];
const SPLIT = [50n, 30n, 20n];

export function Finished({
  state,
  wallet,
  config,
  onDone,
}: {
  state: GameState;
  /** Null while the visitor is only watching. */
  wallet: Wallet | null;
  config: ChainConfig;
  onDone: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const winners = state.lastResult?.outcomes.filter((o) => o.survived) ?? [];
  const you = state.you;

  // The fallback path only. The house pushes every prize and every refund the moment a
  // session closes; this is what a player uses if that push could not reach their account.
  const collect = async () => {
    if (!wallet) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/tx", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "paySeat", player: wallet.address }),
      });
      if (!res.ok) throw new Error(((await res.json()) as { error: string }).error);

      const { transaction } = (await res.json()) as { transaction: string };
      const { Transaction } = await import("@solana/web3.js");
      await wallet.signAndSend(
        Transaction.from(Buffer.from(transaction, "base64")),
        rpcConnection(config.rpc),
      );
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message.split("\n")[0]! : String(e));
    }
    setBusy(false);
  };

  return (
    <>
      <p className="eyebrow">
        {state.payingOut > 0
          ? `Paying out · ${state.payingOut} ${state.payingOut === 1 ? "seat" : "seats"} to go`
          : "Session over · settled on chain"}
      </p>
      <h1 className="title">The Last Three</h1>

      <div className="terms">
        <div className="term">
          <div className="term-label">Final pot</div>
          <div className="term-value gold">{tokens(state.pot, state.decimals)}</div>
          <div className="term-note">
            {BigInt(state.seeded) > 0n
              ? `every pledge from the field, plus ${tokens(state.seeded, state.decimals)} seeded`
              : "every pledge from the field"}
          </div>
        </div>
        <div className="term">
          <div className="term-label">House rake</div>
          <div className="term-value pink">{tokens(state.rakeTaken, state.decimals)}</div>
          <div className="term-note">{state.rakeBps / 100}% — paid to treasury</div>
        </div>
        <div className="term">
          <div className="term-label">Queued to burn</div>
          <div className="term-value pink">{tokens(state.burned, state.decimals)}</div>
          <div className="term-note">
            {state.burnBps / 100}% — into the reserve, destroyed daily
          </div>
        </div>
        <div className="term">
          <div className="term-label">Split three ways</div>
          <div className="term-value teal">{tokens(state.payoutPool, state.decimals)}</div>
          <div className="term-note">50 / 30 / 20</div>
        </div>
        <div className="term">
          <div className="term-label">Entries returned</div>
          <div className="term-value">{state.refundSeats}</div>
          <div className="term-note">everyone who reached the last {state.refundSeats + 3}</div>
        </div>
      </div>

      {error && <div className="err">{error}</div>}

      <div className="winners">
        {winners.map((w, i) => (
          <div
            key={w.address}
            className={`winner ${w.you ? "you" : ""}`}
            style={{ animationDelay: `${i * 140}ms` }}
          >
            <span className="place">{PLACES[i]}</span>
            <span className="no">{seatNo(w.seat)}</span>
            <span className="who">{shortAddress(w.address)}</span>
            <span className="amt">
              {tokens(((BigInt(state.payoutPool ?? "0") * SPLIT[i]!) / 100n).toString(), state.decimals)}
            </span>
          </div>
        ))}
      </div>

      {you?.won ? (
        <div className="actions">
          {you.paid ? (
            <>
              <div className="paid">
                <span className="paid-mark" aria-hidden />
                <span className="paid-amt">{tokens(you.won, state.decimals)}</span>
                <span className="paid-word">sent to your wallet</span>
              </div>
              <span className="action-note">
                paid the moment the session closed — you did not have to ask
              </span>
            </>
          ) : (
            <>
              <button className="cta" onClick={() => void collect()} disabled={busy}>
                {busy ? "sending…" : `Collect ${tokens(you.won, state.decimals)}`}
              </button>
              <span className="action-note">
                the house could not reach your wallet — send it yourself
              </span>
            </>
          )}
        </div>
      ) : you?.refundDue ? (
        <>
          <div className="verdict">
            <div className="verdict-head">You got your money back</div>
            <div className="verdict-body">
              Bunk {seatNo(you.seat ?? 0)} reached the last {state.refundSeats + 3}. Short of the podium, but
              your <b>{tokens(state.entryFee, state.decimals)}</b> comes back — you are down nothing.
            </div>
          </div>
          <div className="actions">
            {you.paid ? (
              <div className="paid">
                <span className="paid-mark" aria-hidden />
                <span className="paid-amt">{tokens(you.entryBack, state.decimals)}</span>
                <span className="paid-word">returned to your wallet</span>
              </div>
            ) : (
              <button className="cta" onClick={() => void collect()} disabled={busy}>
                {busy ? "sending…" : `Collect ${tokens(you.entryBack, state.decimals)}`}
              </button>
            )}
          </div>
        </>
      ) : (
        you?.seat != null && (
          <div className="verdict dead">
            <div className="verdict-head">You did not make it</div>
            <div className="verdict-body">
              Bunk {seatNo(you.seat)} went out before the last {state.refundSeats + 3}. Your{" "}
              <b>{tokens(state.entryFee, state.decimals)}</b> stays in the pot.
            </div>
          </div>
        )
      )}

      {state.payingOut > 0 && (
        <p className="action-note">
          The next lobby opens once everyone is paid — your gate is returned with it, and you
          cannot enter the next session until it is back.
        </p>
      )}

      <Run history={state.history} seat={you?.seat ?? null} />
    </>
  );
}

/**
 * Your run, as a timeline rather than a table.
 *
 * The distinction that matters is between a round you lost and a round you were never
 * in. Rendering both as "out" told a player who reached round two that they had also
 * been eliminated in rounds three and four, which is not a thing that can happen.
 */
function Run({
  history,
  seat,
}: {
  history: GameState["history"];
  seat: number | null;
}) {
  if (seat === null || history.length === 0) return null;

  // The exit is the first round you were in and did not come out of — or, if you simply
  // stopped appearing, the first round you were not in at all.
  const exit = history.findIndex((h) => !h.played || !h.survived);
  const reached = exit === -1 ? history.length : exit;

  return (
    <section className="run">
      <header className="run-head">
        <h3 className="run-title">Your run</h3>
        <span className="run-sub">
          Bunk {seatNo(seat)} · {reached} of {history.length} rounds cleared
        </span>
      </header>

      <ol className="run-list">
        {history.map((h, i) => {
          const state_ =
            h.played && h.survived ? "cleared" : i === exit ? "exit" : "absent";
          return (
            <li key={h.round} className={`run-step ${state_}`}>
              <span className="rs-mark" aria-hidden />
              <span className="rs-round">R{h.round}</span>
              <span className="rs-name">{h.name}</span>
              <span className="rs-detail">
                {state_ === "cleared"
                  ? h.detail
                  : state_ === "exit"
                    ? h.played
                      ? h.detail
                      : "no move sealed before the window shut"
                    : "played without you"}
              </span>
              <span className="rs-state">
                {state_ === "cleared" ? "cleared" : state_ === "exit" ? "out here" : "—"}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
