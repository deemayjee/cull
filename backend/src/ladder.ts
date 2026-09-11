/**
 * Building a cut for whatever field turned up.
 *
 * The field is not fixed any more — the lobby closes on a clock, so a game might be
 * twelve people or five hundred. The ladder has to be generated per game, and the
 * contract validates it rather than computes it.
 *
 * Two rules shape it. The number of rounds scales with the field, so a small pool
 * resolves in two minutes instead of sitting through five near-empty games. And each
 * cut is proportionally the same size, so no round feels like a massacre next to its
 * neighbours.
 */

export const WINNERS = 3;
export const MIN_FIELD = 12;
export const MAX_ROUNDS = 5;

/**
 * How many rounds a field deserves.
 *
 * Roughly a halving per round, capped at five — beyond that the game outruns the five
 * minutes it is meant to fit in.
 */
export function roundsFor(field: number): number {
  if (field < MIN_FIELD) throw new Error(`${field} players is below the minimum of ${MIN_FIELD}`);
  return Math.min(MAX_ROUNDS, Math.max(1, Math.ceil(Math.log2(field / WINNERS))));
}

/**
 * A strictly decreasing ladder from `field` down to three.
 *
 * Geometric rather than repeated halving: for a big field a fixed halving would need
 * more rounds than we have, and truncating it would leave one round doing an enormous
 * cut at the end. Spreading the same ratio across every round keeps each one feeling
 * the same size.
 *
 * Even rungs are preferred wherever possible, because the head-to-head round pairs
 * players off and an odd field leaves someone walking through unopposed.
 */
export function buildLadder(field: number): number[] {
  const rounds = roundsFor(field);
  const ratio = Math.pow(field / WINNERS, 1 / rounds);

  const rungs = [field];
  for (let i = 1; i < rounds; i++) {
    const ideal = field / Math.pow(ratio, i);
    // Round to the NEAREST even number, not down to one: rounding 5.4 to 5 and then
    // stepping down to 4 loses a fifth of the rung and produces a final round that
    // eliminates a single player.
    let next = 2 * Math.round(ideal / 2);
    // Keep it strictly decreasing and leave room for every rung still to come.
    next = Math.min(next, rungs[i - 1]! - 1);
    next = Math.max(next, WINNERS + (rounds - i));
    rungs.push(next);
  }
  rungs.push(WINNERS);

  for (let i = 1; i < rungs.length; i++) {
    if (rungs[i]! >= rungs[i - 1]!) throw new Error(`ladder for ${field} is not strictly decreasing`);
  }
  return rungs;
}

/**
 * Which rung gets paid its entry back.
 *
 * Aimed at about a quarter of the starting field. That is the number that turns a 3%
 * hit rate into something a player can survive at one game every five minutes — it
 * creates fewer losers rather than more winners, and it is cheap: it costs the podium
 * roughly a quarter of the pot and buys eight times as many people who do not walk away.
 */
export function refundRungFor(ladder: readonly number[]): number {
  const field = ladder[0]!;
  const target = field * 0.25;
  const ceiling = field / 3;

  let best = -1;
  let bestGap = Infinity;
  // Never rung 0 (the whole field) and never the last (the podium itself).
  for (let i = 1; i < ladder.length - 1; i++) {
    // Refunding a third of the field would eat the pot the podium is playing for, so a
    // rung that overshoots is skipped rather than merely scored badly.
    if (ladder[i]! > ceiling) continue;
    const gap = Math.abs(ladder[i]! - target);
    if (gap < bestGap) {
      bestGap = gap;
      best = i;
    }
  }
  // A field small enough that every rung overshoots still gets a refund tier — the
  // pot is small too, so a generous tier costs the podium very little.
  return best === -1 ? ladder.length - 2 : best;
}

export interface Economics {
  readonly field: number;
  readonly pot: bigint;
  readonly rake: bigint;
  readonly refundSeats: number;
  readonly refundPool: bigint;
  readonly payoutPool: bigint;
  readonly prizes: [bigint, bigint, bigint];
  /** Fraction of the field that gets at least their entry back. */
  readonly hitRate: number;
  /** What a player expects back per unit staked. Below 1 by roughly the rake. */
  readonly expectedReturn: number;
}

/** The same arithmetic `Season.finalize` does, for showing people before they commit. */
export function economics(
  field: number,
  entryFee: bigint,
  rakeBps: number,
  seed = 0n,
  splitBps: readonly [number, number, number] = [5000, 3000, 2000],
): Economics {
  const ladder = buildLadder(field);
  const rung = refundRungFor(ladder);
  const refundSeats = ladder[rung]! - WINNERS;

  const pot = entryFee * BigInt(field) + seed;
  const rake = (pot * BigInt(rakeBps)) / 10_000n;
  let refundPool = entryFee * BigInt(refundSeats);
  if (refundPool + rake > pot) refundPool = pot - rake;
  const payoutPool = pot - rake - refundPool;

  const prizes = splitBps.map((bps) => (payoutPool * BigInt(bps)) / 10_000n) as unknown as [
    bigint,
    bigint,
    bigint,
  ];

  const staked = entryFee * BigInt(field);
  return {
    field,
    pot,
    rake,
    refundSeats,
    refundPool,
    payoutPool,
    prizes,
    hitRate: (refundSeats + WINNERS) / field,
    expectedReturn: staked === 0n ? 0 : Number(pot - rake) / Number(staked),
  };
}
