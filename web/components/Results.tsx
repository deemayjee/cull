"use client";

import type { GameState } from "@/lib/types";
import { seatNo, shortAddress, tokens } from "@/lib/format";
import { BridgeReveal, LightReveal, RoomsReveal } from "./Scene";

/**
 * The cut.
 *
 * Your own fate first and large, then what the round turned out to be — where the doll
 * turned, which panels held, how each shape fared — then the board, centred on the cut
 * line rather than the top, because rank one is not the tense place to be.
 */
export function Results({ state }: { state: GameState }) {
  const result = state.lastResult;
  if (!result) return null;

  const you = result.outcomes.find((o) => o.you);
  const cut = result.survivorCount;

  return (
    <>
      <div className="game-head">
        <p className="eyebrow">
          Round {result.round} · {result.playedCount} played · {cut} survive
        </p>
        <h1 className="title">{result.name}</h1>
      </div>

      {you && (
        <div className={`verdict ${you.survived ? "" : "dead"}`}>
          <div className="verdict-head">{you.survived ? "You live" : "Eliminated"}</div>
          <div className="verdict-body">
            Bunk {seatNo(you.seat)} — <b>{you.detail}</b>. Ranked {you.rank} of {result.playedCount}.
            {!you.survived && (
              <>
                {" "}
                Your <b>{tokens(state.entryFee, state.decimals)}</b> stays in the pot.
              </>
            )}
          </div>
        </div>
      )}

      {/* The round, played back. She turned, and the ones who were moving went down —
          which is the moment the show is built on and the one thing a sealed-move game can
          still deliver, just a beat later than live. */}
      {result.key === "red_light" && result.reveal.light && (
        <LightReveal
          light={result.reveal.light}
          runs={result.outcomes
            .filter((o) => o.move.light)
            .map((o) => ({ light: o.move.light!, survived: o.survived, you: o.you }))}
        />
      )}

      <Reveal state={state} />

      <div className="board">
        {window(result.outcomes, cut).map((entry, i) =>
          entry === "gap" ? (
            <div key={`gap-${i}`} className="row-gap">
              · · ·
            </div>
          ) : entry === "cut" ? (
            <div key="cut" className="cutline">
              cut line
            </div>
          ) : (
            <div
              key={entry.address}
              className={`row ${entry.survived ? "" : "dead"} ${entry.you ? "you" : ""}`}
              style={{ animationDelay: `${Math.min(i * 45, 500)}ms` }}
            >
              <span className="rk">{String(entry.rank).padStart(2, "0")}</span>
              <span className="rw-seat">{seatNo(entry.seat)}</span>
              <span className="rw-addr">{shortAddress(entry.address)}</span>
              <span className="rw-detail">{entry.detail}</span>
              <span className="st">{entry.survived ? "alive" : "out"}</span>
            </div>
          ),
        )}
      </div>

    </>
  );
}

type Entry = GameState["lastResult"] extends infer R
  ? R extends { outcomes: (infer O)[] }
    ? O | "gap" | "cut"
    : never
  : never;

/** Top of the board, then the rows either side of the cut, then your own if it is elsewhere. */
function window(outcomes: NonNullable<GameState["lastResult"]>["outcomes"], cut: number): Entry[] {
  const head = outcomes.slice(0, Math.min(3, cut));
  const aboveFrom = Math.max(head.length, cut - 3);
  const above = outcomes.slice(aboveFrom, cut);
  const below = outcomes.slice(cut, cut + 3);

  const rows: Entry[] = [...head];
  if (aboveFrom > head.length) rows.push("gap");
  rows.push(...above, "cut", ...below);

  const youIndex = outcomes.findIndex((o) => o.you);
  const shown = new Set(
    [...head, ...above, ...below].map((o) => o.address),
  );
  if (youIndex >= 0 && !shown.has(outcomes[youIndex]!.address)) {
    rows.push("gap", outcomes[youIndex]!);
  }
  return rows;
}

/** What the round turned out to be — fixed by the commit root before anyone moved. */
function Reveal({ state }: { state: GameState }) {
  const result = state.lastResult!;
  const r = result.reveal;

  const yours = result.outcomes.find((o) => o.you)?.move;

  if (result.key === "red_light" && r.light) {
    return (
      <div className="terms">
        <div className="term">
          <div className="term-label">She called</div>
          <div className={`term-value ${r.light === "green" ? "teal" : "pink"}`}>{r.light}</div>
          <div className="term-note">drawn from the commit root, after every move was sealed</div>
        </div>
        <div className="term">
          <div className="term-label">Ran</div>
          <div className="term-value">{r.lightCounts?.ran ?? 0}</div>
          <div className="term-note">
            {r.light === "green" ? "and led the field" : "and were caught"}
          </div>
        </div>
        <div className="term">
          <div className="term-label">Froze</div>
          <div className="term-value">{r.lightCounts?.froze ?? 0}</div>
          <div className="term-note">
            {r.light === "green" ? "and queued behind the runners" : "and lived"}
          </div>
        </div>
      </div>
    );
  }

  if (result.key === "mingle" && r.rooms && r.groupSize !== undefined) {
    return <RoomsReveal groupSize={r.groupSize} rooms={r.rooms} yourRoom={yours?.room} />;
  }

  if (result.key === "glass_bridge" && r.safePanels) {
    return (
      <div className="panel">
        <div className="term-label" style={{ marginBottom: "0.7rem" }}>
          The panes that held
        </div>
        <BridgeReveal safePanels={r.safePanels} yours={yours?.panels} />
      </div>
    );
  }

  if (result.key === "honeycomb" && r.shapeCounts) {
    return (
      <div className="terms">
        {Object.entries(r.shapeCounts).map(([shape, c]) => (
          <div key={shape} className="term">
            <div className="term-label">{shape}</div>
            <div className="term-value teal">
              {c.lived}
              <span style={{ color: "var(--ash)", fontSize: "1rem" }}> / {c.tried}</span>
            </div>
            <div className="term-note">cut it clean</div>
          </div>
        ))}
      </div>
    );
  }

  return null;
}
