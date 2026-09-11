"use client";

import { useState } from "react";
import { BRIDGE_STEPS, SHAPES, encodeMove, type Move, type Shape } from "@backend/games";
import { messageBytes, moveMessage, newSalt } from "@backend/signing";
import { toHexString } from "@backend/primitives";
import type { GameState } from "@/lib/types";
import type { Connection_ as Wallet } from "@/lib/wallet";
import { seatNo } from "@/lib/format";
import { BridgeWalk, LightPick, RoomPick } from "./Scene";

/**
 * The game window.
 *
 * One sealed choice, a clock, and no way to change your mind. The controls differ per
 * game but the commitment is identical underneath — an EIP-712 signature that goes into
 * the round's Merkle root before anything is revealed.
 */
export function Arena({
  state,
  wallet,
  onDone,
  onConnect,
}: {
  state: GameState;
  /** Null while the visitor is only watching. */
  wallet: Wallet | null;
  onDone: () => Promise<void>;
  onConnect: () => void;
}) {
  const [move, setMove] = useState<Move>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const you = state.you;
  const game = state.game!;

  if (!you?.seat) {
    return (
      <div className="game-head">
        <p className="eyebrow">Round {state.round}</p>
        <h1 className="title">{game.name}</h1>
        <p className="rule">
          {wallet
            ? "You are not in this game. Watching only."
            : "Watching only — the doors shut before you were connected. The next lobby opens when this game ends."}
        </p>
      </div>
    );
  }

  if (!you.alive) {
    return (
      <div className="game-head">
        <p className="eyebrow">Round {state.round}</p>
        <h1 className="title">Eliminated</h1>
        <p className="rule">
          Bunk {seatNo(you.seat)} is out and the pledge is gone. The game plays on — watch the rest of them
          fall.
        </p>
      </div>
    );
  }

  const ready = isReady(game.key, move);

  const seal = async () => {
    if (!wallet) return onConnect();
    setBusy(true);
    setError(null);
    try {
      const encoded = encodeMove(game.key, move);
      const salt = newSalt();
      const unsigned = {
        session: state.session,
        round: state.round,
        player: wallet.address,
        move: encoded,
        salt,
      };

      // A signature, not a transaction: no fee, no block, no waiting. The wallet shows
      // the program, session, round and move in plain text — the session is in the
      // message because one program runs them all, and without it a move signed here
      // would verify against the same round of any other session.
      const signature = toHexString(
        await wallet.signMessage(messageBytes(moveMessage(state.programId, unsigned))),
      );
      const res = await fetch("/api/move", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...unsigned,
          decoded: move,
          salt,
          signature,
        }),
      });
      if (!res.ok) throw new Error(((await res.json()) as { error: string }).error);
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message.split("\n")[0]! : String(e));
    }
    setBusy(false);
  };

  return (
    <>
      <div className="game-head">
        <p className="eyebrow">
          Round {state.round} of {state.totalRounds} · bunk {seatNo(you.seat)} ·{" "}
          {state.survivorsThisRound} survive
        </p>
        <h1 className="title">{game.name}</h1>
        <p className="rule">{game.rule}</p>
      </div>

      {error && <div className="err">{error}</div>}

      {you.sealed ? (
        <div className="verdict">
          <div className="verdict-head">Sealed</div>
          <div className="verdict-body">
            {describe(game.key, you.sealed)} — locked into the round&apos;s commitment. Nobody can change
            it now, including you.
          </div>
        </div>
      ) : (
        <>
          <div className="panel">
            <Controls gameKey={game.key} move={move} setMove={setMove} crowd={state.aliveCount} />
          </div>
          <div className="seal-bar">
            <button
              className="cta primary seal"
              onClick={() => void seal()}
              disabled={busy || !ready}
            >
              {busy ? "sealing…" : wallet ? "Seal your move" : "Connect a wallet to play"}
            </button>
            <span className="seal-note">
              {ready ? "one signature, no gas" : "make a choice first"} · miss the clock and you are out
            </span>
          </div>
        </>
      )}

    </>
  );
}

function isReady(key: string, move: Move): boolean {
  switch (key) {
    case "red_light":
      return move.light === "red" || move.light === "green";
    case "honeycomb":
      return Boolean(move.shape);
    case "mingle":
      return typeof move.room === "number";
    case "marbles":
      return Boolean(move.parity);
    case "glass_bridge":
      // Every pane, not just some: an array with holes in it passes a length check but
      // fails validation at the House, after the signature the player already gave.
      return (
        move.panels?.length === BRIDGE_STEPS && move.panels.every((p) => p === "L" || p === "R")
      );
    default:
      return false;
  }
}

function describe(key: string, move: Move): string {
  switch (key) {
    case "red_light":
      return move.light === "green" ? "Running on green" : "Frozen at the line";
    case "honeycomb":
      return `Cutting the ${move.shape}`;
    case "mingle":
      return `Into room ${move.room}`;
    case "marbles":
      return `Calling ${move.parity}`;
    case "glass_bridge":
      return `Route ${move.panels?.join("")}`;
    default:
      return "Sealed";
  }
}

function Controls({
  gameKey,
  move,
  setMove,
  crowd,
}: {
  gameKey: string;
  move: Move;
  setMove: (m: Move) => void;
  /** How many are still standing, so the scene draws a field rather than one figure. */
  crowd: number;
}) {
  switch (gameKey) {
    case "red_light":
      return <LightPick move={move} setMove={setMove} crowd={crowd} />;

    case "honeycomb":
      return (
        <div className="choices">
          {(Object.keys(SHAPES) as Shape[]).map((shape) => (
            <button
              key={shape}
              className={`choice ${move.shape === shape ? "on" : ""}`}
              onClick={() => setMove({ ...move, shape })}
              aria-pressed={move.shape === shape}
            >
              <span className="choice-glyph">{SHAPES[shape].glyph}</span>
              <span className="choice-name">{shape}</span>
              <span className="choice-odds">
                {Math.round(SHAPES[shape].survival * 100)}% survive · ranks{" "}
                {["last", "third", "second", "first"][SHAPES[shape].rank - 1]}
              </span>
            </button>
          ))}
        </div>
      );

    case "mingle":
      return <RoomPick move={move} setMove={setMove} alive={crowd} />;

    case "marbles":
      return (
        <div className="choices">
          {(["odd", "even"] as const).map((parity) => (
            <button
              key={parity}
              className={`choice ${move.parity === parity ? "on" : ""}`}
              onClick={() => setMove({ ...move, parity })}
              aria-pressed={move.parity === parity}
            >
              <span className="choice-glyph">{parity === "odd" ? "◍" : "◎"}</span>
              <span className="choice-name">{parity}</span>
              <span className="choice-odds">call your opponent&apos;s hidden marbles</span>
            </button>
          ))}
        </div>
      );

    case "glass_bridge":
      return (
        <BridgeWalk
          steps={BRIDGE_STEPS}
          panels={move.panels ?? []}
          setPanels={(panels) => setMove({ ...move, panels })}
        />
      );

    default:
      return null;
  }
}
