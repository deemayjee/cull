import {
  concatBytes,
  fromHexString,
  keccak256,
  pubkeyBytes,
  u16le,
  u32le,
  u64le,
  type Hex,
  type Pubkey,
} from "./primitives.js";

/**
 * Merkle machinery for sealed picks.
 *
 * Every function here mirrors `Season.sol` exactly. If the two ever drift, players
 * lose the ability to prove what they picked and the commit root becomes decoration,
 * so `test/onchain.test.ts` checks this implementation against a real deployed
 * contract rather than against a second copy of these rules.
 *
 * The leaf is a flat little-endian encoding rather than Solidity's ABI packing:
 *
 *   inner = keccak(session_u64 ‖ round_u16 ‖ player_32 ‖ borsh(move) ‖ salt_32)
 *   leaf  = keccak(inner)
 *   node  = keccak(sorted(a, b))
 *
 * Every length prefix is a little-endian u32, which is Borsh's encoding for a vector —
 * so a Rust verifier can rebuild the same bytes with `borsh` and nothing else.
 */

export interface Pick {
  /**
   * Which session this move belongs to.
   *
   * Every session now runs in the same contract, so without this a move signed for
   * session 4 round 2 would verify against session 9 round 2 — the leaf, the signature
   * and the verifying contract would all match. It is the only thing separating them.
   */
  readonly session: number;
  readonly round: number;
  readonly player: Pubkey;
  /** The encoded move for this round's game — see `encodeMove`. */
  readonly move: readonly string[];
  readonly salt: Hex;
}

/**
 * Hash one sealed move.
 *
 * The move is encoded as a canonical string pair (`["light", "green"]`), which the
 * contract already accepts as `string[]` — so the game changed without the verifier
 * needing to know anything about games.
 *
 * Double-hashed: the outer keccak is the standard guard against second-preimage
 * attacks, where a 64-byte internal node could otherwise be passed off as a leaf.
 */
export function pickLeaf(pick: Pick): Hex {
  const encoder = new TextEncoder();
  const move = concatBytes(
    u32le(pick.move.length),
    ...pick.move.flatMap((part) => {
      const bytes = encoder.encode(part);
      return [u32le(bytes.length), bytes];
    }),
  );

  const inner = keccak256(
    concatBytes(
      u64le(pick.session),
      u16le(pick.round),
      pubkeyBytes(pick.player),
      move,
      fromHexString(pick.salt),
    ),
  );
  return keccak256(fromHexString(inner));
}

/**
 * Hash two nodes as an unordered pair.
 *
 * Sorting means a proof does not have to carry left/right flags. Both values are
 * fixed-width lowercase hex, so string comparison matches Solidity's uint256 compare.
 */
export function hashPair(a: Hex, b: Hex): Hex {
  const [lo, hi] = a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a];
  return keccak256(concatBytes(fromHexString(lo), fromHexString(hi)));
}

export interface MerkleTree {
  readonly root: Hex;
  /** layers[0] is the leaves, in submission order; the last layer is the root alone. */
  readonly layers: readonly (readonly Hex[])[];
}

/**
 * Build a tree over leaves in their given order.
 *
 * An odd node at any level is promoted unchanged to the next level rather than
 * being hashed with itself — duplicating it would let a lone leaf's proof also
 * validate a forged sibling.
 */
export function buildTree(leaves: readonly Hex[]): MerkleTree {
  if (leaves.length === 0) throw new Error("cannot build a tree with no picks");

  const layers: Hex[][] = [[...leaves]];
  while (true) {
    const current = layers[layers.length - 1]!;
    if (current.length === 1) break;

    const next: Hex[] = [];
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i]!;
      const right = current[i + 1];
      next.push(right === undefined ? left : hashPair(left, right));
    }
    layers.push(next);
  }

  return { root: layers[layers.length - 1]![0]!, layers };
}

/**
 * Sibling hashes proving the leaf at `index` sits under the root.
 *
 * A promoted node contributes nothing at the level it skipped, which is why the
 * proof can be shorter than the tree is deep.
 */
export function getProof(tree: MerkleTree, index: number): Hex[] {
  const leafCount = tree.layers[0]!.length;
  if (!Number.isInteger(index) || index < 0 || index >= leafCount) {
    throw new Error(`leaf index ${index} is outside a tree of ${leafCount}`);
  }

  const proof: Hex[] = [];
  let idx = index;
  for (let level = 0; level < tree.layers.length - 1; level++) {
    const layer = tree.layers[level]!;
    const sibling = layer[idx ^ 1];
    if (sibling !== undefined) proof.push(sibling);
    idx = Math.floor(idx / 2);
  }
  return proof;
}

/** Check a proof before it is published, and after — the root is on chain either way. */
export function verifyProof(leaf: Hex, proof: readonly Hex[], root: Hex): boolean {
  let computed = leaf;
  for (const sibling of proof) computed = hashPair(computed, sibling);
  return computed.toLowerCase() === root.toLowerCase();
}

export interface SealedRound {
  readonly round: number;
  readonly picks: readonly Pick[];
  readonly leaves: readonly Hex[];
  readonly tree: MerkleTree;
  readonly root: Hex;
}

/**
 * Seal a round's moves into the root that gets posted before anything resolves.
 *
 * Moves are ordered by player key so the tree is reproducible by anyone holding the
 * published move set — arrival order is a backend detail and must not be able to change
 * the root. The comparison is on the base58 key exactly as written: these are
 * case-sensitive, and folding case would merge two different players into one.
 */
export function sealRound(round: number, picks: readonly Pick[]): SealedRound {
  if (picks.length === 0) throw new Error(`round ${round} has no picks to seal`);

  const seen = new Set<string>();
  for (const p of picks) {
    if (p.round !== round) {
      throw new Error(`pick from ${p.player} is for round ${p.round}, not ${round}`);
    }
    const key = p.player;
    if (seen.has(key)) throw new Error(`${p.player} submitted two picks in round ${round}`);
    seen.add(key);
  }

  const ordered = [...picks].sort((a, b) => (a.player < b.player ? -1 : 1));
  const leaves = ordered.map(pickLeaf);
  const tree = buildTree(leaves);

  return { round, picks: ordered, leaves, tree, root: tree.root };
}

/** The proof for one player, checkable against the root the program stored. */
export function proofForPlayer(sealed: SealedRound, player: Pubkey): Hex[] {
  const index = sealed.picks.findIndex((p) => p.player === player);
  if (index === -1) throw new Error(`${player} has no pick in round ${sealed.round}`);
  return getProof(sealed.tree, index);
}
