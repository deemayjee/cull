"use client";

import { useCallback, useEffect, useState } from "react";
import { sequenceFor, type GameSpec } from "@backend/games";
import { MIN_FIELD } from "@backend/ladder";
import type { GameState } from "@/lib/types";
import { secondsLeft, tokens } from "@/lib/format";
import { fetchConfig, type ChainConfig } from "@/lib/client-config";
import type { Connection_ as Wallet } from "@/lib/wallet";
import { rememberKind } from "@/lib/wallet";
import { WalletModal } from "@/components/Connect";
import { Splash } from "@/components/Splash";
import { theme } from "@/lib/audio";
import { Lobby } from "@/components/Lobby";
import { Deck, Hero } from "@/components/Deck";
import { SeatGrid } from "@/components/SeatGrid";
import { Arena } from "@/components/Arena";
import { Results } from "@/components/Results";
import { Finished } from "@/components/Finished";

const LABELS: Record<GameState["phase"], string> = {
  lobby: "Doors close in",
  window: "Window shuts in",
  results: "Next game in",
  finished: "Over",
};

export default function Page() {
  const [config, setConfig] = useState<ChainConfig | null>(null);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [state, setState] = useState<GameState | null>(null);
  const [boot, setBoot] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [entered, setEntered] = useState(false);
  const [picking, setPicking] = useState(false);
  const [sound, setSound] = useState(true);

  // Refetched on every phase change, not just at boot: when a game ends the House opens
  // the next one at a different address, and a browser holding the old one would sign
  // moves for a game that is over.
  const phase = state?.phase;
  useEffect(() => {
    fetchConfig()
      .then(setConfig)
      .catch((e: Error) => setBoot(e.message));
  }, [phase]);

  const refresh = useCallback(async () => {
    const query = wallet ? `?address=${wallet.address}` : "";
    const res = await fetch(`/api/state${query}`, { cache: "no-store" });
    if (!res.ok) {
      setBoot(((await res.json()) as { error: string }).error);
      return;
    }
    setBoot(null);
    setState((await res.json()) as GameState);
  }, [wallet]);

  // The server advances its own clock lazily on read, so polling is what keeps the
  // season moving as well as what keeps the screen current.
  useEffect(() => {
    void refresh();
    const poll = setInterval(() => void refresh(), 1200);
    return () => clearInterval(poll);
  }, [refresh]);

  // A separate, faster tick so the countdown moves smoothly between polls.
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(tick);
  }, []);

  if (!entered) {
    return (
      <Splash
        ready={state !== null && config !== null}
        error={boot}
        hasTheme={config?.hasTheme ?? false}
        onEnter={() => setEntered(true)}
      />
    );
  }

  if (!state || !config) return <div className="boot">connecting…</div>;

  const left = secondsLeft(state.deadline);
  const total = state.phaseSeconds || 60;
  // Only worth naming when the house has put money in; otherwise it is the pot again.
  const pledged = BigInt(state.pot) - BigInt(state.seeded);

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
        <div className="wordmark">
          <span className="shapes">○△□</span>
          CULL
        </div>
        <div className="spacer" />
        <button
          className={`sound-btn ${sound ? "on" : ""}`}
          onClick={() => void theme().toggle(config.hasTheme).then(setSound)}
          aria-pressed={sound}
          title={sound ? "mute" : "unmute"}
        >
          {sound ? "♪" : "✕"}
        </button>
        {wallet ? (
          <button
            className="wallet-pill"
            onClick={() => {
              rememberKind(null);
              setWallet(null);
            }}
            title="disconnect"
          >
            <span className={`dot ${wallet.kind}`} />
            {wallet.address.slice(0, 6)}…{wallet.address.slice(-4)}
          </button>
        ) : (
          <button className="connect-btn" onClick={() => setPicking(true)}>
            Connect wallet
          </button>
        )}
        </div>
      </header>

      <div className="shell">

      <div className="clockbar">
        {state.phase === "finished" ? (
          // The clock is gone but its space is not; leaving it blank read as a broken
          // header rather than as a finished game.
          <div className="clock-what over">
            <span className="clock-label">Season over</span>
            <span className="clock-sub">
              settled on chain · {state.refundSeats} entries returned
            </span>
          </div>
        ) : (
          <>
            {/* No deadline means no clock — a lobby short of a field is waiting, not
                counting, and a countdown that could reach zero without starting anything
                would be lying about what happens next. */}
            {state.deadline === null ? (
              <div className="clock waiting-clock">
                <span className="clock-value">{state.seatsClaimed}</span>
                <span className="clock-unit">of {MIN_FIELD}</span>
              </div>
            ) : (
              <div className={`clock ${left <= 10 ? "urgent" : ""}`}>
                <span className="clock-value">{String(left).padStart(2, "0")}</span>
                <span className="clock-unit">sec</span>
              </div>
            )}
            <div className="clock-what">
              <span className="clock-label">
                {state.phase === "lobby" && state.deadline === null
                  ? "Waiting for players"
                  : LABELS[state.phase]}
              </span>
              <span className="clock-sub">
                {state.phase === "lobby"
                  ? state.deadline === null
                    ? `${MIN_FIELD} needed before the doors can close`
                    : `${state.seatsClaimed} in the lobby of ${state.capacity} seats`
                  : state.phase === "window"
                    ? `${state.game?.name} · ${state.survivorsThisRound} of ${state.aliveCount} survive`
                    : "results holding"}
              </span>
            </div>
          </>
        )}
        <div className="pot">
          <div className="pot-label">Pot</div>
          <div className="pot-value">{tokens(state.pot, state.decimals)}</div>
          <div className="pot-sub">
            1st takes {tokens(state.projected[0], state.decimals)}
            {pledged !== BigInt(state.pot) && <> · {tokens(pledged.toString(), state.decimals)} pledged</>}
          </div>
        </div>
      </div>

      <div className="rail">
        <div
          className={`rail-fill ${state.phase === "results" ? "calm" : ""}`}
          style={{
            // Empty while there is no countdown. `left` is 0 without a deadline, and a
            // rail computed from it would read as a timer that has already run out.
            width: `${
              state.deadline === null && state.phase !== "finished"
                ? 0
                : state.phase === "finished"
                  ? 100
                  : Math.min(100, (left / total) * 100)
            }%`,
          }}
        />
      </div>

      {/* The strip tracks progress through a game that is running. In the lobby there is
          no progress to track and the ladder is not even fixed yet, so the lineup panel
          carries what is coming instead. */}
      {state.phase !== "lobby" && (
      <div className="rounds">
        {sequenceFor(state.totalRounds || 1).map((game: GameSpec) => {
          const past = state.history.find((h) => h.round === game.round);
          const now_ = state.round === game.round && state.phase !== "finished";
          const cls = past ? (past.survived ? "done" : "out") : now_ ? "now" : "";
          return (
            <div key={game.round} className={`round-pip ${cls}`}>
              <span className="rp-n">
                R{game.round}
                {state.ladder[game.round] ? ` · ${state.ladder[game.round]} left` : ""}
              </span>
              <span className="rp-name">{game.name}</span>
            </div>
          );
        })}
      </div>
      )}

      {state.houseError ? (
        <div className="err">
          the house tripped: {state.houseError} — retrying
        </div>
      ) : state.waiting ? (
        // Deliberately not `err`. This is the game working: a lobby filling, a dispute
        // window running down.
        <div className="waiting">{state.waiting}</div>
      ) : null}

      <main className="stage">
        {/* The shelf goes above the pledge panel: what you are buying into, then the
            buying. Reversing them asks for a decision before showing the thing. */}
        {state.phase === "lobby" && <Hero state={state} />}

        {/* Two columns, not one long scroll.
            The field used to run full width directly under the clock, which put the game
            itself below the fold at every field size worth playing — you scrolled down to
            choose, scrolled up to see who was left, and did it again every round with a
            clock running. Side by side, the thing you do and the thing you watch are both
            in the first screen. */}
        <div className="board-split">
          <div className="board-main">
            {state.phase === "lobby" ? (
              <Lobby
                state={state}
                wallet={wallet}
                config={config}
                onDone={refresh}
                onConnect={() => setPicking(true)}
              />
            ) : state.phase === "window" ? (
              <Arena
                state={state}
                wallet={wallet}
                onDone={refresh}
                onConnect={() => setPicking(true)}
              />
            ) : state.phase === "results" ? (
              <Results state={state} />
            ) : (
              <Finished state={state} wallet={wallet} config={config} onDone={refresh} />
            )}
          </div>

          {/* Sticky, so it stays beside a long results board rather than scrolling away. */}
          {state.phase !== "finished" && (
            <aside className="board-side">
              <SeatGrid state={state} />
            </aside>
          )}
        </div>

        {state.phase === "lobby" && <Deck state={state} />}
      </main>

      {picking && (
        <WalletModal config={config} onConnect={setWallet} onClose={() => setPicking(false)} />
      )}

      {/* `now` drives the countdown re-render; referenced so it is not dead state. */}
      <span hidden>{now}</span>
      </div>
    </>
  );
}
