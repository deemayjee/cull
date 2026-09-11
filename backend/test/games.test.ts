import { describe, expect, it } from "vitest";
import { Keypair } from "@solana/web3.js";
import { keccakText, type Hex, type Pubkey } from "../src/primitives.js";
import {
  BRIDGE_STEPS,
  MINGLE_DOORS,
  ROUND_SECONDS,
  sequenceFor,
  SHAPES,
  encodeMove,
  gameFor,
  resolveRound,
  seededShuffle,
  validateMove,
  type Move,
  type Submission,
} from "../src/games.js";

const seed = (label: string): Hex => keccakText(label);
const ROOT = seed("root-1");
/** Deterministic pubkeys, so a seeded draw is the same run to run. */
const player = (n: number): Pubkey =>
  Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, i) => (i === 31 ? n : 0))).publicKey.toBase58();

function field(n: number, move: (i: number) => Move): Submission[] {
  return Array.from({ length: n }, (_, i) => ({ player: player(i + 1), seat: i + 1, move: move(i) }));
}

describe("the sequence", () => {
  it("is five games, each different, at full length", () => {
    const five = sequenceFor(5);
    expect(five).toHaveLength(5);
    expect(new Set(five.map((g) => g.key)).size).toBe(5);
  });

  it("shortens for a small field without repeating a game", () => {
    for (const rounds of [1, 2, 3, 4, 5]) {
      const seq = sequenceFor(rounds);
      expect(seq).toHaveLength(rounds);
      expect(new Set(seq.map((g) => g.key)).size).toBe(rounds);
      expect(seq.map((g) => g.round)).toEqual(Array.from({ length: rounds }, (_, i) => i + 1));
    }
  });

  it("always opens on Red Light and closes on the Bridge", () => {
    for (const rounds of [2, 3, 4, 5]) {
      const seq = sequenceFor(rounds);
      expect(seq[0]!.key).toBe("red_light");
      expect(seq[rounds - 1]!.key).toBe("glass_bridge");
    }
  });

  it("gives every round the same clock and a readable rule", () => {
    for (const game of sequenceFor(5)) {
      expect(game.rule.length).toBeGreaterThan(30);
      expect(game.seconds).toBe(ROUND_SECONDS);
    }
  });
});

describe("move validation", () => {
  it("takes only one of the two lights in Red Light", () => {
    expect(() => validateMove("red_light", {})).toThrow(/run on green or freeze on red/);
    expect(() => validateMove("red_light", { light: "amber" as never })).toThrow(/green or freeze/);
    expect(() => validateMove("red_light", { light: "green" })).not.toThrow();
    expect(() => validateMove("red_light", { light: "red" })).not.toThrow();
  });

  it("bounds the room in Mingle", () => {
    expect(() => validateMove("mingle", { room: 0 })).toThrow(/1 to 6/);
    expect(() => validateMove("mingle", { room: MINGLE_DOORS + 1 })).toThrow(/1 to 6/);
    expect(() => validateMove("mingle", { room: 3 })).not.toThrow();
  });

  it("requires a real shape in Honeycomb", () => {
    expect(() => validateMove("honeycomb", {})).toThrow(/pick a shape/);
    expect(() => validateMove("honeycomb", { shape: "star" })).not.toThrow();
  });

  it("requires a full bridge guess", () => {
    expect(() => validateMove("glass_bridge", { panels: ["L", "R"] })).toThrow(/all 8 panels/);
    const panels = Array.from({ length: BRIDGE_STEPS }, () => "L" as const);
    expect(() => validateMove("glass_bridge", { panels })).not.toThrow();
  });

  it("encodes a move to the string pair the leaf commits to", () => {
    expect(encodeMove("red_light", { light: "green" })).toEqual(["light", "green"]);
    expect(encodeMove("mingle", { room: 4 })).toEqual(["room", "4"]);
    expect(encodeMove("honeycomb", { shape: "star" })).toEqual(["shape", "star"]);
    expect(encodeMove("glass_bridge", { panels: ["L", "R", "L", "L", "R", "R", "L", "R"] })).toEqual([
      "panels",
      "LRLLRRLR",
    ]);
  });
});

describe("Red Light, Green Light", () => {
  const spec = gameFor(1, 5);

  /** The seed decides the light, so a test that needs one has to go and look. */
  const rootWhereLightIs = (want: "red" | "green"): Hex => {
    for (let i = 0; i < 100; i++) {
      const root = seed(`light-${want}-${i}`);
      const probe = resolveRound(spec, field(4, () => ({ light: "green" as const })), root, 2);
      if (probe.reveal.light === want) return root;
    }
    throw new Error(`no seed produced a ${want} light in 100 tries`);
  };

  it("calls one light and splits the field on it", () => {
    const subs = field(100, (i) => ({ light: i % 2 ? "green" : ("red" as const) }));
    const out = resolveRound(spec, subs, ROOT, 50);
    expect(["red", "green"]).toContain(out.reveal.light);
    expect(out.reveal.lightCounts).toEqual({ ran: 50, froze: 50 });
  });

  it("eliminates everyone who ran on red", () => {
    const root = rootWhereLightIs("red");
    // Sixty ran, forty froze. The forty who froze are exactly the rung, so the ladder
    // neither spares nor cuts anyone and every fate is the game's own.
    const subs = field(100, (i) => ({ light: i < 60 ? "green" : ("red" as const) }));
    const out = resolveRound(spec, subs, root, 40);
    for (const o of out.outcomes) {
      expect(o.survived).toBe(o.move.light === "red");
    }
  });

  it("puts the runners ahead of the frozen when she calls green", () => {
    const root = rootWhereLightIs("green");
    const subs = field(100, (i) => ({ light: i < 30 ? "green" : ("red" as const) }));
    const out = resolveRound(spec, subs, root, 40);
    // Everyone lived, so the rung cuts from the bottom — and the bottom is everyone who
    // stood still. All thirty runners are through before a single frozen player.
    const ranOnGreen = out.outcomes.filter((o) => o.move.light === "green");
    expect(ranOnGreen.every((o) => o.survived)).toBe(true);
    expect(Math.max(...ranOnGreen.map((o) => o.rank))).toBe(30);
  });

  it("says out loud when the ladder overruled the game", () => {
    const root = rootWhereLightIs("red");
    // Only ten froze, but forty have to advance: thirty of the caught are spared.
    const subs = field(100, (i) => ({ light: i < 90 ? "green" : ("red" as const) }));
    const out = resolveRound(spec, subs, root, 40);
    const spared = out.outcomes.filter((o) => o.survived && o.move.light === "green");
    expect(spared).toHaveLength(30);
    for (const o of spared) expect(o.detail).toContain("spared");
  });

  it("is reproducible from the root and changes with it", () => {
    const subs = field(20, (i) => ({ light: i % 3 ? "green" : ("red" as const) }));
    const a = resolveRound(spec, subs, ROOT, 10);
    const b = resolveRound(spec, subs, ROOT, 10);
    expect(b.survivors).toEqual(a.survivors);
    expect(resolveRound(spec, subs, rootWhereLightIs("red"), 10).reveal.light).toBe("red");
    expect(resolveRound(spec, subs, rootWhereLightIs("green"), 10).reveal.light).toBe("green");
  });
});

describe("Honeycomb", () => {
  const spec = gameFor(2, 5);

  it("kills more of the hard shapes than the easy ones", () => {
    const easy = resolveRound(spec, field(200, () => ({ shape: "circle" })), ROOT, 100);
    const hard = resolveRound(spec, field(200, () => ({ shape: "umbrella" })), ROOT, 100);

    const lived = (r: typeof easy) => r.outcomes.filter((o) => !o.detail.includes("cracked")).length;
    expect(lived(easy)).toBeGreaterThan(lived(hard));
    // Within a wide band of the declared odds.
    expect(lived(easy) / 200).toBeGreaterThan(SHAPES.circle.survival - 0.12);
    expect(lived(hard) / 200).toBeLessThan(SHAPES.umbrella.survival + 0.12);
  });

  it("ranks a surviving hard shape above a surviving easy one", () => {
    const subs = [
      ...field(50, () => ({ shape: "umbrella" as const })),
      ...field(50, () => ({ shape: "circle" as const })).map((s, i) => ({
        ...s,
        player: player(500 + i),
        seat: 500 + i,
      })),
    ];
    const out = resolveRound(spec, subs, ROOT, 40);
    const survivingUmbrellas = out.outcomes.filter((o) => o.survived && o.move.shape === "umbrella");
    const survivingCircles = out.outcomes.filter((o) => o.survived && o.move.shape === "circle");
    if (survivingUmbrellas.length && survivingCircles.length) {
      expect(survivingUmbrellas[0]!.rank).toBeLessThan(survivingCircles[0]!.rank);
    }
  });
});

describe("Mingle", () => {
  const spec = gameFor(3, 5);

  it("reports every room and a group size near the field's average", () => {
    const out = resolveRound(spec, field(24, (i) => ({ room: (i % MINGLE_DOORS) + 1 })), ROOT, 12);
    expect(out.reveal.rooms).toHaveLength(MINGLE_DOORS);
    expect(out.reveal.rooms!.map((r) => r.room)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(out.reveal.rooms!.reduce((n, r) => n + r.size, 0)).toBe(24);
    // 24 players over 6 doors averages 4, and the draw stays within one of it.
    expect(out.reveal.groupSize).toBeGreaterThanOrEqual(3);
    expect(out.reveal.groupSize).toBeLessThanOrEqual(5);
  });

  it("admits exactly the group size from a room that can fill it", () => {
    // Everyone crowds into room 1, so one room is enormous and five are empty.
    const out = resolveRound(spec, field(24, () => ({ room: 1 })), ROOT, 12);
    const first = out.reveal.rooms!.find((r) => r.room === 1)!;
    expect(first.size).toBe(24);
    expect(first.admitted).toBe(out.reveal.groupSize);
    for (const r of out.reveal.rooms!.filter((r) => r.room !== 1)) expect(r.admitted).toBe(0);
  });

  it("fails a room that came up short, and says so", () => {
    // One player alone in room 6; the other 23 pack into room 1. A group of one never
    // forms unless the draw happens to want one, which at this field size it cannot.
    const subs = field(24, (i) => ({ room: i === 23 ? 6 : 1 }));
    const out = resolveRound(spec, subs, ROOT, 12);
    const lonely = out.outcomes.find((o) => o.move.room === 6)!;
    expect(out.reveal.groupSize).toBeGreaterThan(1);
    expect(lonely.detail).toContain("never formed");
  });

  it("ranks a room that filled exactly above one that overflowed", () => {
    // The group size is drawn from the field size, so the probe has to use the same
    // count of players the real round will — 24 either way, only arranged differently.
    const size = resolveRound(spec, field(24, () => ({ room: 1 })), ROOT, 12).reveal.groupSize!;
    // Room 1 holds the group exactly; everyone else crowds room 2, which turns most away.
    const subs = field(24, (i) => ({ room: i < size ? 1 : 2 }));
    const out = resolveRound(spec, subs, ROOT, size);

    expect(out.reveal.rooms!.find((r) => r.room === 1)!.size).toBe(size);
    // The top of the board is the room that judged the crowd right, all of it.
    for (const o of out.outcomes.slice(0, size)) expect(o.move.room).toBe(1);
  });
});

describe("Marbles", () => {
  const spec = gameFor(4, 5);

  it("pairs everyone and eliminates exactly half", () => {
    const out = resolveRound(spec, field(12, (i) => ({ parity: i % 2 ? "odd" : "even" })), ROOT, 6);
    expect(out.survivors).toHaveLength(6);
    const seen = out.reveal.duels!.flatMap((d) => [d.caller, d.target]);
    expect(new Set(seen).size).toBe(12);
  });

  it("hides the marble count behind the root", () => {
    const subs = field(12, () => ({ parity: "odd" as const }));
    const a = resolveRound(spec, subs, ROOT, 6);
    const b = resolveRound(spec, subs, seed("different"), 6);
    expect(b.survivors).not.toEqual(a.survivors);
  });
});

describe("Glass Bridge", () => {
  const spec = gameFor(5, 5);

  it("reveals a safe panel for every step", () => {
    const panels = Array.from({ length: BRIDGE_STEPS }, () => "L" as const);
    const out = resolveRound(spec, field(6, () => ({ panels })), ROOT, 3);
    expect(out.reveal.safePanels).toHaveLength(BRIDGE_STEPS);
  });

  it("ranks by how far each player got", () => {
    const out = resolveRound(spec, field(6, () => ({ panels: Array(BRIDGE_STEPS).fill("L") })), ROOT, 3);
    const safe = out.reveal.safePanels!;
    // Everyone guessed all-left, so all fall at the first R.
    const firstRight = safe.indexOf("R");
    const expected = firstRight === -1 ? BRIDGE_STEPS : firstRight;
    for (const o of out.outcomes) expect(o.score).toBe(expected);
  });

  it("puts a player who copied the safe route on top", () => {
    const blind = Array(BRIDGE_STEPS).fill("L") as ("L" | "R")[];
    const probe = resolveRound(spec, field(2, () => ({ panels: blind })), ROOT, 1);
    const safe = probe.reveal.safePanels!;

    const subs = [
      { player: player(1), seat: 1, move: { panels: safe } },
      ...field(5, () => ({ panels: blind })).map((s, i) => ({ ...s, player: player(50 + i), seat: 50 + i })),
    ];
    const out = resolveRound(spec, subs, ROOT, 3);
    expect(out.outcomes[0]!.player).toBe(player(1));
    expect(out.outcomes[0]!.detail).toContain("crossed all eight");
  });
});

describe("survivor counts", () => {
  it("always matches the rung exactly, in every game", () => {
    const ladder = [100, 50, 24, 12, 6, 3];
    const moves: Move[] = [
      { light: "green" },
      { shape: "triangle" },
      { room: 3 },
      { parity: "odd" },
      { panels: Array(BRIDGE_STEPS).fill("L") },
    ];
    for (const spec of sequenceFor(5)) {
      const alive = ladder[spec.round - 1]!;
      const out = resolveRound(spec, field(alive, () => moves[spec.round - 1]!), ROOT, ladder[spec.round]!);
      expect(out.survivors).toHaveLength(ladder[spec.round]!);
      expect(new Set(out.survivors).size).toBe(ladder[spec.round]!);
    }
  });

  it("refuses a field too small to fill the rung", () => {
    expect(() => resolveRound(gameFor(1, 5), field(10, () => ({ light: "green" })), ROOT, 50)).toThrow(
      /cannot produce 50 survivors/,
    );
  });
});

describe("seededShuffle", () => {
  it("is reproducible and keeps everyone", () => {
    const items = Array.from({ length: 40 }, (_, i) => i);
    expect(seededShuffle(items, ROOT)).toEqual(seededShuffle(items, ROOT));
    expect([...seededShuffle(items, ROOT)].sort((a, b) => a - b)).toEqual(items);
  });
});
