import { ed25519 } from "@noble/curves/ed25519.js";
import { keccakText, toHexString, type Pubkey } from "./primitives.js";
import { messageBytes, moveMessage, type SignedPick } from "./signing.js";
import {
  BRIDGE_STEPS,
  MINGLE_DOORS,
  SHAPES,
  encodeMove,
  gameFor,
  type Move,
  type Shape,
} from "./games.js";

/**
 * How a bot plays.
 *
 * Shared by the demo House, which seats its bots directly, and the standalone runner that
 * plays a deployed game over HTTP. They must agree on how a move is encoded and signed —
 * two copies of this would diverge the first time a game's encoding changed, and the
 * symptom would be a bot whose moves are silently rejected by a signature check.
 *
 * Every choice is derived from (seed, session, round, player), so a bot plays the same way
 * twice given the same seed. That is deliberate: a failed round can be replayed and will
 * produce the same field, which is the difference between a reproducible bug and a ghost.
 */
export interface BotContext {
  programId: Pubkey;
  session: number;
  round: number;
  /** How many rounds this session's ladder holds; picks which game is being played. */
  rounds: number;
  /** Mixes into every choice, so two deployments do not play identically. */
  seed: string;
}

/** A number in [0, n), derived rather than random. */
function draw(ctx: BotContext, player: Pubkey, label: string, n: number): number {
  const key = `${ctx.seed}:${ctx.session}:${ctx.round}:${player}:${label}`;
  return Number(BigInt(keccakText(key)) % BigInt(n));
}

export function decideMove(ctx: BotContext, player: Pubkey): Move {
  const d = (label: string, n: number): number => draw(ctx, player, label, n);

  switch (gameFor(ctx.round, ctx.rounds).key) {
    case "red_light":
      // Six in ten run. A field that all froze would leave the ladder cutting on nothing
      // but the tie-break, which looks arbitrary however honestly it is drawn.
      return { light: d("light", 100) < 60 ? "green" : "red" };
    case "honeycomb": {
      const shapes = Object.keys(SHAPES) as Shape[];
      return { shape: shapes[d("shape", shapes.length)]! };
    }
    case "mingle":
      // Not uniform: a real crowd bunches, and a perfectly even spread would make every
      // room fit and hand the whole cut to the tie-break.
      return { room: 1 + (d("room", 10) < 4 ? d("crowd", 2) : d("spread", MINGLE_DOORS)) };
    case "marbles":
      return { parity: d("parity", 2) === 0 ? "odd" : "even" };
    default:
      return {
        panels: Array.from({ length: BRIDGE_STEPS }, (_, i) => (d(`p${i}`, 2) === 0 ? "L" : "R")),
      };
  }
}

/**
 * Pick a move and sign it as that player would.
 *
 * `secretKey` is the full 64-byte ed25519 key a `Keypair` carries; the signing half is the
 * first 32 bytes.
 */
export function botPick(ctx: BotContext, player: Pubkey, secretKey: Uint8Array): SignedPick {
  const decoded = decideMove(ctx, player);
  const move = encodeMove(gameFor(ctx.round, ctx.rounds).key, decoded);
  const salt = keccakText(`${ctx.seed}:${ctx.session}:${ctx.round}:${player}:salt`);
  const unsigned = { session: ctx.session, round: ctx.round, player, move, salt };
  const signature = toHexString(
    ed25519.sign(messageBytes(moveMessage(ctx.programId, unsigned)), secretKey.slice(0, 32)),
  );
  return { ...unsigned, decoded, signature, committedAt: Date.now() };
}
