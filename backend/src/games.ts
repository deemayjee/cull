import {
  concatBytes,
  fromHexString,
  hashToBigInt,
  keccak256,
  pubkeyBytes,
  u64le,
  type Hex,
  type Pubkey,
} from "./primitives.js";

/**
 * The games.
 *
 * Every round is a single sealed choice that resolves in seconds. The choice goes into
 * the same Merkle commitment the contract already verifies, so nobody — operator
 * included — can see a move before the window shuts or change one afterwards.
 *
 * Randomness always comes from the round's own commit root: it is posted on chain
 * before any move is revealed, so the doll's turning point, the team draw and the
 * bridge's safe panels are all provably fixed before anyone could act on them.
 */

export type GameKey = "red_light" | "honeycomb" | "mingle" | "marbles" | "glass_bridge";

/** A player's sealed choice. Shape depends on the game. */
export interface Move {
  /** red_light: run on green, or freeze on red. */
  light?: "red" | "green";
  /** honeycomb: which shape to cut. */
  shape?: Shape;
  /** mingle: which room to run into, 1–MINGLE_DOORS. */
  room?: number;
  /** marbles: odd or even. */
  parity?: "odd" | "even";
  /** glass_bridge: a left/right guess per step. */
  panels?: ("L" | "R")[];
}

export type Shape = "circle" | "triangle" | "star" | "umbrella";

/** Honeycomb: harder shapes kill more people but rank the survivors higher. */
export const SHAPES: Record<Shape, { survival: number; rank: number; glyph: string }> = {
  circle: { survival: 0.75, rank: 1, glyph: "○" },
  triangle: { survival: 0.55, rank: 2, glyph: "△" },
  star: { survival: 0.35, rank: 3, glyph: "☆" },
  umbrella: { survival: 0.2, rank: 4, glyph: "☂" },
};

export const BRIDGE_STEPS = 8;

/**
 * How many rooms Mingle offers.
 *
 * Fixed rather than scaled to the field, because the player has to see the doors before
 * the field is final — people are still being eliminated in the round before this one, and
 * a door count that moved under them would change the game they thought they were playing.
 * The group size scales instead, and it is drawn after the window shuts anyway.
 */
export const MINGLE_DOORS = 6;

/**
 * Roughly how many a room will hold, for showing people before they choose.
 *
 * Advisory only: the resolver works from who actually submitted, which is never more and
 * is sometimes fewer than the field standing when this is called.
 */
export function mingleGuide(alive: number): { doors: number; low: number; high: number } {
  const base = Math.max(1, Math.round(alive / MINGLE_DOORS));
  return { doors: MINGLE_DOORS, low: Math.max(1, base - 1), high: base + 1 };
}

export interface GameSpec {
  readonly round: number;
  readonly key: GameKey;
  readonly name: string;
  readonly rule: string;
  /** Seconds a player has to commit. */
  readonly seconds: number;
}

/** Every round gets the same clock, so a five-round game runs about five minutes. */
export const ROUND_SECONDS = 60;

type GameDef = Omit<GameSpec, "round">;

const CATALOGUE: readonly GameDef[] = [
  {
    key: "red_light",
    name: "Red Light, Green Light",
    rule: "Run or freeze. She calls one light after the doors shut — a coin flip nobody can see coming. Run on green and you lead the field; run on red and you are out. Freeze and she never catches you, but you go to the back of the queue, and the queue is where the cut falls.",
    seconds: ROUND_SECONDS,
  },
  {
    key: "honeycomb",
    name: "Honeycomb",
    rule: "Pick a shape. The easy ones nearly always survive but rank last. The hard ones kill most who try them, and carry the rest to the top.",
    seconds: ROUND_SECONDS,
  },
  {
    key: "mingle",
    name: "Mingle",
    rule: "Six rooms. Pick one. A number is called after the doors shut — that is how many each room holds. Fill yours exactly and everyone in it walks. Too few and the group never forms. Too many and the door shuts behind the first through.",
    seconds: ROUND_SECONDS,
  },
  {
    key: "marbles",
    name: "Marbles",
    rule: "One opponent, named after you commit. Guess whether their hidden marble count is odd or even. Guess right and they are out.",
    seconds: ROUND_SECONDS,
  },
  {
    key: "glass_bridge",
    name: "Glass Bridge",
    rule: "Eight panels, one pane of tempered glass in each pair. Guess your way across. The three who get furthest live.",
    seconds: ROUND_SECONDS,
  },
];

const BY_KEY = new Map(CATALOGUE.map((g) => [g.key, g]));

/**
 * Which games a game of `rounds` rounds plays, in order.
 *
 * Red Light always opens — it is the most legible and the best hook — and the Glass
 * Bridge always closes, because a three-way finish wants a game where the field can
 * genuinely separate. Mingle needs a field big enough to fill six rooms, so it only
 * appears in the longer sequences.
 */
const SEQUENCES: Readonly<Record<number, readonly GameKey[]>> = {
  1: ["glass_bridge"],
  2: ["red_light", "glass_bridge"],
  3: ["red_light", "honeycomb", "glass_bridge"],
  4: ["red_light", "honeycomb", "marbles", "glass_bridge"],
  5: ["red_light", "honeycomb", "mingle", "marbles", "glass_bridge"],
};

export function sequenceFor(rounds: number): GameSpec[] {
  const keys = SEQUENCES[Math.min(Math.max(rounds, 1), 5)]!;
  return keys.map((key, i) => ({ ...BY_KEY.get(key)!, round: i + 1 }));
}

export function gameFor(round: number, rounds = 5): GameSpec {
  const spec = sequenceFor(rounds)[round - 1];
  if (!spec) throw new Error(`no game for round ${round} of ${rounds}`);
  return spec;
}

// ----------------------------------------------------------------- validation

export function validateMove(key: GameKey, move: Move): void {
  switch (key) {
    case "red_light": {
      if (move.light !== "red" && move.light !== "green") throw new Error("run on green or freeze on red");
      return;
    }
    case "honeycomb": {
      if (!move.shape || !(move.shape in SHAPES)) throw new Error("pick a shape");
      return;
    }
    case "mingle": {
      const room = move.room;
      if (!Number.isInteger(room) || room! < 1 || room! > MINGLE_DOORS) {
        throw new Error(`pick a room from 1 to ${MINGLE_DOORS}`);
      }
      return;
    }
    case "marbles": {
      if (move.parity !== "odd" && move.parity !== "even") throw new Error("call odd or even");
      return;
    }
    case "glass_bridge": {
      const panels = move.panels;
      if (!Array.isArray(panels) || panels.length !== BRIDGE_STEPS) {
        throw new Error(`choose all ${BRIDGE_STEPS} panels`);
      }
      if (panels.some((p) => p !== "L" && p !== "R")) throw new Error("panels must be L or R");
      return;
    }
  }
}

/** Canonical string form, so the Merkle leaf is stable however the client ordered things. */
export function encodeMove(key: GameKey, move: Move): string[] {
  switch (key) {
    case "red_light":
      return ["light", move.light!];
    case "honeycomb":
      return ["shape", move.shape!];
    case "mingle":
      return ["room", String(move.room)];
    case "marbles":
      return ["parity", move.parity!];
    case "glass_bridge":
      return ["panels", move.panels!.join("")];
  }
}

// ----------------------------------------------------------------- randomness

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A bounded draw from the round's seed. Anyone holding the seed can reproduce it. */
function draw(seed: Hex, label: string, n: number): number {
  const h = keccak256(concatBytes(fromHexString(seed), utf8(label)));
  return Number(hashToBigInt(h) % BigInt(n));
}

/** The same, but fixed per player — their shape roll, their hidden marbles, their tie-break. */
function playerDraw(seed: Hex, player: Pubkey, label: string, n: number): number {
  const h = keccak256(concatBytes(fromHexString(seed), pubkeyBytes(player), utf8(label)));
  return Number(hashToBigInt(h) % BigInt(n));
}

export function seededShuffle<T>(items: readonly T[], seed: Hex): T[] {
  const out = [...items];
  let counter = 0n;
  for (let i = out.length - 1; i > 0; i--) {
    const h = hashToBigInt(keccak256(concatBytes(fromHexString(seed), u64le(counter++))));
    const j = Number(h % BigInt(i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

// ----------------------------------------------------------------- resolution

export interface Submission {
  readonly player: Pubkey;
  readonly seat: number;
  readonly move: Move;
}

export interface Outcome {
  readonly player: Pubkey;
  readonly seat: number;
  readonly move: Move;
  readonly survived: boolean;
  /** One line the UI can show: "ran 61 · caught at 58". */
  readonly detail: string;
  /** Higher is better. Only meaningful within a round. */
  readonly score: number;
  /** Rank shown on the board, 1-based. */
  readonly rank: number;
}

export interface RoundOutcome {
  readonly round: number;
  readonly key: GameKey;
  readonly name: string;
  /** What the world turned out to be: the doll's turn point, the safe panels, the teams. */
  readonly reveal: Reveal;
  readonly outcomes: readonly Outcome[];
  readonly survivors: readonly Pubkey[];
}

export interface Reveal {
  /** red_light: the light she called, and how the field split against it. */
  light?: "red" | "green";
  lightCounts?: { ran: number; froze: number };
  /** honeycomb: who survived each shape */
  shapeCounts?: Record<string, { tried: number; lived: number }>;
  /** mingle: how many each room held, and how many actually got through the door. */
  groupSize?: number;
  rooms?: { room: number; size: number; admitted: number }[];
  /** marbles */
  duels?: { caller: Pubkey; target: Pubkey; hidden: number; correct: boolean }[];
  /** glass_bridge */
  safePanels?: ("L" | "R")[];
}

/**
 * Resolve one round.
 *
 * Always returns exactly `survivorCount` survivors: the contract's ladder is fixed and
 * a short field would revert the settlement in front of everyone.
 */
export function resolveRound(
  spec: GameSpec,
  submissions: readonly Submission[],
  seed: Hex,
  survivorCount: number,
): RoundOutcome {
  if (submissions.length < survivorCount) {
    throw new Error(`${submissions.length} players cannot produce ${survivorCount} survivors`);
  }

  const { scored, reveal } = scoreRound(spec, submissions, seed);

  // Best first. Anyone who lived outranks anyone who died, then by score, then by a
  // seeded per-player draw so exact ties are settled unpredictably rather than by
  // submission order (which would reward whoever automated their clicking).
  const ranked = [...scored].sort((a, b) => {
    if (a.survived !== b.survived) return a.survived ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return playerDraw(seed, a.player, "tie", 1e9) - playerDraw(seed, b.player, "tie", 1e9);
  });

  // The games kill roughly the right number; the ladder decides exactly. Where the two
  // disagree the detail has to say so out loud — a line reading "caught" beside a player
  // who is plainly still standing is the fastest way to make the whole board look rigged.
  const outcomes = ranked.map((o, i) => {
    const survived = i < survivorCount;
    const detail =
      survived === o.survived
        ? o.detail
        : survived
          ? `${o.detail} · spared by the count`
          : `${o.detail} · cut on the count`;
    return { ...o, rank: i + 1, survived, detail };
  });

  return {
    round: spec.round,
    key: spec.key,
    name: spec.name,
    reveal,
    outcomes,
    survivors: outcomes.filter((o) => o.survived).map((o) => o.player),
  };
}

type Scored = Omit<Outcome, "rank">;

function scoreRound(
  spec: GameSpec,
  subs: readonly Submission[],
  seed: Hex,
): { scored: Scored[]; reveal: Reveal } {
  switch (spec.key) {
    case "red_light":
      return redLight(subs, seed);
    case "honeycomb":
      return honeycomb(subs, seed);
    case "mingle":
      return mingle(subs, seed);
    case "marbles":
      return marbles(subs, seed);
    case "glass_bridge":
      return glassBridge(subs, seed);
  }
}

/**
 * Run or freeze.
 *
 * The old version asked for a distance out of a hundred, which was the honest way to model
 * the film but not a thing anyone could reason about: the doll turned at an unseen number,
 * so picking 61 over 58 was superstition dressed as strategy. This is the same bet with
 * the arithmetic taken out — one light, called after the doors shut, from the round's own
 * commit root.
 *
 * The asymmetry is what makes it a game rather than a coin toss. Freezing never kills you,
 * but it puts you behind every runner who guessed right, and the ladder cuts from the
 * bottom. So the safe move is only safe while enough other people take it.
 */
function redLight(subs: readonly Submission[], seed: Hex): { scored: Scored[]; reveal: Reveal } {
  const light: "red" | "green" = draw(seed, "doll", 2) === 0 ? "green" : "red";
  let ran = 0;
  let froze = 0;

  const scored = subs.map((s) => {
    const running = s.move.light === "green";
    if (running) ran++;
    else froze++;
    const caught = running && light === "red";
    return {
      player: s.player,
      seat: s.seat,
      move: s.move,
      survived: !caught,
      // Three tiers, so the ladder always has an order to cut on: cleared > frozen > caught.
      score: caught ? 0 : running ? 2 : 1,
      detail: caught
        ? "ran on red · caught"
        : running
          ? "ran on green · clear away"
          : `froze · ${light === "red" ? "she called red" : "and watched the field go"}`,
    };
  });

  return { scored, reveal: { light, lightCounts: { ran, froze } } };
}

/** Easy shapes almost always survive but rank last; hard shapes are a gamble for the top. */
function honeycomb(subs: readonly Submission[], seed: Hex): { scored: Scored[]; reveal: Reveal } {
  const counts: Record<string, { tried: number; lived: number }> = {};
  const scored = subs.map((s) => {
    const shape = s.move.shape!;
    const { survival, rank, glyph } = SHAPES[shape];
    const roll = playerDraw(seed, s.player, "honeycomb", 10_000) / 10_000;
    const cracked = roll >= survival;
    counts[shape] ??= { tried: 0, lived: 0 };
    counts[shape]!.tried += 1;
    if (!cracked) counts[shape]!.lived += 1;
    return {
      player: s.player,
      seat: s.seat,
      move: s.move,
      survived: !cracked,
      score: cracked ? -rank : rank * 1000 + Math.floor((1 - roll) * 999),
      detail: cracked ? `${glyph} cracked` : `${glyph} cut clean`,
    };
  });
  return { scored, reveal: { shapeCounts: counts } };
}

/**
 * Mingle: pick a room, then find out how many it holds.
 *
 * This replaced Tug of War, which had a flaw no amount of presentation could fix — you
 * were dealt three strangers and the mean of their pulls decided whether you lived, so the
 * move you sealed barely moved your odds. Here the crowd still decides your fate, but you
 * choose which part of the crowd to stand in, and everyone is guessing about everyone
 * else at the same time. That is the only genuinely social bet in the ladder.
 *
 * The group size is drawn around the field's own average, so six rooms works whether
 * eighteen people are playing or two hundred.
 */
function mingle(subs: readonly Submission[], seed: Hex): { scored: Scored[]; reveal: Reveal } {
  // Order inside a room decides who makes it through a packed door. Seeded, not
  // submission order — otherwise the fastest clicker wins every crowded room.
  const queued = seededShuffle(subs, seed);
  const rooms = new Map<number, Submission[]>();
  for (const s of queued) {
    const room = s.move.room!;
    if (!rooms.has(room)) rooms.set(room, []);
    rooms.get(room)!.push(s);
  }

  const average = Math.max(1, Math.round(subs.length / MINGLE_DOORS));
  const groupSize = Math.max(1, average - 1 + draw(seed, "mingle", 3));

  const scored: Scored[] = [];
  const view: NonNullable<Reveal["rooms"]> = [];

  for (let room = 1; room <= MINGLE_DOORS; room++) {
    const members = rooms.get(room) ?? [];
    const size = members.length;
    const admitted = size >= groupSize ? groupSize : 0;
    view.push({ room, size, admitted });

    members.forEach((m, position) => {
      const base = { player: m.player, seat: m.seat, move: m.move };
      const tally = `room ${room} · ${size} in, ${groupSize} wanted`;

      if (size < groupSize) {
        // The group never formed. Ordered by how close it came, so if the ladder has to
        // spare somebody it takes the room that was one body short.
        scored.push({ ...base, survived: false, score: -1000 + size, detail: `${tally} · never formed` });
      } else if (position < groupSize) {
        // Through. A room that filled exactly outranks one that overflowed: judging the
        // crowd is the whole skill, and a packed room means you misjudged it and got lucky.
        scored.push({ ...base, survived: true, score: 2000 - (size - groupSize), detail: `${tally} · through the door` });
      } else {
        // Late to a full room. Ranked by how few people were ahead of you.
        scored.push({ ...base, survived: false, score: -(position - groupSize + 1), detail: `${tally} · door shut` });
      }
    });
  }

  return { scored, reveal: { groupSize, rooms: view } };
}

/** Head to head: call the parity of your opponent's hidden marbles. */
function marbles(subs: readonly Submission[], seed: Hex): { scored: Scored[]; reveal: Reveal } {
  const paired = seededShuffle(subs, seed);
  const scored: Scored[] = [];
  const duels: NonNullable<Reveal["duels"]> = [];

  for (let i = 0; i < paired.length; i += 2) {
    const a = paired[i]!;
    const b = paired[i + 1];
    if (!b) {
      // Odd field: the spare player walks through.
      scored.push({
        player: a.player,
        seat: a.seat,
        move: a.move,
        survived: true,
        score: 1,
        detail: "no opponent · walked through",
      });
      continue;
    }

    // Each player's hidden marbles are fixed by the root, so neither could know them.
    const hiddenA = 1 + playerDraw(seed, a.player, "marbles", 20);
    const hiddenB = 1 + playerDraw(seed, b.player, "marbles", 20);
    const aRight = (hiddenB % 2 === 1 ? "odd" : "even") === a.move.parity;
    const bRight = (hiddenA % 2 === 1 ? "odd" : "even") === b.move.parity;

    duels.push({ caller: a.player, target: b.player, hidden: hiddenB, correct: aRight });
    duels.push({ caller: b.player, target: a.player, hidden: hiddenA, correct: bRight });

    // Both right or both wrong: the seeded draw decides, so a pair always resolves.
    const aWins = aRight === bRight ? playerDraw(seed, a.player, "coin", 2) === 0 : aRight;
    for (const [p, right, wins] of [
      [a, aRight, aWins],
      [b, bRight, !aWins],
    ] as const) {
      scored.push({
        player: p.player,
        seat: p.seat,
        move: p.move,
        survived: wins,
        score: (wins ? 2 : 0) + (right ? 1 : 0),
        detail: `called ${p.move.parity} · ${right ? "right" : "wrong"}${wins ? "" : " · out"}`,
      });
    }
  }

  return { scored, reveal: { duels } };
}

/** Eight pairs of panes. One in each pair holds. Get further than everyone else. */
function glassBridge(subs: readonly Submission[], seed: Hex): { scored: Scored[]; reveal: Reveal } {
  const safePanels = Array.from({ length: BRIDGE_STEPS }, (_, i) =>
    draw(seed, `panel-${i}`, 2) === 0 ? "L" : "R",
  ) as ("L" | "R")[];

  const scored = subs.map((s) => {
    const panels = s.move.panels!;
    let reached = 0;
    while (reached < BRIDGE_STEPS && panels[reached] === safePanels[reached]) reached++;
    const crossed = reached === BRIDGE_STEPS;
    return {
      player: s.player,
      seat: s.seat,
      move: s.move,
      survived: crossed || reached >= BRIDGE_STEPS - 1,
      score: reached,
      detail: crossed ? "crossed all eight" : `fell at panel ${reached + 1}`,
    };
  });

  return { scored, reveal: { safePanels } };
}
