use anchor_lang::prelude::*;

/// The podium is always three.
pub const WINNERS: usize = 3;
/// Below this a field cannot be cut down to three and stay a game.
pub const MIN_FIELD: u16 = 12;
/// A ladder never runs longer than five rounds — the whole session is five minutes.
pub const MAX_ROUNDS: usize = 5;
/// A rake above this would be indefensible next to any comparable product.
pub const MAX_RAKE_BPS: u16 = 1000;
pub const BPS: u64 = 10_000;
/// Reveal URIs are pointers, not payloads.
pub const MAX_URI: usize = 200;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum Phase {
    /// Lobby open, pot filling.
    Registration,
    /// Move window open, root not yet posted.
    Commit,
    /// Root posted, moves being published.
    Reveal,
    /// Moves public, survivors being recorded.
    Settle,
    /// Last round settled; prizes and refunds claimable.
    Finished,
    /// Terminal escape hatch; every entry refundable.
    Aborted,
}

/// What a session is opened with.
///
/// Copied into the session when it opens, so retuning the terms never reprices a session
/// people have already pledged into.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct Terms {
    /// Where the rake lands.
    pub treasury: Pubkey,
    /// The gate. Escrowed into the vault for the length of a session and returned at the
    /// end — held, not spent, and not part of the pot.
    pub hold_requirement: u64,
    /// Pledged into the pot on entering. Forfeited unless you reach the refund rung.
    pub entry_fee: u64,
    /// House cut of the final pot, in basis points.
    pub rake_bps: u16,
    /// Burned out of the final pot, in basis points.
    ///
    /// Capped together with the rake, because from a player's seat the two are the same
    /// thing — money leaving the pot. What differs is who receives it: the house, or every
    /// holder at once.
    pub burn_bps: u16,
    /// Seats available. The field can be anything from MIN_FIELD up to this.
    pub capacity: u16,
    /// Seconds a settlement must stand before anything is built on it or paid.
    pub dispute_window: i64,
    /// Seconds after which anyone may abort a session that has overrun.
    pub max_duration: i64,
    /// Podium split in finishing order, in basis points. Sums to BPS.
    pub payout_bps: [u16; WINNERS],
}

impl Terms {
    pub const LEN: usize = 32 + 8 + 8 + 2 + 2 + 2 + 8 + 8 + (2 * WINNERS);

    /// What leaves the pot before anyone is paid. The cap applies to the total.
    pub fn total_take_bps(&self) -> u16 {
        self.rake_bps.saturating_add(self.burn_bps)
    }
}

/// One per deployment. Holds the roles, the token, and the terms.
#[account]
pub struct Config {
    /// Sets the terms and appoints the operator. Should be a multisig.
    pub authority: Pubkey,
    /// Runs sessions: opens them, posts roots, records survivors. A hot key.
    ///
    /// Deliberately cannot change the terms. A stolen operator key can run the game
    /// badly; it cannot point the rake somewhere else and wait for players.
    pub operator: Pubkey,
    /// The token players hold and pledge.
    pub mint: Pubkey,
    pub terms: Terms,
    /// The newest session. Zero means none has ever been opened.
    pub current_session: u64,

    /// How much of the burn reserve each crank destroys, in basis points.
    ///
    /// A share of the balance rather than a fixed number of tokens, and that choice is the
    /// whole mechanism: the reserve throttles itself. Twice the sessions means twice the
    /// inflow means twice the daily burn, with nobody retuning anything. A fixed daily
    /// figure is only correct at one exact volume — under it the reserve drains and the
    /// burn stalls, over it the reserve grows without bound.
    ///
    /// At 2000 (20%) the reserve settles at five days of inflow and a burn halves every
    /// three days.
    pub burn_rate_bps: u16,
    /// Seconds between cranks. 86,400 for a daily burn.
    pub burn_interval: i64,
    /// When the reserve was last drawn down. Set at `initialize`, so the first burn is one
    /// interval after launch rather than immediately.
    pub last_burn_at: i64,
    /// Every token this deployment has actually destroyed, across all sessions.
    ///
    /// Distinct from the per-session `burned`, which counts what was *routed* to the
    /// reserve. This counts what has left the supply.
    pub burned_total: u64,
    /// The reserve's own PDA bump, so `finalize` need not rederive it.
    pub burn_bump: u8,

    pub bump: u8,
}

impl Config {
    pub const LEN: usize = 8 + 32 + 32 + 32 + Terms::LEN + 8
        + 2 + 8 + 8 + 8 + 1  // burn schedule, cumulative burn, reserve bump
        + 1;
}

/// One game. An index, not a deployment — sessions run back to back in this program.
#[account]
pub struct Session {
    pub id: u64,
    pub phase: Phase,
    /// Frozen at open.
    pub terms: Terms,

    /// ladder[0] is the field size, ladder[n] the number left after round n, and the last
    /// rung is always WINNERS. Empty until the field locks.
    pub ladder: Vec<u16>,
    /// Index into the ladder. Everyone alive at that rung is paid at least their entry
    /// back.
    pub refund_rung: u16,

    pub current_round: u16,
    pub settled_round: u16,
    /// How many survivors have been recorded for the round being settled.
    ///
    /// Settlement is chunked: a transaction cannot carry fifty pubkeys and their seat
    /// accounts, so the operator records survivors a batch at a time and this counts them
    /// in. The round is settled only when it reaches the rung.
    pub settle_cursor: u16,

    pub seat_count: u16,
    /// Survivors of the last settled round; the field going into the next one.
    pub alive_count: u16,

    pub pot: u64,
    /// House money added on top of what players pledged.
    pub seeded: u64,
    pub rake_taken: u64,
    /// Gates held for the field, returned seat by seat when the session closes. Tracked
    /// apart from the pot because none of it is at stake.
    pub escrowed: u64,
    /// This session's contribution to the burn, moved into the reserve at finalize.
    ///
    /// Not destroyed here — the reserve is drained on its own daily schedule, so the tokens
    /// leave the supply over the following days rather than the instant the game ends.
    /// Recorded per session anyway so each game's share is auditable on its own, rather than
    /// being visible only as a supply that shrinks for unattributable reasons.
    pub burned: u64,
    /// What the podium splits. Fixed at finalize.
    pub payout_pool: u64,
    /// What the refund tier draws on. Fixed at finalize.
    pub refund_pool: u64,

    pub opened_at: i64,
    pub deadline: i64,

    /// The podium in finishing order, recorded as the final round is settled.
    pub winners: [Pubkey; WINNERS],

    pub bump: u8,
    pub vault_bump: u8,
}

impl Session {
    pub const LEN: usize = 8            // discriminator
        + 8                             // id
        + 1                             // phase
        + Terms::LEN
        + 4 + (2 * (MAX_ROUNDS + 1))    // ladder
        + 2                             // refund_rung
        + 2 + 2 + 2                     // rounds + cursor
        + 2 + 2                         // seats + alive
        + 8 * 7                         // pot, seeded, rake, escrowed, burned, payout, refund
        + 8 + 8                         // opened_at, deadline
        + (32 * WINNERS)
        + 1 + 1;

    pub fn final_round(&self) -> u16 {
        (self.ladder.len() as u16).saturating_sub(1)
    }

    pub fn is_terminal(&self) -> bool {
        matches!(self.phase, Phase::Finished | Phase::Aborted)
    }
}

/// One player in one session.
///
/// A per-player account rather than a map inside the session: the player pays their own
/// rent, and the session never has to grow to hold a hundred of anything.
#[account]
pub struct Seat {
    pub session: u64,
    pub player: Pubkey,
    /// 1-based, in the order seats were claimed.
    pub seat_no: u16,
    /// The last round this player came through. A player is alive iff this equals the
    /// session's settled round.
    pub last_survived_round: u16,
    /// What they pledged, so an aborted session can hand it straight back.
    pub entry: u64,
    /// The gate, held by the vault for the length of the session and returned at the end.
    ///
    /// Escrowed rather than merely checked. A balance check is a turnstile: one bag of
    /// tokens can walk from wallet to wallet inside a lobby, claiming a seat with each,
    /// because nothing stops it moving on. Tokens sitting in the vault cannot be forwarded.
    ///
    /// It is NOT part of the pot. Nothing is staked on it, no rake is taken from it, and
    /// it comes back whether the player wins, loses, or the session is abandoned.
    pub escrow: u64,
    /// Where their money goes back to: the exact token account the entry came from.
    ///
    /// Pinned at pledge time so payouts can be pushed rather than claimed. It provably
    /// exists and provably belongs to them — it just paid the entry — so there is no
    /// address for anyone to get wrong or redirect, including the operator.
    pub payout_tokens: Pubkey,
    /// One payment per seat, covering everything owed at once — the escrow, plus a prize
    /// or a returned entry if either is due. A single flag because a seat that got its
    /// prize but not its gate back would be the worst possible partial failure.
    pub paid: bool,
    pub bump: u8,
}

impl Seat {
    pub const LEN: usize = 8 + 8 + 32 + 2 + 2 + 8 + 8 + 32 + 1 + 1;
}

/// One round of one session.
#[account]
pub struct Round {
    pub session: u64,
    pub round: u16,
    /// Every move sealed into one hash, posted before anything is revealed.
    pub commit_root: [u8; 32],
    /// The slot the root landed in. The seed is drawn from a slot after this one, which
    /// is why the operator cannot know it while it still has the moves in hand.
    pub commit_slot: u64,
    /// The round's randomness: where the doll turns, who is drawn against whom, which
    /// panes hold. Zero until `draw_seed`, and nothing may be revealed before it is set.
    pub seed: [u8; 32],
    /// Where the full move set and Merkle tree can be read.
    pub reveal_uri: String,
    /// When the round finished settling. Zero until the last survivor is recorded.
    pub settled_at: i64,
    pub bump: u8,
}

impl Round {
    pub const LEN: usize = 8 + 8 + 2 + 32 + 8 + 32 + (4 + MAX_URI) + 8 + 1;

    pub fn seed_drawn(&self) -> bool {
        self.seed != [0u8; 32]
    }
}

pub const CONFIG_SEED: &[u8] = b"config";
/// The burn reserve: one token account per deployment, authority the config PDA.
///
/// Burning is its only exit. There is no instruction anywhere in this program that
/// transfers out of it — not for the authority, not for the operator — which is what makes
/// an accumulating balance readable as a queue rather than as a house stash.
pub const BURN_SEED: &[u8] = b"burn";
pub const SESSION_SEED: &[u8] = b"session";
pub const VAULT_SEED: &[u8] = b"vault";
pub const SEAT_SEED: &[u8] = b"seat";
pub const ROUND_SEED: &[u8] = b"round";
