"use client";

import { sequenceFor, type GameSpec } from "@backend/games";
import type { GameState } from "@/lib/types";
import { tokens } from "@/lib/format";
import { Doll, Field, GameArt } from "./Art";

/**
 * The lobby, as a shelf of cards.
 *
 * Five games run in a fixed order and everyone can see which is coming — that is not a
 * leak, it is the whole appeal. What nobody can know is the seed, and that is drawn from a
 * slot hash after the moves are sealed. So the cards can be as loud as they like.
 */

/** The hero: what is happening right now, over a field you are about to stand on. */
export function Hero({ state }: { state: GameState }) {
  const waiting = state.deadline === null;
  const short = Math.max(0, 12 - state.seatsClaimed);

  return (
    <div className="hero">
      <div className="hero-main">
        <div className="hero-art">
          <Field>
            {/* Placed inside the field's own viewBox so they scale with the scene. */}
            <g transform="translate(168 26) scale(0.42)">
              <Doll facing={waiting ? "away" : "towards"} />
            </g>
          </Field>
        </div>
        <div className="hero-inner">
          <span className="hero-kicker">
            {waiting ? "Doors open" : `Session ${state.session} · doors closing`}
          </span>
          <h1 className="hero-title">
            {waiting ? "Nobody has moved yet" : "The field is set"}
          </h1>
          <p className="hero-sub">
            {waiting
              ? `${short} more and the clock starts. Hold the gate, pledge the entry, and outlast everyone but two.`
              : `${state.seatsClaimed} in. Five games, three survive, and the last three split the pot.`}
          </p>
        </div>
      </div>

      <div className="hero-side">
        <div className="tiles">
          <div className="tile">
            <div className="tile-k">Pot</div>
            <div className="tile-v gold">{tokens(state.pot, state.decimals)}</div>
            <div className="tile-sub">1st takes {tokens(state.projected[0], state.decimals)}</div>
          </div>
          <div className="tile">
            <div className="tile-k">In the lobby</div>
            <div className="tile-v teal">{state.seatsClaimed}</div>
            <div className="tile-sub">of {state.capacity} seats</div>
          </div>
          <div className="tile">
            <div className="tile-k">Entry</div>
            <div className="tile-v">{tokens(state.entryFee, state.decimals)}</div>
            <div className="tile-sub">at stake</div>
          </div>
          <div className="tile">
            <div className="tile-k">Gate, held</div>
            <div className="tile-v pink">{tokens(state.holdRequirement, state.decimals)}</div>
            <div className="tile-sub">returned at the end</div>
          </div>
        </div>

        <div className="card card-pad">
          <h3 className="card-title">The split</h3>
          <div className="podium-row">
            {(["1st", "2nd", "3rd"] as const).map((rank, i) => (
              <div className="pod" key={rank}>
                <div className="pod-rank">{rank}</div>
                <div className="pod-v">{tokens(state.projected[i], state.decimals)}</div>
                <div className="pod-k">{[50, 30, 20][i]}%</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The five games, in the order they will be played. */
export function Deck({ state }: { state: GameState }) {
  const rounds = Math.max(1, state.totalRounds || 5);

  return (
    <section>
      <h2 className="card-title" style={{ marginBottom: "0.7rem" }}>
        Tonight&rsquo;s games
      </h2>
      <div className="deck">
        {sequenceFor(rounds).map((game: GameSpec) => {
          const past = state.history.find((h) => h.round === game.round);
          const now = state.round === game.round && state.phase !== "finished";
          return (
            <article
              key={game.round}
              className={`gcard ${now ? "now" : ""} ${past ? "done" : ""}`}
            >
              <div className="gcard-art">
                <GameArt game={game.key} />
                <span className="gcard-tag">
                  {now ? "Playing now" : past ? "Played" : `Round ${game.round}`}
                </span>
              </div>
              <div className="gcard-body">
                <span className="gcard-name">{game.name}</span>
                <span className="gcard-rule">{game.rule}</span>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
