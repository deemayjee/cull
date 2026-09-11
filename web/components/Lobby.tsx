"use client";

import { useState } from "react";
import type { GameState } from "@/lib/types";
import type { Connection_ as Wallet } from "@/lib/wallet";
import type { ChainConfig } from "@/lib/client-config";
import { sequenceFor } from "@backend/games";
import { MIN_FIELD, buildLadder } from "@backend/ladder";
import { seatNo, shortAddress, tokens } from "@/lib/format";
import { rpcConnection } from "@/lib/wallet";


/**
 * The lobby.
 *
 * A countdown, a pot that grows as people pledge, and one decision. Everything on this
 * screen exists to answer the same question — what does it cost, what can it pay, and
 * what happens when the clock stops.
 */
export function Lobby({
  state,
  wallet,
  config,
  onDone,
  onConnect,
}: {
  state: GameState;
  /** Null while the visitor is only watching the pot climb. */
  wallet: Wallet | null;
  config: ChainConfig;
  onDone: () => Promise<void>;
  onConnect: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const you = state.you;
  const joined = you?.seat != null;
  const entry = BigInt(state.entryFee);
  const hold = BigInt(state.holdRequirement);
  const balance = BigInt(you?.balance ?? "0");
  const need = hold + entry;
  const short = balance >= need ? 0n : need - balance;

  const fund = async () => {
    if (!wallet) return onConnect();
    setBusy("funding");
    setError(null);
    try {
      const res = await fetch(`/api/faucet?address=${wallet.address}`, { method: "POST" });
      if (!res.ok) throw new Error(((await res.json()) as { error: string }).error);
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy(null);
  };

  const join = async () => {
    if (!wallet) return onConnect();
    setError(null);
    try {
      // One transaction, and no approval before it. An SPL transfer names the owner as
      // the authority in the instruction itself, so there is no allowance to grant first
      // — the two-step approve-then-join of the EVM version does not exist here.
      setBusy("joining");
      const res = await fetch("/api/tx", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "claimSeat", player: wallet.address }),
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
    setBusy(null);
  };


  // The ladder is only fixed when the doors shut, so preview what the turnout so far
  // would earn. The clock bar already carries the pot, so nothing here repeats it.
  const ladder = state.ladder.length ? state.ladder : buildLadder(Math.max(state.seatsClaimed, MIN_FIELD));
  const games = sequenceFor(Math.max(ladder.length - 1, 1));
  const prizes = [
    { place: "1st", amount: state.projected[0] },
    { place: "2nd", amount: state.projected[1] },
    { place: "3rd", amount: state.projected[2] },
  ];

  return (
    <>
      <div className="lobby">
        <div className="pledge-card">
          <div className="pc-top">
            <span className="pc-eyebrow">Your ticket</span>
            <span className={`pc-badge ${joined ? "in" : ""}`}>{joined ? "You\u2019re in" : "Open"}</span>
          </div>

          <div className="pc-amount">
            <span className="pc-value">{tokens(state.entryFee, state.decimals)}</span>
            <span className="pc-unit">tokens</span>
          </div>
          {/* Two sentences, not two paragraphs of terms. The detail is in the rows below,
              where somebody looking for it will find it. */}
          <p className="pc-note">
            That is what you put at stake. Last to the closing rounds and you get it back.
          </p>

          <div className="pc-rows">
            <div className="pc-row">
              <span className="pcr-k">Gate, held</span>
              <span className="pcr-v">{tokens(state.holdRequirement, state.decimals)}</span>
              <span className="pcr-note">returned when the session ends</span>
            </div>
            <div className="pc-row">
              <span className="pcr-k">Your balance</span>
              <span
                className={`pcr-v ${!wallet ? "dim" : joined || you?.eligible ? "teal" : "pink"}`}
              >
                {wallet ? tokens(you?.balance, state.decimals) : "—"}
              </span>
              <span className="pcr-note">
                {/* Once you are in, the entry has left your wallet on purpose — reading
                    the remainder as "short" tells someone who just paid that they have
                    not paid. */}
                {!wallet
                  ? "connect to check"
                  : joined
                    ? "pledge is in the pot"
                    : you?.eligible
                      ? "eligible to enter"
                      : `${tokens(short.toString(), state.decimals)} short`}
              </span>
            </div>
          </div>

          <div className="prizes">
            <div className="prizes-head">
              <span>Make the last three and</span>
              <span className="prizes-note">grows with every player</span>
            </div>
            <div className="prize-row">
              {prizes.map((p, i) => (
                <div key={p.place} className={`prize ${i === 0 ? "first" : ""}`}>
                  <span className="pz-place">{p.place}</span>
                  <span className="pz-amount">{tokens(p.amount, state.decimals)}</span>
                </div>
              ))}
            </div>
          </div>

          {error && <div className="err">{error}</div>}

          <div className="pc-action">
            {!wallet ? (
              <button className="cta primary" onClick={onConnect}>
                Connect a wallet to play
              </button>
            ) : joined ? (
              <button className="cta done" disabled>
                Bunk {seatNo(you!.seat!)} is yours ✓
              </button>
            ) : !you?.eligible && config.demo ? (
              <button className="cta rust" onClick={() => void fund()} disabled={busy !== null}>
                {busy === "funding" ? "sending…" : `Get ${tokens(need.toString(), state.decimals)} test tokens`}
              </button>
            ) : !you?.eligible ? (
              // There is no faucet on a real chain, and the gate is the point of the game
              // rather than an obstacle to route around. Say what is required; the balance
              // row above already says how far short they are.
              <button className="cta" disabled>
                Hold {tokens(need.toString(), state.decimals)} to enter
              </button>
            ) : (
              <button className="cta primary" onClick={() => void join()} disabled={busy !== null}>
                {busy === "joining"
                  ? "taking your bunk\u2026"
                  : `Pledge ${tokens(state.entryFee, state.decimals)} · take a bunk`}
              </button>
            )}
            <p className="pc-fine">
              {joined
                ? "The doors shut when the clock stops."
                : wallet
                  ? `Connected as ${shortAddress(wallet.address)} · ${state.rakeBps / 100}% house · ${state.burnBps / 100}% burned`
                  : `${state.rakeBps / 100}% house · ${state.burnBps / 100}% burned · the top three split the rest`}
            </p>
          </div>
        </div>

        <div className="lobby-side">
          <div className="panel">
            <h3 className="panel-title">
              The games
              <span className="panel-aside">
                {ladder.length - 1} rounds at this turnout
              </span>
            </h3>
            <ol className="lineup">
              {games.map((g, i) => (
                <li key={g.round}>
                  <span className="lu-r">R{g.round}</span>
                  <span className="lu-name">{g.name}</span>
                  <span className="lu-left">{ladder[i + 1]} left</span>
                </li>
              ))}
            </ol>
          </div>

          <div className="panel">
            <h3 className="panel-title">How it runs</h3>
            <ol className="steps">
              <li>
                <span className="st-n">1</span>
                <span className="st-t">The clock stops, the doors shut. Whoever is inside plays.</span>
              </li>
              <li>
                <span className="st-n">2</span>
                <span className="st-t">
                  One sealed move per round, sixty seconds each. The field is cut every round.
                </span>
              </li>
              <li>
                <span className="st-n">3</span>
                <span className="st-t">Three are left. They split the pot 50 / 30 / 20.</span>
              </li>
              <li>
                <span className="st-n">4</span>
                <span className="st-t">
                  Everyone who reaches the closing rounds takes their pledge back.
                </span>
              </li>
            </ol>
          </div>
        </div>
      </div>

    </>
  );
}
