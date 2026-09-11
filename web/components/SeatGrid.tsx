"use client";

import type { GameState } from "@/lib/types";
import { seatNo, shortAddress } from "@/lib/format";

/**
 * The manifest.
 *
 * The whole field on one screen is the point — you watch it thin out, and your own row
 * stays gold in the middle of it. Each seat carries the number and the wallet holding
 * it, because a field of anonymous numbers is a progress bar, and a field of addresses
 * is a room with people in it. Newly eliminated seats flash once as the results land,
 * then settle to struck through.
 */
export function SeatGrid({ state }: { state: GameState }) {
  const claimed = state.seats.filter((s) => s.address !== null).length;

  return (
    <section className="roster">
      <header className="roster-head">
        <h3 className="roster-title">The field</h3>
        <div className="roster-stats">
          <span>
            <b>{state.aliveCount}</b> standing
          </span>
          <span className="roster-sep" />
          <span>
            <b>{claimed}</b> of {state.capacity} seats
          </span>
        </div>
        <div className="roster-key" aria-hidden>
          <span className="k alive">alive</span>
          <span className="k gone">out</span>
          <span className="k you">you</span>
        </div>
      </header>

      <div className="roster-grid" aria-label={`${state.aliveCount} of ${claimed} still standing`}>
        {state.seats.map((s) => {
          const empty = s.address === null;
          // Alive-or-out first, `you` on top of it. Treating `you` as a third state meant
          // your own seat kept its gold and never showed you had been cut — the one seat
          // on the board where that matters most.
          const cls = empty
            ? "empty"
            : `${s.alive ? "alive" : "gone"}${s.you ? " you" : ""}`;
          return (
            <div
              key={s.seat}
              className={`seat ${cls} ${s.justOut ? "just-out" : ""}`}
              title={
                empty
                  ? `${seatNo(s.seat)} — unclaimed`
                  : `${seatNo(s.seat)} · ${s.address}${s.alive ? "" : " — out"}`
              }
            >
              <span className="seat-no">{String(s.seat).padStart(3, "0")}</span>
              {empty ? (
                <span className="seat-addr empty">—</span>
              ) : (
                <span className="seat-addr">{shortAddress(s.address!)}</span>
              )}
              <span className="seat-dot" aria-hidden />
            </div>
          );
        })}
      </div>
    </section>
  );
}
