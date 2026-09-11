"use client";

import { useEffect, useState } from "react";
import { theme } from "@/lib/audio";

/**
 * The front door.
 *
 * Holds the game behind one deliberate click, which is doing two jobs: it gives the
 * loading state somewhere to live that is not a blank screen, and it is the gesture
 * browsers require before any sound can play.
 */
export function Splash({
  ready,
  error,
  hasTheme,
  onEnter,
}: {
  ready: boolean;
  error: string | null;
  /** A licensed track is present; otherwise the theme is synthesised. */
  hasTheme: boolean;
  onEnter: () => void;
}) {
  const [leaving, setLeaving] = useState(false);
  const [sound, setSound] = useState(true);

  // Hold the door a beat after the game is ready — cutting a loading state off the
  // instant it completes reads as a flicker rather than as progress.
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!ready) return;
    const t = setTimeout(() => setHeld(true), 700);
    return () => clearTimeout(t);
  }, [ready]);

  const enter = () => {
    if (sound) void theme().start(hasTheme);
    setLeaving(true);
    setTimeout(onEnter, 620);
  };

  return (
    <div className={`splash ${leaving ? "leaving" : ""}`}>
      <div className="splash-grid" aria-hidden />

      <div className="splash-body">
        <div className="mark" aria-hidden>
          <span className="mark-shape circle">○</span>
          <span className="mark-shape triangle">△</span>
          <span className="mark-shape square">□</span>
        </div>

        <h1 className="splash-title">
          CU<em>LL</em>
        </h1>
        <p className="splash-sub">Pledge in. Play the games. Three walk out.</p>

        <div className="splash-foot">
          {error ? (
            <div className="splash-error">
              <p className="se-head">No live game</p>
              <p className="se-body">{error}</p>
              <code>cd last-three/backend &amp;&amp; npm run session</code>
            </div>
          ) : !held ? (
            <div className="loading">
              <div className="loading-track">
                <div className="loading-fill" />
              </div>
              <span className="loading-word">
                {ready ? "opening the doors" : "finding the game"}
              </span>
            </div>
          ) : (
            <>
              <button className="enter" onClick={enter} autoFocus>
                <span>Enter</span>
              </button>
              <button
                className={`sound-toggle ${sound ? "on" : ""}`}
                onClick={() => setSound((s) => !s)}
                aria-pressed={sound}
              >
                {sound ? "♪ sound on" : "sound off"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
