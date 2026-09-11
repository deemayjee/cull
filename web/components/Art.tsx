/**
 * The drawing.
 *
 * Hand-authored SVG rather than image files: it scales to any card without a second
 * asset, recolours from the same tokens as the rest of the page, and ships inside the
 * bundle so nothing pops in late. Flat shapes, thick dark outlines, no gradients except
 * where a sky needs one — the outline is what makes a flat shape read as cartoon instead
 * of as a diagram.
 *
 * Every piece takes the viewBox it was drawn in and nothing else, so a card decides how
 * big it is and the art fills it.
 */

const OUTLINE = "#16182b";

/** A player: round head, tracksuit, a number on the chest. Drawn front-on for cards. */
export function Player({
  n,
  out = false,
  suit = "#2ee0b0",
}: {
  n?: number;
  out?: boolean;
  suit?: string;
}) {
  return (
    <svg viewBox="0 0 60 88" className={`art-player ${out ? "is-out" : ""}`} aria-hidden="true">
      {/* Ground shadow first, so the figure sits on the floor rather than floating. */}
      <ellipse cx="30" cy="83" rx="18" ry="4" fill={OUTLINE} opacity="0.22" />
      <rect x="14" y="38" width="32" height="38" rx="12" fill={suit} stroke={OUTLINE} strokeWidth="3" />
      <path d="M22 44 v28" stroke={OUTLINE} strokeWidth="2.5" opacity="0.35" />
      <circle cx="30" cy="22" r="16" fill="#ffdfc0" stroke={OUTLINE} strokeWidth="3" />
      <circle cx="24" cy="21" r="2.2" fill={OUTLINE} />
      <circle cx="36" cy="21" r="2.2" fill={OUTLINE} />
      {out ? (
        <path d="M25 30 q5 -4 10 0" stroke={OUTLINE} strokeWidth="2.4" fill="none" strokeLinecap="round" />
      ) : (
        <path d="M25 28 q5 5 10 0" stroke={OUTLINE} strokeWidth="2.4" fill="none" strokeLinecap="round" />
      )}
      {n !== undefined && (
        <text
          x="34"
          y="62"
          textAnchor="middle"
          fontFamily="var(--mono)"
          fontSize="11"
          fontWeight="600"
          fill={OUTLINE}
        >
          {String(n).padStart(3, "0")}
        </text>
      )}
    </svg>
  );
}

/** A guard: pink boiler suit, black mask, one shape on the front. */
export function Guard({ shape = "circle" }: { shape?: "circle" | "triangle" | "square" }) {
  return (
    <svg viewBox="0 0 60 88" className="art-guard" aria-hidden="true">
      <ellipse cx="30" cy="83" rx="18" ry="4" fill={OUTLINE} opacity="0.22" />
      <rect x="13" y="34" width="34" height="42" rx="12" fill="#ff3d8b" stroke={OUTLINE} strokeWidth="3" />
      <path d="M30 16 a16 16 0 0 1 16 16 v4 H14 v-4 A16 16 0 0 1 30 16z" fill="#1c1e30" stroke={OUTLINE} strokeWidth="3" />
      <g fill="#f4f1ff">
        {shape === "circle" && <circle cx="30" cy="28" r="6" />}
        {shape === "triangle" && <path d="M30 21 l7 12 h-14z" />}
        {shape === "square" && <rect x="24" y="22" width="12" height="12" rx="1" />}
      </g>
    </svg>
  );
}

/** The doll, mid-turn. `facing` is the whole game: away is safe, towards is not. */
export function Doll({ facing = "away" }: { facing?: "away" | "towards" }) {
  return (
    <svg viewBox="0 0 120 150" className={`art-doll ${facing}`} aria-hidden="true">
      <ellipse cx="60" cy="143" rx="30" ry="6" fill={OUTLINE} opacity="0.25" />
      <rect x="38" y="66" width="44" height="58" rx="8" fill="#ffb340" stroke={OUTLINE} strokeWidth="4" />
      <rect x="30" y="120" width="20" height="22" rx="6" fill="#3b4a8c" stroke={OUTLINE} strokeWidth="4" />
      <rect x="70" y="120" width="20" height="22" rx="6" fill="#3b4a8c" stroke={OUTLINE} strokeWidth="4" />
      <circle cx="60" cy="38" r="28" fill="#ffe2c4" stroke={OUTLINE} strokeWidth="4" />
      {/* Hair as two blocks and two braids — enough silhouette to be recognised small. */}
      <path d="M32 34 a28 28 0 0 1 56 0 v-6 a28 28 0 0 0 -56 0z" fill="#2b2118" stroke={OUTLINE} strokeWidth="4" />
      <circle cx="30" cy="52" r="8" fill="#2b2118" stroke={OUTLINE} strokeWidth="3" />
      <circle cx="90" cy="52" r="8" fill="#2b2118" stroke={OUTLINE} strokeWidth="3" />
      {facing === "towards" ? (
        <>
          <circle cx="49" cy="38" r="4" fill={OUTLINE} />
          <circle cx="71" cy="38" r="4" fill={OUTLINE} />
          <circle cx="46" cy="50" r="5" fill="#ff8fae" opacity="0.8" />
          <circle cx="74" cy="50" r="5" fill="#ff8fae" opacity="0.8" />
          <path d="M53 50 q7 6 14 0" stroke={OUTLINE} strokeWidth="3" fill="none" strokeLinecap="round" />
        </>
      ) : (
        // Turned away: the back of the head, and nothing to read. That absence is the cue.
        <path d="M34 30 a26 26 0 0 1 52 0 v18 a26 26 0 0 1 -52 0z" fill="#2b2118" stroke={OUTLINE} strokeWidth="4" />
      )}
    </svg>
  );
}

/** A wide cartoon field: sky, hills, sand. The backdrop everything else stands on. */
export function Field({ children }: { children?: React.ReactNode }) {
  return (
    <svg viewBox="0 0 400 200" className="art-field" preserveAspectRatio="xMidYMax slice" aria-hidden="true">
      <defs>
        <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#8fdcf8" />
          <stop offset="100%" stopColor="#cdeeff" />
        </linearGradient>
      </defs>
      <rect width="400" height="200" fill="url(#sky)" />
      <circle cx="60" cy="40" r="22" fill="#fff3c4" opacity="0.9" />
      <ellipse cx="120" cy="112" rx="130" ry="34" fill="#8fce5c" />
      <ellipse cx="320" cy="108" rx="110" ry="28" fill="#7cbf4e" />
      <rect y="120" width="400" height="80" fill="#f0cf92" />
      <path d="M0 120 q100 -10 200 0 t200 0 v80 H0z" fill="#f0cf92" />
      <ellipse cx="200" cy="150" rx="150" ry="18" fill="#e6c084" opacity="0.6" />
      {children}
    </svg>
  );
}

/**
 * Card art, one per game.
 *
 * Each is a single readable idea at thumbnail size — the doll, a tin, a rope, a marble, a
 * pane — because a card in a row is looked at for about a second.
 */
export function GameArt({ game }: { game: string }) {
  const sky = (
    <>
      <rect width="200" height="120" fill="#8fdcf8" />
      <ellipse cx="100" cy="104" rx="140" ry="30" fill="#f0cf92" />
    </>
  );

  switch (game) {
    case "red_light":
      return (
        <svg viewBox="0 0 200 120" className="art-card" aria-hidden="true">
          {sky}
          <rect x="86" y="30" width="28" height="46" rx="6" fill="#ffb340" stroke={OUTLINE} strokeWidth="3" />
          <circle cx="100" cy="24" r="17" fill="#ffe2c4" stroke={OUTLINE} strokeWidth="3" />
          <path d="M83 22 a17 17 0 0 1 34 0 v-4 a17 17 0 0 0 -34 0z" fill="#2b2118" stroke={OUTLINE} strokeWidth="3" />
          <circle cx="94" cy="24" r="2.6" fill={OUTLINE} />
          <circle cx="106" cy="24" r="2.6" fill={OUTLINE} />
          <g>
            <circle cx="34" cy="88" r="9" fill="#ffdfc0" stroke={OUTLINE} strokeWidth="3" />
            <rect x="26" y="96" width="16" height="18" rx="6" fill="#2ee0b0" stroke={OUTLINE} strokeWidth="3" />
            <circle cx="62" cy="92" r="9" fill="#ffdfc0" stroke={OUTLINE} strokeWidth="3" />
            <rect x="54" y="100" width="16" height="16" rx="6" fill="#2ee0b0" stroke={OUTLINE} strokeWidth="3" />
            <circle cx="158" cy="90" r="9" fill="#ffdfc0" stroke={OUTLINE} strokeWidth="3" />
            <rect x="150" y="98" width="16" height="17" rx="6" fill="#2ee0b0" stroke={OUTLINE} strokeWidth="3" />
          </g>
        </svg>
      );

    case "honeycomb":
      return (
        <svg viewBox="0 0 200 120" className="art-card" aria-hidden="true">
          <rect width="200" height="120" fill="#2b2118" />
          <circle cx="100" cy="60" r="44" fill="#e8a33d" stroke={OUTLINE} strokeWidth="4" />
          <circle cx="100" cy="60" r="44" fill="none" stroke="#c9862a" strokeWidth="2" strokeDasharray="4 6" />
          {/* The shape cut into the tin — the whole game is whether it survives. */}
          <path d="M100 36 l18 32 h-36z" fill="none" stroke={OUTLINE} strokeWidth="3.5" strokeLinejoin="round" />
          <path d="M62 92 l14 -10" stroke={OUTLINE} strokeWidth="4" strokeLinecap="round" />
          <circle cx="60" cy="94" r="5" fill="#9aa0c4" stroke={OUTLINE} strokeWidth="3" />
        </svg>
      );

    case "mingle":
      return (
        <svg viewBox="0 0 200 120" className="art-card" aria-hidden="true">
          <rect width="200" height="120" fill="#ffc94d" />
          <ellipse cx="100" cy="112" rx="150" ry="26" fill="#e8a83a" />
          {/* Three doors, one already filling. Which is the whole game. */}
          {[26, 82, 138].map((x, i) => (
            <g key={x}>
              <rect x={x} y="18" width="36" height="62" rx="5" fill="#2a3152" stroke={OUTLINE} strokeWidth="3" />
              <rect x={x + 5} y="23" width="26" height="57" rx="3" fill={i === 1 ? "#2ee0b0" : "#ff8fae"} stroke={OUTLINE} strokeWidth="2.5" />
              <circle cx={x + 26} cy="52" r="2.6" fill={OUTLINE} />
            </g>
          ))}
          <g>
            <circle cx="70" cy="84" r="10" fill="#ffdfc0" stroke={OUTLINE} strokeWidth="3" />
            <rect x="61" y="93" width="18" height="20" rx="7" fill="#2ee0b0" stroke={OUTLINE} strokeWidth="3" />
            <circle cx="106" cy="88" r="10" fill="#ffdfc0" stroke={OUTLINE} strokeWidth="3" />
            <rect x="97" y="97" width="18" height="18" rx="7" fill="#2ee0b0" stroke={OUTLINE} strokeWidth="3" />
            <circle cx="164" cy="90" r="10" fill="#ffdfc0" stroke={OUTLINE} strokeWidth="3" />
            <rect x="155" y="99" width="18" height="18" rx="7" fill="#ff3d8b" stroke={OUTLINE} strokeWidth="3" />
          </g>
        </svg>
      );

    case "marbles":
      return (
        <svg viewBox="0 0 200 120" className="art-card" aria-hidden="true">
          <rect width="200" height="120" fill="#3b4a8c" />
          <ellipse cx="100" cy="104" rx="150" ry="34" fill="#2a3667" />
          <g stroke={OUTLINE} strokeWidth="3">
            <circle cx="74" cy="62" r="20" fill="#7fd4f5" />
            <circle cx="112" cy="74" r="15" fill="#ff8a3d" />
            <circle cx="134" cy="52" r="11" fill="#2ee0b0" />
            <circle cx="58" cy="86" r="9" fill="#ffc94d" />
          </g>
          <circle cx="68" cy="55" r="6" fill="#f4f1ff" opacity="0.75" />
          <circle cx="108" cy="69" r="4" fill="#f4f1ff" opacity="0.7" />
        </svg>
      );

    default:
      return (
        <svg viewBox="0 0 200 120" className="art-card" aria-hidden="true">
          <rect width="200" height="120" fill="#161b33" />
          {/* Two lanes of panes, one of each pair a long way down. */}
          <g stroke={OUTLINE} strokeWidth="3">
            <rect x="30" y="34" width="44" height="26" rx="4" fill="#7fd4f5" opacity="0.85" />
            <rect x="30" y="68" width="44" height="26" rx="4" fill="#7fd4f5" opacity="0.45" />
            <rect x="84" y="34" width="44" height="26" rx="4" fill="#7fd4f5" opacity="0.45" />
            <rect x="84" y="68" width="44" height="26" rx="4" fill="#7fd4f5" opacity="0.85" />
            <rect x="138" y="34" width="44" height="26" rx="4" fill="#7fd4f5" opacity="0.85" />
            <rect x="138" y="68" width="44" height="26" rx="4" fill="#7fd4f5" opacity="0.45" />
          </g>
          <path d="M36 40 l10 -0 M90 74 l10 0 M144 40 l10 0" stroke="#f4f1ff" strokeWidth="3" opacity="0.7" strokeLinecap="round" />
        </svg>
      );
  }
}

/** The mark. Three shapes, which is the whole brand. */
export function Mark({ size = 34 }: { size?: number }) {
  return (
    <svg viewBox="0 0 96 32" width={size * 3} height={size} className="art-mark" aria-label="CULL">
      <circle cx="16" cy="16" r="13" fill="none" stroke="#ff3d8b" strokeWidth="5" />
      <path d="M48 4 l13 24 h-26z" fill="none" stroke="#2ee0b0" strokeWidth="5" strokeLinejoin="round" />
      <rect x="68" y="4" width="24" height="24" rx="2" fill="none" stroke="#ffc94d" strokeWidth="5" />
    </svg>
  );
}
