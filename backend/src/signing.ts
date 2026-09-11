import { ed25519 } from "@noble/curves/ed25519.js";
import { gameFor, validateMove, type Move } from "./games.js";
import { pickLeaf, type Pick } from "./merkle.js";
import { fromHexString, pubkeyBytes, type Hex, type Pubkey } from "./primitives.js";

/**
 * Moves are signed, not transacted.
 *
 * A naive on-chain commit–reveal would be a hundred players × five rounds × two
 * transactions — a thousand wallet approvals a player physically clicks through, and on
 * any chain that is where retention dies. Instead the player signs a message, the backend
 * collects them, and one Merkle root per round goes on chain.
 *
 * The signature is what stops the operator *altering* a move: every move in the published
 * set carries a signature anyone can check against the player's key. The root, posted
 * before anything is revealed, is what stops the operator *changing the set* afterwards.
 *
 * What it does not stop is the operator reading moves before the window shuts. That
 * belongs in the published game rules, not in a comment.
 *
 * On Solana the signature is a plain ed25519 signature over a canonical message rather
 * than EIP-712 typed data. Wallets show the text, so the message is written to be read by
 * the person approving it — a wallet popup is the last chance to notice you are signing
 * for the wrong session.
 */

export interface SignedPick extends Pick {
  readonly signature: Hex;
  /** The decoded move, kept alongside the encoded form the leaf commits to. */
  readonly decoded: Move;
  /** When the backend received it. */
  readonly committedAt: number;
}

/**
 * Exactly what the player's wallet displays and signs.
 *
 * Every field the round turns on is in here in plain sight — the program, the session, the
 * round, the move — because a signature over an opaque hash tells the signer nothing.
 * The leaf is included so the player can check afterwards that the move published under
 * their name is the one they approved.
 */
export function moveMessage(programId: Pubkey, pick: Pick): string {
  return [
    "CULL — seal a move",
    `program: ${programId}`,
    `session: ${pick.session}`,
    `round:   ${pick.round}`,
    `player:  ${pick.player}`,
    `move:    ${pick.move.join(" ")}`,
    `leaf:    ${pickLeaf(pick)}`,
  ].join("\n");
}

export const messageBytes = (message: string): Uint8Array => new TextEncoder().encode(message);

export interface PickContext {
  /** The program every session runs in. */
  readonly programId: Pubkey;
  /** Which session this round belongs to. Part of the signed message, so it is checked. */
  readonly session: number;
  readonly round: number;
  /**
   * How many rounds this session runs.
   *
   * Required, not defaulted. The game a round plays depends on the length of the whole
   * sequence, so validating round 4 of a four-round session against the five-round
   * sequence checks the wrong game and rejects every legitimate move.
   */
  readonly rounds: number;
  /** Players still alive going into this round. */
  readonly field: readonly Pubkey[];
}

export type RejectionReason =
  | "wrong-session"
  | "wrong-round"
  | "not-in-field"
  | "off-slate"
  | "bad-signature"
  | "duplicate";

export class PickRejected extends Error {
  constructor(
    readonly reason: RejectionReason,
    message: string,
  ) {
    super(message);
    this.name = "PickRejected";
  }
}

/**
 * Validate one submitted move against the round it claims to belong to.
 *
 * Every check here has to happen before the window closes — once the root is posted, a bad
 * move cannot be removed without abandoning the whole round.
 */
export async function validatePick(
  ctx: PickContext,
  pick: SignedPick,
  alreadySubmitted: ReadonlySet<string>,
): Promise<void> {
  if (pick.session !== ctx.session) {
    throw new PickRejected(
      "wrong-session",
      `move is for session ${pick.session}, not ${ctx.session}`,
    );
  }
  if (pick.round !== ctx.round) {
    throw new PickRejected("wrong-round", `move is for round ${pick.round}, not ${ctx.round}`);
  }

  const key = pick.player;
  if (!ctx.field.includes(key)) {
    throw new PickRejected("not-in-field", `${pick.player} is not alive in round ${ctx.round}`);
  }
  if (alreadySubmitted.has(key)) {
    throw new PickRejected("duplicate", `${pick.player} already sealed a move this round`);
  }

  // Reject anything the game itself would not accept, before it reaches the root.
  try {
    validateMove(gameFor(ctx.round, ctx.rounds).key, pick.decoded);
  } catch (error) {
    throw new PickRejected("off-slate", error instanceof Error ? error.message : String(error));
  }

  const valid = ed25519.verify(
    fromHexString(pick.signature),
    messageBytes(moveMessage(ctx.programId, pick)),
    pubkeyBytes(pick.player),
  );
  if (!valid) {
    throw new PickRejected("bad-signature", `signature does not verify for ${pick.player}`);
  }
}

/** Fresh salt for a move. Generated client-side; the player keeps it to prove their move. */
export function newSalt(): Hex {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return `0x${out}`;
}
