"use client";

import { MINGLE_DOORS, mingleGuide, type Move } from "@backend/games";

/**
 * The arena, drawn.
 *
 * 2.5D rather than 3D: a flat scene with a horizon, where distance is height up the
 * picture plus a scale factor. It costs nothing to load, recolours from the same tokens as
 * the page, and — unlike a 3D scene — is legible at the size a phone actually gives it.
 *
 * The honest constraint behind all of this: our game is commit-reveal. You seal a move, a
 * slot hash nobody could know draws the seed, and everyone resolves at once. So a scene
 * during the window is never a simulation of a round in progress; it is a picture of the
 * bet you are about to place, and every runner but yours stands still in it, because
 * nobody — us included — can read a sealed move.
 */

const OUTLINE = "#16182b";

/** Distance, as the scene sees it: 0 is the start line, 1 is the doll. */
function place(t: number) {
  return { y: 172 - t * 84, scale: 1 - t * 0.5 };
}

/** One runner. `t` is how far down the field they are. */
function Runner({
  t,
  lane,
  suit = "#2ee0b0",
  you = false,
  fallen = false,
}: {
  t: number;
  lane: number;
  suit?: string;
  you?: boolean;
  /** Caught. Tipped over rather than removed, so the cut is something you can count. */
  fallen?: boolean;
}) {
  const { y, scale } = place(t);
  return (
    <g
      transform={`translate(${lane} ${y}) scale(${scale})${fallen ? " rotate(78)" : ""}`}
      opacity={fallen ? 0.75 : 1}
    >
      <ellipse cx="0" cy="2" rx="13" ry="3.5" fill={OUTLINE} opacity="0.25" />
      <rect x="-10" y="-26" width="20" height="26" rx="9" fill={suit} stroke={OUTLINE} strokeWidth="2.5" />
      <circle cx="0" cy="-34" r="10" fill="#ffdfc0" stroke={OUTLINE} strokeWidth="2.5" />
      {you && (
        <>
          {/* Your own marker, above the head, because at this scale a colour swap alone
              is not enough to find yourself in a crowd. */}
          <path d="M0 -50 l6 -9 h-12z" fill="#ffc94d" stroke={OUTLINE} strokeWidth="2" />
          <circle cx="0" cy="-34" r="13" fill="none" stroke="#ffc94d" strokeWidth="2.5" />
        </>
      )}
    </g>
  );
}

/** The doll at the far end, turned away until the moment she is not. */
function SceneDoll({ facing }: { facing: "away" | "towards" }) {
  return (
    <g transform="translate(200 84) scale(0.58)">
      <ellipse cx="0" cy="4" rx="26" ry="5" fill={OUTLINE} opacity="0.3" />
      <rect x="-17" y="-42" width="34" height="46" rx="7" fill="#ffb340" stroke={OUTLINE} strokeWidth="3" />
      <circle cx="0" cy="-58" r="21" fill="#ffe2c4" stroke={OUTLINE} strokeWidth="3" />
      <path d="M-21 -60 a21 21 0 0 1 42 0 v-5 a21 21 0 0 0 -42 0z" fill="#2b2118" stroke={OUTLINE} strokeWidth="3" />
      <circle cx="-22" cy="-48" r="6" fill="#2b2118" stroke={OUTLINE} strokeWidth="2.5" />
      <circle cx="22" cy="-48" r="6" fill="#2b2118" stroke={OUTLINE} strokeWidth="2.5" />
      {facing === "towards" ? (
        <>
          <circle cx="-8" cy="-58" r="3.2" fill={OUTLINE} />
          <circle cx="8" cy="-58" r="3.2" fill={OUTLINE} />
          <circle cx="-13" cy="-49" r="4" fill="#ff8fae" opacity="0.85" />
          <circle cx="13" cy="-49" r="4" fill="#ff8fae" opacity="0.85" />
        </>
      ) : (
        <path d="M-19 -62 a19 19 0 0 1 38 0 v14 a19 19 0 0 1 -38 0z" fill="#2b2118" stroke={OUTLINE} strokeWidth="3" />
      )}
    </g>
  );
}

/**
 * The signal over her shoulder.
 *
 * Dark with a question mark while the window is open, because the light genuinely does
 * not exist yet — it is drawn from a slot hash that has not been produced. Lit once the
 * round resolves.
 */
function Signal({ light }: { light: "red" | "green" | null }) {
  const on = (which: "red" | "green", colour: string) =>
    light === which ? colour : "#2c3350";
  return (
    <g transform="translate(322 28)">
      <rect x="-17" y="-6" width="34" height="60" rx="9" fill="#1b2138" stroke={OUTLINE} strokeWidth="3" />
      <circle cx="0" cy="10" r="10" fill={on("red", "#ff3d8b")} stroke={OUTLINE} strokeWidth="2.5" />
      <circle cx="0" cy="36" r="10" fill={on("green", "#2ee0b0")} stroke={OUTLINE} strokeWidth="2.5" />
      {light === null && (
        <text x="0" y="28" textAnchor="middle" fontFamily="var(--display)" fontSize="20" fill="#6b74a0">
          ?
        </text>
      )}
    </g>
  );
}

/** Lanes spread across the course, assigned by index so nobody jumps about on re-render. */
const lane = (i: number, n: number) => 44 + (i + 0.5) * (312 / Math.max(n, 1));

/**
 * Red Light, Green Light — the picture.
 *
 * The earlier version of this game asked for a distance out of a hundred and drew a pink
 * band where the doll might turn. It modelled the film honestly and it was unplayable:
 * choosing 61 over 58 was superstition, and nobody could say afterwards why they died.
 * One light, two buttons, and a consequence you can read in the picture.
 */
function LightScene({
  picked,
  light = null,
  crowd,
  runs,
}: {
  /** What you have chosen, while you are still choosing. */
  picked?: "red" | "green" | null;
  /** What she called. Null while the window is open — it does not exist yet. */
  light?: "red" | "green" | null;
  crowd: number;
  /** The resolved field, on the results screen. */
  runs?: { light: "red" | "green"; survived: boolean; you: boolean }[];
}) {
  const waiting = Array.from({ length: Math.min(crowd, 14) }, (_, i) => i);

  return (
    <svg
      viewBox="0 0 400 190"
      className="scene"
      role="img"
      aria-label={
        light
          ? `She called ${light}`
          : picked
            ? picked === "green"
              ? "You are set to run"
              : "You are set to freeze"
            : "Choose to run or to freeze"
      }
    >
      <defs>
        <linearGradient id="scene-sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#6cc9f0" />
          <stop offset="100%" stopColor="#cdeeff" />
        </linearGradient>
      </defs>

      <rect width="400" height="190" fill="url(#scene-sky)" />
      <ellipse cx="90" cy="74" rx="110" ry="22" fill="#8fce5c" />
      <ellipse cx="320" cy="72" rx="96" ry="18" fill="#7cbf4e" />
      <rect y="78" width="400" height="112" fill="#f0cf92" />
      <path d="M40 190 L150 80 H250 L360 190z" fill="#e8c384" opacity="0.5" />

      {/* The finish, drawn the whole width so "past the line" means something. */}
      <line x1="30" y1="106" x2="370" y2="106" stroke="#ff3d8b" strokeWidth="2" strokeDasharray="7 7" opacity="0.6" />

      <SceneDoll facing={light === null ? "away" : "towards"} />
      <Signal light={light} />

      {runs
        ? runs.slice(0, 14).map((r, i) => (
            <Runner
              key={i}
              // Runners finished the course; the frozen never left the line.
              t={r.light === "green" && r.survived ? 0.82 : r.light === "green" ? 0.45 : 0.04}
              lane={lane(i, Math.min(runs.length, 14))}
              suit={r.you ? "#ffc94d" : r.survived ? "#2ee0b0" : "#c96b8a"}
              you={r.you}
              fallen={!r.survived}
            />
          ))
        : waiting.map((i) => (
            // Everyone at the line. Nobody has moved, because nobody can until the seal.
            <Runner key={i} t={0.04} lane={lane(i, waiting.length)} />
          ))}

      {!runs && (
        <g className={picked === "green" ? "runner-go" : ""}>
          <Runner t={picked === "green" ? 0.55 : 0.04} lane={200} suit="#ffc94d" you />
        </g>
      )}

      <text x="10" y="184" fontFamily="var(--mono)" fontSize="9" fill="#8a6c3c">
        start
      </text>
    </svg>
  );
}

/** The control: run on green, or freeze on red. Two buttons, one sealed answer. */
export function LightPick({
  move,
  setMove,
  crowd,
}: {
  move: Move;
  setMove: (m: Move) => void;
  crowd: number;
}) {
  const picked = move.light ?? null;

  return (
    <div className="stage-run">
      <LightScene picked={picked} crowd={crowd} />

      <div className="light-pick">
        <button
          className={`light-btn green ${picked === "green" ? "on" : ""}`}
          onClick={() => setMove({ ...move, light: "green" })}
          aria-pressed={picked === "green"}
        >
          <span className="lb-lamp" aria-hidden />
          <span className="lb-name">Run</span>
          <span className="lb-note">first through if she calls green · out if she calls red</span>
        </button>
        <button
          className={`light-btn red ${picked === "red" ? "on" : ""}`}
          onClick={() => setMove({ ...move, light: "red" })}
          aria-pressed={picked === "red"}
        >
          <span className="lb-lamp" aria-hidden />
          <span className="lb-name">Freeze</span>
          <span className="lb-note">
            she never catches you · but you queue behind every runner, and the count cuts from
            the back
          </span>
        </button>
      </div>
    </div>
  );
}

/** The round, played back: the signal lit, the field either through or face down. */
export function LightReveal({
  light,
  runs,
}: {
  light: "red" | "green";
  runs: { light: "red" | "green"; survived: boolean; you: boolean }[];
}) {
  return (
    <div className="stage-run replay">
      <LightScene light={light} crowd={0} runs={runs} />
    </div>
  );
}

// ------------------------------------------------------------------- mingle

/**
 * Six doors.
 *
 * You are betting on where the crowd goes, which is the only thing in the ladder you
 * cannot work out alone. The number of people a room holds is drawn after the doors shut,
 * so a room you thought was safely full can be one body short.
 */
export function RoomPick({
  move,
  setMove,
  alive,
}: {
  move: Move;
  setMove: (m: Move) => void;
  /** The field standing, for the size hint. Advisory: the resolver counts who played. */
  alive: number;
}) {
  const guide = mingleGuide(alive);

  return (
    <div className="rooms">
      <div className="rooms-row">
        {Array.from({ length: MINGLE_DOORS }, (_, i) => i + 1).map((room) => (
          <button
            key={room}
            className={`door ${move.room === room ? "on" : ""}`}
            onClick={() => setMove({ ...move, room })}
            aria-pressed={move.room === room}
            aria-label={`Room ${room}`}
          >
            <svg viewBox="0 0 60 78" aria-hidden="true">
              <rect x="4" y="6" width="52" height="72" rx="6" fill="#2a3152" stroke={OUTLINE} strokeWidth="3" />
              <rect x="11" y="13" width="38" height="65" rx="4" fill="#ff8fae" stroke={OUTLINE} strokeWidth="2.5" />
              <circle cx="42" cy="46" r="3" fill={OUTLINE} />
            </svg>
            <span className="door-n">{room}</span>
          </button>
        ))}
      </div>
      <p className="dial-caption">
        With {alive} still standing, a room will want somewhere around{" "}
        <b>
          {guide.low}–{guide.high}
        </b>{" "}
        people. The exact number is drawn from this round&rsquo;s commit root once the doors are shut.
      </p>
    </div>
  );
}

/** What each room held against what it wanted. */
export function RoomsReveal({
  groupSize,
  rooms,
  yourRoom,
}: {
  groupSize: number;
  rooms: { room: number; size: number; admitted: number }[];
  yourRoom?: number;
}) {
  return (
    <div className="rooms">
      <div className="rooms-row">
        {rooms.map((r) => {
          const state = r.size === groupSize ? "exact" : r.size > groupSize ? "packed" : "short";
          return (
            <div key={r.room} className={`room-out ${state} ${r.room === yourRoom ? "yours" : ""}`}>
              <span className="ro-n">Room {r.room}</span>
              <span className="ro-size">{r.size}</span>
              <span className="ro-note">
                {state === "exact"
                  ? "all through"
                  : state === "packed"
                    ? `${r.admitted} through, ${r.size - r.admitted} shut out`
                    : "never formed"}
              </span>
            </div>
          );
        })}
      </div>
      <p className="dial-caption">
        Every room wanted <b>{groupSize}</b>.
      </p>
    </div>
  );
}

// ------------------------------------------------------------- glass bridge

/**
 * The bridge, walked left to right.
 *
 * It used to be eight stacked rows of two buttons — a form, half a screen tall, that you
 * scrolled through while a clock ran down. Laid out along the crossing instead, the whole
 * route is one glance, the panes you have chosen read as a path, and it fits beside the
 * field rather than under it.
 */
export function BridgeWalk({
  steps,
  panels,
  setPanels,
}: {
  steps: number;
  panels: ("L" | "R")[];
  setPanels: (p: ("L" | "R")[]) => void;
}) {
  const chosen = panels.filter(Boolean).length;
  const set = (i: number, side: "L" | "R") => {
    const next = [...panels];
    next[i] = side;
    setPanels(next);
  };

  return (
    <div className="walk">
      <div className="walk-head">
        <span className="walk-count">
          <b>{chosen}</b> of {steps} panes chosen
        </span>
        <button
          className="run-reset"
          onClick={() =>
            setPanels(
              Array.from({ length: steps }, (_, i) =>
                panels[i] ?? (Math.random() < 0.5 ? "L" : "R"),
              ),
            )
          }
        >
          Fill the rest at random
        </button>
      </div>

      <div className="walk-grid">
        {Array.from({ length: steps }, (_, i) => (
          <div key={i} className={`walk-step ${panels[i] ? "set" : ""}`}>
            {(["L", "R"] as const).map((side) => (
              <button
                key={side}
                className={`walk-pane ${side === "L" ? "far" : "near"} ${panels[i] === side ? "on" : ""}`}
                onClick={() => set(i, side)}
                aria-pressed={panels[i] === side}
                aria-label={`Step ${i + 1}, ${side === "L" ? "left" : "right"} pane`}
              >
                {panels[i] === side ? <Walker /> : <span className="wp-side">{side}</span>}
              </button>
            ))}
            <span className="walk-n">{i + 1}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** The little figure that sits on whichever pane you chose. */
function Walker() {
  return (
    <svg viewBox="0 0 24 24" className="wp-walker" aria-hidden="true">
      <circle cx="12" cy="7" r="4.5" fill="#ffdfc0" stroke={OUTLINE} strokeWidth="2" />
      <rect x="7" y="12" width="10" height="11" rx="4" fill="#2ee0b0" stroke={OUTLINE} strokeWidth="2" />
    </svg>
  );
}

/** The crossing, revealed: which pane held, and where you went into the dark. */
export function BridgeReveal({
  safePanels,
  yours,
}: {
  safePanels: ("L" | "R")[];
  /** Your own route, if you played this round. */
  yours?: ("L" | "R")[];
}) {
  // Where your route first parted from the one that held.
  let reached = 0;
  if (yours) while (reached < safePanels.length && yours[reached] === safePanels[reached]) reached++;

  return (
    <div className="walk reveal">
      <div className="walk-grid">
        {safePanels.map((safe, i) => (
          <div key={i} className={`walk-step ${yours && i === reached ? "broke" : ""}`}>
            {(["L", "R"] as const).map((side) => {
              const held = safe === side;
              const mine = yours?.[i] === side;
              return (
                <div
                  key={side}
                  className={`walk-pane ${held ? "held" : "gave"} ${mine ? "mine" : ""}`}
                  title={`Step ${i + 1} · ${side === "L" ? "left" : "right"} ${held ? "held" : "gave way"}`}
                >
                  {mine ? <Walker /> : <span className="wp-side">{held ? "✓" : ""}</span>}
                </div>
              );
            })}
            <span className="walk-n">{i + 1}</span>
          </div>
        ))}
      </div>
      {yours && (
        <p className="dial-caption">
          {reached === safePanels.length
            ? "You crossed every pane."
            : `You went through at pane ${reached + 1}.`}
        </p>
      )}
    </div>
  );
}
