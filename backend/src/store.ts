import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Hex, Pubkey } from "./primitives.js";
import type { SignedPick } from "./signing.js";
import type { RoundOutcome } from "./games.js";

/**
 * Durable storage for the one thing the chain cannot give back.
 *
 * Almost all of a game's state is recoverable from the contract: the ladder, which round
 * is open, which have settled, who survived each one. The moves are not. A player signs
 * them off-chain, and once `postCommitRoot` puts their Merkle root on chain those
 * signatures are the only copy of the preimages behind it. Lose them and the round can
 * never be revealed, never be settled, and never be checked by anyone — the field is
 * looking at a commitment to a set nobody can produce.
 *
 * So the rule this exists to enforce is narrow and absolute: **a move is on disk before
 * the player is told it was accepted.** Not before the root is posted — before the
 * response goes back. Everything else here is convenience.
 */

export interface StoredPick extends SignedPick {
  readonly seat: number;
}

export interface MoveStore {
  /** Durably record one signed move. Must not return until it survives a crash. */
  putMove(round: number, pick: StoredPick): void;
  /** Every move recorded for a round, in commit order. */
  movesFor(round: number): StoredPick[];

  /** The root posted for a round, so a reveal can be rebuilt after a restart. */
  putRoot(round: number, root: Hex): void;
  rootFor(round: number): Hex | null;

  /** Round results, kept only so a restart can still show a player their own run. */
  putOutcome(outcome: RoundOutcome): void;
  outcomes(): RoundOutcome[];

  close(): void;
}

/**
 * SQLite, one file, synchronous.
 *
 * Synchronous is the point rather than a limitation: `putMove` returns when the write is
 * fsynced, so "durable before the player is told it was accepted" is a property of the
 * call rather than something the caller has to remember to await in the right order.
 */
export class SqliteMoveStore implements MoveStore {
  private readonly db: Database.Database;
  private readonly game: string;
  private readonly session: number;

  /**
   * @param game The program the session belongs to.
   * @param session Which session. Part of the key, not just a field: sessions run back to
   *   back in one program, so keying on the program alone hands a fresh session the last
   *   one's moves — and because a stored move is never overwritten, a stale row silently
   *   blocks the real one from being recorded.
   */
  constructor(path: string, game: string, session: number) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.game = `${game}:${session}`;
    this.session = session;

    // WAL for concurrent readers; FULL because NORMAL skips the fsync on commit, which
    // is exactly the guarantee this store exists to provide.
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");

    // Keyed by game as well as round: a dev machine plays many games against the same
    // file, and a fresh one must never read a previous game's moves.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS moves (
        game         TEXT    NOT NULL,
        round        INTEGER NOT NULL,
        player       TEXT    NOT NULL,
        seat         INTEGER NOT NULL,
        move         TEXT    NOT NULL,
        decoded      TEXT    NOT NULL,
        salt         TEXT    NOT NULL,
        signature    TEXT    NOT NULL,
        committed_at INTEGER NOT NULL,
        PRIMARY KEY (game, round, player)
      );
      CREATE TABLE IF NOT EXISTS rounds (
        game    TEXT    NOT NULL,
        round   INTEGER NOT NULL,
        root    TEXT,
        outcome TEXT,
        PRIMARY KEY (game, round)
      );
    `);
  }

  putMove(round: number, pick: StoredPick): void {
    this.db
      .prepare(
        `INSERT INTO moves (game, round, player, seat, move, decoded, salt, signature, committed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (game, round, player) DO NOTHING`,
      )
      .run(
        this.game,
        round,
        pick.player,
        pick.seat,
        JSON.stringify(pick.move),
        JSON.stringify(pick.decoded),
        pick.salt,
        pick.signature,
        pick.committedAt,
      );
  }

  movesFor(round: number): StoredPick[] {
    const rows = this.db
      .prepare(
        `SELECT player, seat, move, decoded, salt, signature, committed_at
         FROM moves WHERE game = ? AND round = ? ORDER BY committed_at, player`,
      )
      .all(this.game, round) as {
      player: string;
      seat: number;
      move: string;
      decoded: string;
      salt: string;
      signature: string;
      committed_at: number;
    }[];

    return rows.map((r) => ({
      session: this.session,
      round,
      player: r.player as Pubkey,
      seat: r.seat,
      move: JSON.parse(r.move) as string[],
      decoded: JSON.parse(r.decoded) as StoredPick["decoded"],
      salt: r.salt as Hex,
      signature: r.signature as Hex,
      committedAt: r.committed_at,
    }));
  }

  putRoot(round: number, root: Hex): void {
    this.db
      .prepare(
        `INSERT INTO rounds (game, round, root) VALUES (?, ?, ?)
         ON CONFLICT (game, round) DO UPDATE SET root = excluded.root`,
      )
      .run(this.game, round, root);
  }

  rootFor(round: number): Hex | null {
    const row = this.db
      .prepare(`SELECT root FROM rounds WHERE game = ? AND round = ?`)
      .get(this.game, round) as { root: string | null } | undefined;
    return (row?.root as Hex | undefined) ?? null;
  }

  putOutcome(outcome: RoundOutcome): void {
    this.db
      .prepare(
        `INSERT INTO rounds (game, round, outcome) VALUES (?, ?, ?)
         ON CONFLICT (game, round) DO UPDATE SET outcome = excluded.outcome`,
      )
      .run(this.game, outcome.round, JSON.stringify(outcome));
  }

  outcomes(): RoundOutcome[] {
    const rows = this.db
      .prepare(
        `SELECT outcome FROM rounds
         WHERE game = ? AND outcome IS NOT NULL ORDER BY round`,
      )
      .all(this.game) as { outcome: string }[];
    return rows.map((r) => JSON.parse(r.outcome) as RoundOutcome);
  }

  close(): void {
    this.db.close();
  }
}

/** A store that forgets everything, for tests that are not about durability. */
export class MemoryMoveStore implements MoveStore {
  private readonly moves = new Map<number, Map<string, StoredPick>>();
  private readonly roots = new Map<number, Hex>();
  private readonly results = new Map<number, RoundOutcome>();

  putMove(round: number, pick: StoredPick): void {
    const forRound = this.moves.get(round) ?? new Map<string, StoredPick>();
    if (!forRound.has(pick.player)) {
      forRound.set(pick.player, pick);
    }
    this.moves.set(round, forRound);
  }

  movesFor(round: number): StoredPick[] {
    return [...(this.moves.get(round)?.values() ?? [])];
  }

  putRoot(round: number, root: Hex): void {
    this.roots.set(round, root);
  }

  rootFor(round: number): Hex | null {
    return this.roots.get(round) ?? null;
  }

  putOutcome(outcome: RoundOutcome): void {
    this.results.set(outcome.round, outcome);
  }

  outcomes(): RoundOutcome[] {
    return [...this.results.values()].sort((a, b) => a.round - b.round);
  }

  close(): void {}
}
