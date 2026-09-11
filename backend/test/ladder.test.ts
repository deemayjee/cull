import { describe, expect, it } from "vitest";
import { MAX_ROUNDS, MIN_FIELD, WINNERS, buildLadder, economics, refundRungFor, roundsFor } from "../src/ladder.js";

const ENTRY = 10_000n * 10n ** 18n;
const RAKE = 300; // 3%
const FIELDS = [12, 13, 16, 20, 24, 32, 50, 64, 100, 137, 250, 500, 1000];

describe("round count", () => {
  it("scales with the field and never exceeds the five-minute budget", () => {
    for (const field of FIELDS) {
      const rounds = roundsFor(field);
      expect(rounds).toBeGreaterThanOrEqual(1);
      expect(rounds).toBeLessThanOrEqual(MAX_ROUNDS);
    }
    // A small pool resolves fast; a big one earns the full run.
    expect(roundsFor(12)).toBeLessThan(roundsFor(100));
  });

  it("refuses a field too small to be a game", () => {
    expect(() => roundsFor(MIN_FIELD - 1)).toThrow(/below the minimum/);
  });
});

describe("the ladder", () => {
  it("starts at the field, ends at three, and only ever narrows", () => {
    for (const field of FIELDS) {
      const ladder = buildLadder(field);
      expect(ladder[0]).toBe(field);
      expect(ladder[ladder.length - 1]).toBe(WINNERS);
      for (let i = 1; i < ladder.length; i++) {
        expect(ladder[i]!).toBeLessThan(ladder[i - 1]!);
      }
    }
  });

  it("has one rung per round", () => {
    for (const field of FIELDS) {
      expect(buildLadder(field)).toHaveLength(roundsFor(field) + 1);
    }
  });

  it("keeps the cuts roughly even, with no single massacre", () => {
    // Every cut should take a similar share, so no round feels wildly harsher than its
    // neighbours — which is what a truncated fixed halving would produce.
    for (const field of [50, 100, 250, 500]) {
      const ladder = buildLadder(field);
      const ratios = ladder.slice(1).map((rung, i) => rung / ladder[i]!);
      expect(Math.max(...ratios) - Math.min(...ratios)).toBeLessThan(0.3);
    }
  });

  it("prefers even rungs, so the head-to-head round can pair everyone", () => {
    const ladder = buildLadder(100);
    // Every rung except the podium should be even.
    for (const rung of ladder.slice(1, -1)) expect(rung % 2).toBe(0);
  });

  it("is deterministic", () => {
    expect(buildLadder(137)).toEqual(buildLadder(137));
  });
});

describe("the refund rung", () => {
  it("is never the whole field and never the podium", () => {
    for (const field of FIELDS) {
      const ladder = buildLadder(field);
      const rung = refundRungFor(ladder);
      expect(rung).toBeGreaterThan(0);
      expect(rung).toBeLessThan(ladder.length - 1);
    }
  });

  it("pays roughly a quarter back across the intended field sizes", () => {
    // The operating range: a lobby that fills past this should start a second game
    // rather than one enormous one, which is also more games per hour.
    for (const field of [20, 32, 50, 100, 128]) {
      const e = economics(field, ENTRY, RAKE);
      expect(e.hitRate).toBeGreaterThan(0.18);
      expect(e.hitRate).toBeLessThan(0.55);
    }
  });

  /**
   * Beyond the intended range the tier thins out, and it is worth knowing why: the
   * ladder is geometric, so for a very large field the rungs step straight past a
   * quarter and the nearest one below it is much smaller. Still a real tier, just a
   * stingier one — another reason to cap a lobby and run games in parallel.
   */
  it("still pays a real tier on an oversized field, if a thinner one", () => {
    for (const field of [250, 500, 1000]) {
      const e = economics(field, ENTRY, RAKE);
      expect(e.hitRate).toBeGreaterThan(0.1);
      expect(e.refundSeats).toBeGreaterThan(WINNERS);
    }
    expect(economics(500, ENTRY, RAKE).hitRate).toBeLessThan(economics(100, ENTRY, RAKE).hitRate);
  });
});

describe("economics", () => {
  it("leaves a player expecting to lose only the rake", () => {
    for (const field of FIELDS) {
      const e = economics(field, ENTRY, RAKE);
      expect(e.expectedReturn).toBeCloseTo(0.97, 4);
    }
  });

  it("never distributes more than the pot", () => {
    for (const field of FIELDS) {
      const e = economics(field, ENTRY, RAKE);
      expect(e.rake + e.refundPool + e.payoutPool).toBe(e.pot);
      expect(e.prizes.reduce((a, b) => a + b, 0n)).toBeLessThanOrEqual(e.payoutPool);
    }
  });

  it("still leaves a top prize worth chasing", () => {
    // First place on a hundred-player field should be a serious multiple of the entry.
    const e = economics(100, ENTRY, RAKE);
    expect(Number(e.prizes[0] / ENTRY)).toBeGreaterThan(20);
  });

  it("grows the prize with the field, which is the reason to pile in", () => {
    const small = economics(20, ENTRY, RAKE);
    const large = economics(200, ENTRY, RAKE);
    expect(large.prizes[0]).toBeGreaterThan(small.prizes[0] * 5n);
  });

  it("counts a house seed into the pot without changing the rake share", () => {
    const seed = 200_000n * 10n ** 18n;
    const plain = economics(100, ENTRY, RAKE);
    const seeded = economics(100, ENTRY, RAKE, seed);
    expect(seeded.pot).toBe(plain.pot + seed);
    expect(seeded.prizes[0]).toBeGreaterThan(plain.prizes[0]);
    // A seed makes the game better than fair for players — marketing spend, not a business.
    expect(seeded.expectedReturn).toBeGreaterThan(1);
  });

  it("reports the 3% rake we actually charge", () => {
    const e = economics(100, ENTRY, RAKE);
    expect(e.rake).toBe((ENTRY * 100n * 3n) / 100n);
  });
});

describe("a worked hundred-player game", () => {
  it("matches the numbers the lobby promises", () => {
    const e = economics(100, ENTRY, RAKE);
    const whole = (v: bigint) => Number(v / 10n ** 18n);

    expect(whole(e.pot)).toBe(1_000_000);
    expect(whole(e.rake)).toBe(30_000);
    expect(e.refundSeats).toBeGreaterThan(15);
    // Podium still takes the lion's share.
    expect(whole(e.prizes[0])).toBeGreaterThan(300_000);
    expect(whole(e.prizes[0])).toBeGreaterThan(whole(e.prizes[1]));
    expect(whole(e.prizes[1])).toBeGreaterThan(whole(e.prizes[2]));
  });
});
