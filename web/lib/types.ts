import type { Hex, Pubkey } from "@backend/primitives";
import type { GameKey, Move, Reveal, Shape } from "@backend/games";

export type Phase = "lobby" | "window" | "results" | "finished";

/** Everything the browser needs, for one viewer. */
export interface GameState {
  /** The program every session runs in. */
  programId: Pubkey;
  /** Which session is running. Part of every signature. */
  session: number;
  /** The SPL mint players hold and pledge. */
  mint: Pubkey;
  ladder: number[];
  capacity: number;
  /** How many players are paid at least their entry back. Zero until lock-in. */
  refundSeats: number;

  pot: string;
  seeded: string;
  entryFee: string;
  holdRequirement: string;
  rakeBps: number;
  /** Basis points taken out of the pot for the burn, on top of the rake. */
  burnBps: number;
  /** The mint's decimals. Every amount above is in base units and needs them to render. */
  decimals: number;
  projected: [string, string, string];
  rakeTaken: string | null;
  /** This session's share of the burn, moved into the reserve rather than destroyed here. */
  burned: string | null;
  /** Queued to burn across every session so far, and not yet destroyed. */
  burnReserve: string;
  /** Gates held for the field while the session runs. Returned when it closes. */
  escrowed: string;
  /**
   * Seats from the closing session still owed money.
   *
   * Non-zero means the next lobby is deliberately held shut. Their gate is escrowed, so
   * anyone unpaid literally cannot enter the next session — opening one would lock out the
   * players most likely to want it.
   */
  payingOut: number;
  payoutPool: string | null;

  phase: Phase;
  /** Unix ms when the current phase ends. Null when nothing is running down. */
  deadline: number | null;
  /** How many seconds this phase runs in total, for the progress rail. */
  phaseSeconds: number;
  round: number;
  totalRounds: number;

  /** The game being played, or the one about to be. */
  game: { key: GameKey; name: string; rule: string; seconds: number } | null;

  seatsClaimed: number;
  aliveCount: number;
  /** How many survive this round. */
  survivorsThisRound: number;

  you: Viewer | null;
  seats: SeatView[];
  lastResult: RoundResultView | null;
  history: {
    round: number;
    name: string;
    survived: boolean;
    detail: string;
    /** Whether you were in this round at all. */
    played: boolean;
  }[];
  commitRoot: Hex | null;
  /** The house tripped over something. Shown rather than swallowed. */
  houseError: string | null;
  /**
   * A condition the house is waiting on: a lobby short of a field, a dispute window that
   * has not closed yet.
   *
   * Separate from `houseError` because they read the same to a player and mean opposite
   * things. Both of these resolve themselves; nothing is wrong, and styling them as faults
   * trains people to ignore the line where a real fault appears.
   */
  waiting: string | null;
}

export interface SeatView {
  seat: number;
  /** Who holds it. Null for a seat nobody has claimed yet. */
  address: Pubkey | null;
  alive: boolean;
  you: boolean;
  /** True the moment they were eliminated, for the death animation. */
  justOut: boolean;
}

export interface Viewer {
  address: Pubkey;
  balance: string;
  eligible: boolean;
  seat: number | null;
  alive: boolean;
  /** Their sealed move this round, if any. */
  sealed: Move | null;
  won: string | null;
  /**
   * Whether the money has actually landed.
   *
   * Payouts are pushed the moment a session closes, so in an ordinary session these are
   * true by the time anyone looks. They are false only while the pass is still running,
   * or if it could not reach the account — which is the one case the screen offers a
   * button.
   */
  paid: boolean;
  /** Reached the refund rung but missed the podium. */
  refundDue: boolean;
  entryBack: string | null;
  /** Their gate, held by the vault until the session closes. */
  escrow: string;
}

export interface OutcomeView {
  seat: number;
  address: Pubkey;
  move: Move;
  survived: boolean;
  detail: string;
  rank: number;
  you: boolean;
}

export interface RoundResultView {
  round: number;
  key: GameKey;
  name: string;
  reveal: Reveal;
  outcomes: OutcomeView[];
  survivorCount: number;
  playedCount: number;
}

export type { GameKey, Move, Reveal, Shape };
