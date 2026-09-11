use anchor_lang::prelude::*;
use anchor_lang::solana_program::{keccak, sysvar};
// The token INTERFACE rather than the classic token program, so the game runs on either.
// Most memecoins minted today are Token-2022, and a program pinned to `TokenkegQ…` refuses
// them outright — on every instruction, so the failure is total rather than partial.
use anchor_spl::token_interface::{
    self, Burn, Mint, TokenAccount, TokenInterface, TransferChecked,
};

pub mod errors;
pub mod state;

use errors::GameError;
use state::*;

declare_id!("6DxmNdFbsHS6WEhCzc5zDZWPdbeXgubPftdEv3KD4mR8");

/// Last Three — an elimination game.
///
/// Players pledge into a pot, the field locks when the lobby clock runs out, and a ladder
/// of elimination rounds cuts it down to three.
///
/// Four things a reader should know before anything else:
///
/// 1. ONE PROGRAM, MANY SESSIONS. Sessions run back to back — one ends, the next lobby
///    opens — so a session is a PDA, not a deployment. A player approves nothing and
///    holds one seat account per session they enter.
///
/// 2. THE FIELD IS NOT FIXED. Whoever is in when the lobby closes plays, so the ladder is
///    set by `lock_field` rather than up front. The program does not build the ladder — it
///    validates one — because choosing the shape of a cut is arithmetic that belongs off
///    chain and checking it is not.
///
/// 3. MORE THAN THREE PEOPLE GET PAID. Everyone who survives to the refund rung gets their
///    entry back. At one session every five minutes a 97% wipeout empties every bankroll in
///    an evening; the refund tier creates fewer losers rather than more winners.
///
/// 4. The program does NOT score the games. It makes the operator's submitted survivor set
///    verifiable and non-retroactive: moves are sealed behind a Merkle root posted before
///    anything is revealed, survivors must already have been alive, the ladder is immutable
///    once locked, and settlement carries a dispute window before anything is paid.
#[program]
pub mod last_three {
    use super::*;

    // ------------------------------------------------------------ setup

    pub fn initialize(
        ctx: Context<Initialize>,
        terms: Terms,
        burn_rate_bps: u16,
        burn_interval: i64,
    ) -> Result<()> {
        validate_terms(&terms)?;
        validate_burn_schedule(burn_rate_bps, burn_interval)?;
        let config = &mut ctx.accounts.config;
        config.authority = ctx.accounts.authority.key();
        config.operator = ctx.accounts.authority.key();
        config.mint = ctx.accounts.mint.key();
        config.terms = terms;
        config.current_session = 0;
        config.burn_rate_bps = burn_rate_bps;
        config.burn_interval = burn_interval;
        // From now, not from zero: the first burn lands one interval after launch, on an
        // empty reserve's schedule rather than the moment the first game ends.
        config.last_burn_at = Clock::get()?.unix_timestamp;
        config.burned_total = 0;
        config.burn_bump = ctx.bumps.burn_reserve;
        config.bump = ctx.bumps.config;
        Ok(())
    }

    /// Retune the burn schedule.
    ///
    /// Separate from `set_terms` because it is a different kind of decision: terms price a
    /// game, this paces a supply. Neither can touch the reserve's balance.
    pub fn set_burn_schedule(
        ctx: Context<AuthorityOnly>,
        burn_rate_bps: u16,
        burn_interval: i64,
    ) -> Result<()> {
        validate_burn_schedule(burn_rate_bps, burn_interval)?;
        let config = &mut ctx.accounts.config;
        config.burn_rate_bps = burn_rate_bps;
        config.burn_interval = burn_interval;
        Ok(())
    }

    /**
    Destroy a share of the burn reserve.

    Permissionless and rate-limited, which together are the point: the schedule is enforced
    by the chain rather than by the house remembering to run something, and if the house
    stops running entirely any holder can keep the burn going.

    The amount is a *share of the balance*, so nothing here needs to know how busy the game
    has been. A quiet day leaves a small reserve and burns little; a busy one leaves a large
    reserve and burns proportionally more. A crank skipped for three days is not a burn
    lost — the reserve simply grew, and the next crank takes its share of the larger pile.
    */
    pub fn crank_burn(ctx: Context<CrankBurn>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(
            now >= ctx.accounts.config.last_burn_at + ctx.accounts.config.burn_interval,
            GameError::BurnTooSoon
        );

        let balance = ctx.accounts.burn_reserve.amount;
        require!(balance > 0, GameError::BurnReserveEmpty);

        let config = &mut ctx.accounts.config;
        let mut amount = (balance as u128 * config.burn_rate_bps as u128 / BPS as u128) as u64;
        // A share of a share never reaches zero. Once the rate rounds away to nothing, take
        // the remainder — otherwise dust sits in the reserve forever and the balance never
        // reads as empty.
        if amount == 0 {
            amount = balance;
        }

        // Stamped with `now`, not advanced by one interval. After a long gap that would
        // otherwise leave a backlog of intervals to be cranked off in a burst, which is
        // exactly the spiky burn this mechanism exists to avoid.
        config.last_burn_at = now;
        config.burned_total = config.burned_total.checked_add(amount).ok_or(GameError::Overflow)?;

        let seeds: &[&[u8]] = &[CONFIG_SEED, &[config.bump]];
        token_interface::burn(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Burn {
                    mint: ctx.accounts.mint.to_account_info(),
                    from: ctx.accounts.burn_reserve.to_account_info(),
                    authority: config.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )?;
        Ok(())
    }

    /// Fix the terms every future session opens with.
    ///
    /// Sessions already open keep the terms they were opened with.
    pub fn set_terms(ctx: Context<AuthorityOnly>, terms: Terms) -> Result<()> {
        validate_terms(&terms)?;
        ctx.accounts.config.terms = terms;
        Ok(())
    }

    pub fn set_operator(ctx: Context<AuthorityOnly>, operator: Pubkey) -> Result<()> {
        ctx.accounts.config.operator = operator;
        Ok(())
    }

    pub fn set_authority(ctx: Context<AuthorityOnly>, authority: Pubkey) -> Result<()> {
        ctx.accounts.config.authority = authority;
        Ok(())
    }

    // ------------------------------------------------------------ the loop

    /// Open the next lobby.
    ///
    /// Refuses while the previous session is still live, because two open lobbies would
    /// split the field and neither would reach MIN_FIELD. `force_abort` guarantees a stuck
    /// session can always be moved on by anyone, so this can never wedge the game for good.
    pub fn open_session(ctx: Context<OpenSession>) -> Result<()> {
        let config = &mut ctx.accounts.config;

        // `previous` has to be optional, because the first session has no predecessor —
        // but an omitted optional account is a constraint that never runs. Without this,
        // naming nothing is a way to name nothing bad, and the operator opens a second
        // lobby beside a live one. Only session one may leave it out.
        require!(
            config.current_session == 0 || ctx.accounts.previous.is_some(),
            GameError::PreviousSessionLive
        );

        let now = Clock::get()?.unix_timestamp;

        let session = &mut ctx.accounts.session;
        session.id = config.current_session + 1;
        session.phase = Phase::Registration;
        session.terms = config.terms;
        session.ladder = Vec::new();
        session.refund_rung = 0;
        session.current_round = 0;
        session.settled_round = 0;
        session.settle_cursor = 0;
        session.seat_count = 0;
        session.alive_count = 0;
        session.pot = 0;
        session.seeded = 0;
        session.rake_taken = 0;
        session.escrowed = 0;
        session.burned = 0;
        session.payout_pool = 0;
        session.refund_pool = 0;
        session.opened_at = now;
        session.deadline = now + config.terms.max_duration;
        session.winners = [Pubkey::default(); WINNERS];
        session.bump = ctx.bumps.session;
        session.vault_bump = ctx.bumps.vault;

        config.current_session = session.id;
        Ok(())
    }

    /// Add house money to a session's pot. Optional — a pot is player-funded by default,
    /// and a seed makes the game better than fair, which is marketing spend.
    pub fn seed_pot(ctx: Context<SeedPot>, amount: u64) -> Result<()> {
        let session = &mut ctx.accounts.session;
        require!(session.phase == Phase::Registration, GameError::WrongPhase);

        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.from.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.payer.to_account_info(),
                },
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;

        session.pot = session.pot.checked_add(amount).ok_or(GameError::Overflow)?;
        session.seeded = session.seeded.checked_add(amount).ok_or(GameError::Overflow)?;
        Ok(())
    }

    /// Take a bunk: prove you hold the token, and pledge your entry into the pot.
    ///
    /// The hold is checked on top of the entry, so someone who spends everything on the
    /// entry is not eligible — the hold is meant to be held, not spent.
    pub fn claim_seat(ctx: Context<ClaimSeat>) -> Result<()> {
        let session = &mut ctx.accounts.session;
        require!(session.phase == Phase::Registration, GameError::WrongPhase);
        require!(session.seat_count < session.terms.capacity, GameError::SessionFull);

        let required = session
            .terms
            .hold_requirement
            .checked_add(session.terms.entry_fee)
            .ok_or(GameError::Overflow)?;
        require!(ctx.accounts.player_tokens.amount >= required, GameError::HoldTooSmall);

        // BOTH move: the entry because it is staked, and the gate because a gate left in
        // the wallet can be forwarded to the next wallet and used to claim another seat.
        // Escrow is the difference between a turnstile and a lock.
        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.player_tokens.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.player.to_account_info(),
                },
            ),
            required,
            ctx.accounts.mint.decimals,
        )?;

        session.seat_count += 1;
        // Only the entry is at stake. The escrow sits beside the pot and is never raked,
        // never burned, and never paid to anyone but the player who put it there.
        session.pot = session
            .pot
            .checked_add(session.terms.entry_fee)
            .ok_or(GameError::Overflow)?;
        session.escrowed = session
            .escrowed
            .checked_add(session.terms.hold_requirement)
            .ok_or(GameError::Overflow)?;

        let seat = &mut ctx.accounts.seat;
        seat.session = session.id;
        seat.player = ctx.accounts.player.key();
        seat.seat_no = session.seat_count;
        seat.last_survived_round = 0;
        seat.entry = session.terms.entry_fee;
        seat.escrow = session.terms.hold_requirement;
        // Remember where the money came from. Everything this seat is ever owed goes back
        // to this exact account, which is what makes pushing a payout safe: it cannot be
        // missing, it cannot belong to someone else, and nobody gets to name it later.
        seat.payout_tokens = ctx.accounts.player_tokens.key();
        seat.paid = false;
        seat.bump = ctx.bumps.seat;
        Ok(())
    }

    /// Lobby time is up: fix the ladder to whoever turned up, and open round one.
    ///
    /// Validates rather than computes. The shape of a cut is the operator's call; a ladder
    /// that does not describe a real elimination is rejected.
    pub fn lock_field(ctx: Context<OperatorSession>, ladder: Vec<u16>, refund_rung: u16) -> Result<()> {
        let session = &mut ctx.accounts.session;
        require!(session.phase == Phase::Registration, GameError::WrongPhase);

        let field = session.seat_count;
        require!(field >= MIN_FIELD, GameError::FieldTooSmall);
        require!(ladder.len() >= 2 && ladder.len() <= MAX_ROUNDS + 1, GameError::BadLadder);
        require!(ladder[0] == field, GameError::BadLadder);
        for i in 1..ladder.len() {
            require!(ladder[i] > 0 && ladder[i] < ladder[i - 1], GameError::BadLadder);
        }
        require!(*ladder.last().unwrap() == WINNERS as u16, GameError::BadLadder);
        // The refund rung has to be a real rung above the podium, or the tier is either
        // empty or the whole field.
        require!(
            refund_rung > 0 && (refund_rung as usize) < ladder.len() - 1,
            GameError::BadRefundRung
        );

        session.ladder = ladder;
        session.refund_rung = refund_rung;
        session.alive_count = field;
        session.current_round = 1;
        session.phase = Phase::Commit;
        Ok(())
    }

    // ------------------------------------------------------------ round loop

    /// Open the move window for the next round.
    pub fn open_commit(ctx: Context<OperatorSession>) -> Result<()> {
        let session = &mut ctx.accounts.session;
        require!(session.phase == Phase::Settle, GameError::WrongPhase);
        require!(session.settled_round == session.current_round, GameError::NotSettled);
        require!(session.settled_round < session.final_round(), GameError::RoundsRemain);

        session.current_round += 1;
        session.settle_cursor = 0;
        session.phase = Phase::Commit;
        Ok(())
    }

    /// Shut the window by pinning the Merkle root of every sealed move.
    ///
    /// The root fixes WHAT was played. It does not decide what happens — see `draw_seed`.
    pub fn post_commit_root(ctx: Context<PostRoot>, root: [u8; 32]) -> Result<()> {
        let session = &mut ctx.accounts.session;
        require!(session.phase == Phase::Commit, GameError::WrongPhase);

        let round = &mut ctx.accounts.round;
        round.session = session.id;
        round.round = session.current_round;
        round.commit_root = root;
        // The slot this landed in, so the seed can be tied to one that had not happened yet.
        round.commit_slot = Clock::get()?.slot;
        round.seed = [0u8; 32];
        round.reveal_uri = String::new();
        round.settled_at = 0;
        round.bump = ctx.bumps.round;

        session.phase = Phase::Reveal;
        Ok(())
    }

    /**
    Fix the round's randomness to something nobody could have chosen.

    This is the instruction that makes the game fair against the HOUSE rather than only
    against the players.

    The commit root alone is not enough. The operator collects the moves, computes the
    root, and decides when to post it — so if the root seeded the draws, an operator that
    also controls players could alter one of their moves, recompute, and keep grinding
    until the doll turned somewhere convenient. The root fixes what was played. It cannot
    fix what happens.

    So the seed mixes in the hash of a slot that did not exist when the root was posted:

        seed = keccak(commit_root ‖ slot ‖ slot_hash)

    The slot is not a choice either. It is the FIRST slot after the commit — not the most
    recent one, which the caller could shop for by waiting and simulating until a
    favourable hash came up. There is exactly one valid answer, and it becomes knowable
    only after the moves are already locked.

    Permissionless on purpose: anyone may draw it, so the operator cannot sit on a round
    whose outcome it has quietly worked out.
    */
    pub fn draw_seed(ctx: Context<DrawSeed>) -> Result<()> {
        let session = &ctx.accounts.session;
        require!(session.phase == Phase::Reveal, GameError::WrongPhase);

        let round = &mut ctx.accounts.round;
        require!(!round.seed_drawn(), GameError::SeedAlreadyDrawn);
        require!(Clock::get()?.slot > round.commit_slot, GameError::SeedTooEarly);

        let (slot, hash) = first_slot_after(&ctx.accounts.slot_hashes, round.commit_slot)?;
        round.seed = keccak::hashv(&[&round.commit_root, &slot.to_le_bytes(), &hash]).to_bytes();
        Ok(())
    }

    /// Publish where the full move set and Merkle tree can be read and verified.
    pub fn post_reveal(ctx: Context<PostReveal>, uri: String) -> Result<()> {
        require!(uri.len() <= MAX_URI, GameError::UriTooLong);
        let session = &mut ctx.accounts.session;
        require!(session.phase == Phase::Reveal, GameError::WrongPhase);
        // Nothing may be published for a round whose randomness is not yet pinned. This is
        // what puts the ordering beyond the operator's discretion: results cannot be
        // announced for a draw that was still free to move.
        require!(ctx.accounts.round.seed_drawn(), GameError::SeedNotDrawn);

        ctx.accounts.round.reveal_uri = uri;
        session.phase = Phase::Settle;
        Ok(())
    }

    /**
    Record survivors, a batch at a time.

    A transaction cannot carry fifty pubkeys and the seat account for each, so settlement
    is chunked. Each call advances a cursor; the round is settled only when the cursor
    reaches the rung, and nothing is paid until then.

    Survivors arrive as `remaining_accounts` — the seat PDA of each, in finishing order for
    the final round, because index 0 takes the top share.
    */
    pub fn settle_round<'info>(
        ctx: Context<'_, '_, 'info, 'info, SettleRound<'info>>,
    ) -> Result<()> {
        let session = &mut ctx.accounts.session;
        require!(session.phase == Phase::Settle, GameError::WrongPhase);
        require!(session.settled_round != session.current_round, GameError::AlreadySettled);

        let round_no = session.current_round;
        let target = session.ladder[round_no as usize];
        let final_round = round_no == session.final_round();

        for account in ctx.remaining_accounts.iter() {
            require!(session.settle_cursor < target, GameError::TooManySurvivors);

            let mut seat: Account<Seat> = Account::try_from(account)?;
            require_keys_eq!(*account.owner, crate::ID, GameError::WrongSession);
            require!(seat.session == session.id, GameError::WrongSession);

            // One check covers three attacks: seating a stranger, resurrecting an
            // eliminated player, and listing the same survivor twice — the first pass moves
            // them to `round`, so a repeat no longer reads `round - 1`.
            require!(seat.last_survived_round == round_no - 1, GameError::NotAlive);
            seat.last_survived_round = round_no;

            let at = session.settle_cursor as usize;
            if final_round && at < WINNERS {
                session.winners[at] = seat.player;
            }
            session.settle_cursor += 1;

            seat.exit(&crate::ID)?;
        }

        if session.settle_cursor == target {
            session.settled_round = round_no;
            session.alive_count = target;
            ctx.accounts.round.settled_at = Clock::get()?.unix_timestamp;
        }
        Ok(())
    }

    // ------------------------------------------------------------ payout

    /// Confirm the last settlement, take the rake, and open claims.
    ///
    /// The pot splits three ways: the house rake, one entry back for everyone who reached
    /// the refund rung but missed the podium, and the rest to the three.
    pub fn finalize(ctx: Context<Finalize>) -> Result<()> {
        let session = &mut ctx.accounts.session;
        require!(session.phase == Phase::Settle, GameError::WrongPhase);

        let final_round = session.final_round();
        require!(session.settled_round == final_round, GameError::RoundsRemain);

        let settled_at = ctx.accounts.round.settled_at;
        let now = Clock::get()?.unix_timestamp;
        require!(
            settled_at != 0 && now >= settled_at + session.terms.dispute_window,
            GameError::DisputeWindowOpen
        );

        let share = |bps: u16| (session.pot as u128 * bps as u128 / BPS as u128) as u64;
        let rake = share(session.terms.rake_bps);
        let burn = share(session.terms.burn_bps);
        let take = rake.checked_add(burn).ok_or(GameError::Overflow)?;

        let refund_seats = session.ladder[session.refund_rung as usize] - WINNERS as u16;
        let mut refunds = (refund_seats as u64)
            .checked_mul(session.terms.entry_fee)
            .ok_or(GameError::Overflow)?;
        // Refunds can only outrun the pot if the house set a rung it never funded; cap
        // rather than fail, so a misconfigured session still pays out and closes.
        if refunds + take > session.pot {
            refunds = session.pot - take;
        }

        session.rake_taken = rake;
        session.burned = burn;
        session.refund_pool = refunds;
        session.payout_pool = session.pot - take - refunds;
        session.phase = Phase::Finished;

        if rake > 0 {
            transfer_from_vault(
                &ctx.accounts.token_program,
                &ctx.accounts.vault,
                &ctx.accounts.treasury_tokens,
                &ctx.accounts.mint,
                session,
                rake,
            )?;
        }

        // Queued, not destroyed. The session's share moves into the burn reserve and leaves
        // the supply over the following days, on the reserve's own schedule — so the burn
        // reads as one steady daily figure instead of a spike buried inside whichever games
        // happened to end that hour.
        //
        // The vault still empties exactly: this is a transfer out like the rake, counted in
        // the same `take`, and nothing about what a player is owed changes.
        if burn > 0 {
            transfer_from_vault(
                &ctx.accounts.token_program,
                &ctx.accounts.vault,
                &ctx.accounts.burn_reserve,
                &ctx.accounts.mint,
                session,
                burn,
            )?;
        }
        Ok(())
    }

    /**
    Pay a seat everything it is owed, in one payment.

    Pushed, not claimed: winning is the end of the game, not the start of an errand. The
    house sends these the moment a session closes and a player never signs anything to be
    paid. What a seat is owed is always its escrow, plus a prize if it made the podium, or
    its entry back if it reached the refund rung.

    ONE instruction and ONE flag for all of it, on purpose. Splitting the escrow from the
    prize would allow a seat to be paid its winnings and still be waiting on its gate — the
    worst partial failure available, and the one that would stop a player entering the next
    lobby.

    Three properties make pushing money safe here, and all three are load-bearing:

    1. The destination was pinned when they pledged, so a caller cannot choose it. The
       operator cannot redirect a payment by naming a different account.
    2. It is PERMISSIONLESS. Anyone may call it for anyone — including a player for
       themselves if the house ever stops. Nobody's money waits on the operator.
    3. It is ONE SEAT AT A TIME, so an unreachable account fails its own payment and
       nobody else's.
    */
    pub fn pay_seat(ctx: Context<Payout>) -> Result<()> {
        let session = &ctx.accounts.session;
        require!(session.is_terminal(), GameError::WrongPhase);

        let seat = &mut ctx.accounts.seat;
        require!(!seat.paid, GameError::AlreadyClaimed);

        // The gate always comes back. It was never staked on anything.
        let mut amount = seat.escrow;

        if session.phase == Phase::Aborted {
            // The game did not happen, so the entry is not forfeit either.
            amount = amount.checked_add(seat.entry).ok_or(GameError::Overflow)?;
        } else if let Some(rank) = session.winners.iter().position(|w| *w == seat.player) {
            let prize = (session.payout_pool as u128 * session.terms.payout_bps[rank] as u128
                / BPS as u128) as u64;
            amount = amount.checked_add(prize).ok_or(GameError::Overflow)?;
        } else if seat.last_survived_round >= session.refund_rung
            && seat.last_survived_round != session.final_round()
        {
            // Reached the refund rung and missed the podium: the entry comes back. The
            // podium is excluded because their prize already dwarfs it.
            amount = amount.checked_add(seat.entry).ok_or(GameError::Overflow)?;
        }

        seat.paid = true;
        transfer_from_vault(
            &ctx.accounts.token_program,
            &ctx.accounts.vault,
            &ctx.accounts.player_tokens,
            &ctx.accounts.mint,
            session,
            amount,
        )
    }

    // ------------------------------------------------------------ escape hatches

    pub fn abort(ctx: Context<OperatorSession>) -> Result<()> {
        let session = &mut ctx.accounts.session;
        require!(!session.is_terminal(), GameError::Terminal);
        session.phase = Phase::Aborted;
        Ok(())
    }

    /// Permissionless abort once a session has overrun its ceiling.
    ///
    /// Without this, an operator who walks away keeps every entry forever — and because
    /// `open_session` refuses while a session is live, it would also block the game from
    /// ever running again.
    pub fn force_abort(ctx: Context<ForceAbort>) -> Result<()> {
        let session = &mut ctx.accounts.session;
        require!(!session.is_terminal(), GameError::Terminal);
        let now = Clock::get()?.unix_timestamp;
        require!(now > session.deadline, GameError::DeadlineNotReached);
        session.phase = Phase::Aborted;
        Ok(())
    }

}

// ---------------------------------------------------------------- helpers

fn validate_terms(terms: &Terms) -> Result<()> {
    // The ceiling is on the TOTAL leaving the pot, not on the rake alone. A burn is not a
    // second, uncapped tax just because the house does not receive it — the player is out
    // the money either way.
    require!(terms.total_take_bps() <= MAX_RAKE_BPS, GameError::RakeTooHigh);
    require!(terms.capacity >= MIN_FIELD, GameError::FieldTooSmall);
    let sum: u64 = terms.payout_bps.iter().map(|b| *b as u64).sum();
    require!(sum == BPS, GameError::BadPayout);
    Ok(())
}

/// A rate of zero would freeze the reserve with tokens in it, which is the one state this
/// design must never be able to reach — an accumulating balance nobody can burn is
/// indistinguishable from a stash. A rate above 100% is nonsense, and a non-positive
/// interval would make the crank unlimited.
fn validate_burn_schedule(rate_bps: u16, interval: i64) -> Result<()> {
    require!(rate_bps > 0 && rate_bps as u64 <= BPS, GameError::BadBurnSchedule);
    require!(interval > 0, GameError::BadBurnSchedule);
    Ok(())
}

/// One entry in the SlotHashes sysvar: a slot number and the hash of that slot's block.
const SLOT_ENTRY: usize = 8 + 32;

/**
The first slot after `after` that actually produced a block, and its hash.

Read from the raw account because SlotHashes is around 20KB — far too large to deserialise
inside a program. The layout is a u64 count followed by `(slot, hash)` entries ordered
**newest first**, so the entry we want is the boundary: the last one still newer than
`after`. Binary search rather than a walk, because 512 entries of forty bytes each is not
free.

Skipped slots are why this is "the first slot that produced a block" rather than
`after + 1`. Solana skips slots routinely, and demanding an exact number would leave rounds
that could never be seeded. The answer is still unique and still unchooseable.

Failing here is not a way to steal anything; it means the round cannot be resolved, and
`force_abort` gives every pledge back.
*/
fn first_slot_after(account: &AccountInfo, after: u64) -> Result<(u64, [u8; 32])> {
    let data = account.try_borrow_data()?;
    require!(data.len() >= 8, GameError::SeedUnavailable);
    let count = u64::from_le_bytes(data[0..8].try_into().unwrap()) as usize;
    require!(count > 0 && data.len() >= 8 + count * SLOT_ENTRY, GameError::SeedUnavailable);

    let slot_at = |index: usize| -> u64 {
        let at = 8 + index * SLOT_ENTRY;
        u64::from_le_bytes(data[at..at + 8].try_into().unwrap())
    };

    // Descending, so "slot > after" is true for a prefix and false after it. Find where it
    // stops; the last true entry is the oldest slot still newer than the commit.
    let (mut lo, mut hi) = (0usize, count);
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        if slot_at(mid) > after {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }

    // lo == 0: no slot after the commit has been recorded yet — too early.
    require!(lo > 0, GameError::SeedTooEarly);
    // lo == count: every retained slot is newer than the commit, so the one we wanted has
    // already scrolled out of the sysvar's ~512-slot window. Roughly three minutes; a round
    // is one, so this means the operator stopped running.
    require!(lo < count, GameError::SeedUnavailable);

    let at = 8 + (lo - 1) * SLOT_ENTRY;
    let slot = u64::from_le_bytes(data[at..at + 8].try_into().unwrap());
    let hash: [u8; 32] = data[at + 8..at + SLOT_ENTRY].try_into().unwrap();
    Ok((slot, hash))
}

/// Move tokens out of a session's vault.
///
/// The vault is owned by the session PDA, so the session signs for it — nobody holds a key
/// that can move the pot, including the operator.
fn transfer_from_vault<'info>(
    token_program: &Interface<'info, TokenInterface>,
    vault: &InterfaceAccount<'info, TokenAccount>,
    to: &InterfaceAccount<'info, TokenAccount>,
    mint: &InterfaceAccount<'info, Mint>,
    session: &Account<'info, Session>,
    amount: u64,
) -> Result<()> {
    let id = session.id.to_le_bytes();
    let seeds: &[&[u8]] = &[SESSION_SEED, id.as_ref(), &[session.bump]];
    // `transfer_checked` rather than `transfer`: it is what Token-2022 expects, and it
    // makes the mint and its decimals part of what the token program verifies rather than
    // something this program has to be trusted to have got right.
    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            TransferChecked {
                from: vault.to_account_info(),
                mint: mint.to_account_info(),
                to: to.to_account_info(),
                authority: session.to_account_info(),
            },
            &[seeds],
        ),
        amount,
        mint.decimals,
    )
}

// ---------------------------------------------------------------- accounts

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(
        init,
        payer = authority,
        space = Config::LEN,
        seeds = [CONFIG_SEED],
        bump
    )]
    pub config: Account<'info, Config>,
    pub mint: InterfaceAccount<'info, Mint>,
    /// Created once, here, and never closed. Its authority is the config PDA and no
    /// instruction in this program transfers out of it, so the only way a token leaves is
    /// `crank_burn` destroying it.
    #[account(
        init,
        payer = authority,
        seeds = [BURN_SEED],
        bump,
        token::mint = mint,
        token::authority = config,
        token::token_program = token_program
    )]
    pub burn_reserve: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

/// Cranking the daily burn.
///
/// No authority, no operator — the rate limit is the only gate, and it lives on chain. If
/// the house disappears, the burn does not.
#[derive(Accounts)]
pub struct CrankBurn<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [BURN_SEED], bump = config.burn_bump)]
    pub burn_reserve: InterfaceAccount<'info, TokenAccount>,
    /// Writable because burning destroys supply, and supply is a field on the mint itself.
    #[account(mut, address = config.mint @ GameError::WrongTokenAccount)]
    pub mint: InterfaceAccount<'info, Mint>,
    /// Anyone. They pay the fee and receive nothing.
    pub caller: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct AuthorityOnly<'info> {
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = authority @ GameError::NotAuthority
    )]
    pub config: Account<'info, Config>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct OpenSession<'info> {
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = operator @ GameError::NotOperator
    )]
    pub config: Account<'info, Config>,

    /// The session about to open. Its address pins the id, so a stale operator cannot
    /// open the same session twice or skip one.
    #[account(
        init,
        payer = operator,
        space = Session::LEN,
        seeds = [SESSION_SEED, (config.current_session + 1).to_le_bytes().as_ref()],
        bump
    )]
    pub session: Account<'info, Session>,

    /// The pot. Owned by the session PDA, so nobody can move it — operator included.
    #[account(
        init,
        payer = operator,
        seeds = [VAULT_SEED, (config.current_session + 1).to_le_bytes().as_ref()],
        bump,
        token::mint = mint,
        token::authority = session,
        // Required for an interface account: the vault is created by whichever token
        // program the mint belongs to, not by a program this code picked in advance.
        token::token_program = token_program
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,

    /// Refuses while the previous session is still live: two open lobbies would split the
    /// field and neither would reach MIN_FIELD.
    #[account(
        seeds = [SESSION_SEED, config.current_session.to_le_bytes().as_ref()],
        bump = previous.bump,
        constraint = previous.is_terminal() @ GameError::PreviousSessionLive
    )]
    pub previous: Option<Account<'info, Session>>,

    #[account(address = config.mint)]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut)]
    pub operator: Signer<'info>,
    pub system_program: Program<'info, System>,
    pub token_program: Interface<'info, TokenInterface>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct SeedPot<'info> {
    #[account(mut, seeds = [SESSION_SEED, session.id.to_le_bytes().as_ref()], bump = session.bump)]
    pub session: Account<'info, Session>,
    #[account(mut, seeds = [VAULT_SEED, session.id.to_le_bytes().as_ref()], bump = session.vault_bump)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub from: InterfaceAccount<'info, TokenAccount>,
    /// Pinned to the vault's own mint, so nothing else can be paid in.
    #[account(address = vault.mint)]
    pub mint: InterfaceAccount<'info, Mint>,
    pub payer: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct ClaimSeat<'info> {
    #[account(mut, seeds = [SESSION_SEED, session.id.to_le_bytes().as_ref()], bump = session.bump)]
    pub session: Account<'info, Session>,

    /// One per player per session. `init` is the duplicate check: a second claim from the
    /// same wallet fails because the address is already taken.
    #[account(
        init,
        payer = player,
        space = Seat::LEN,
        seeds = [SEAT_SEED, session.id.to_le_bytes().as_ref(), player.key().as_ref()],
        bump
    )]
    pub seat: Account<'info, Seat>,

    #[account(mut, seeds = [VAULT_SEED, session.id.to_le_bytes().as_ref()], bump = session.vault_bump)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, constraint = player_tokens.owner == player.key())]
    pub player_tokens: InterfaceAccount<'info, TokenAccount>,
    /// Pinned to the vault's own mint: an entry must be paid in the token of the game.
    #[account(address = vault.mint)]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut)]
    pub player: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OperatorSession<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = operator @ GameError::NotOperator)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SESSION_SEED, session.id.to_le_bytes().as_ref()], bump = session.bump)]
    pub session: Account<'info, Session>,
    pub operator: Signer<'info>,
}

#[derive(Accounts)]
pub struct PostRoot<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = operator @ GameError::NotOperator)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SESSION_SEED, session.id.to_le_bytes().as_ref()], bump = session.bump)]
    pub session: Account<'info, Session>,
    #[account(
        init,
        payer = operator,
        space = Round::LEN,
        seeds = [
            ROUND_SEED,
            session.id.to_le_bytes().as_ref(),
            session.current_round.to_le_bytes().as_ref()
        ],
        bump
    )]
    pub round: Account<'info, Round>,
    #[account(mut)]
    pub operator: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DrawSeed<'info> {
    #[account(seeds = [SESSION_SEED, session.id.to_le_bytes().as_ref()], bump = session.bump)]
    pub session: Account<'info, Session>,
    #[account(
        mut,
        seeds = [
            ROUND_SEED,
            session.id.to_le_bytes().as_ref(),
            session.current_round.to_le_bytes().as_ref()
        ],
        bump = round.bump
    )]
    pub round: Account<'info, Round>,
    /// CHECK: the SlotHashes sysvar, pinned by address and read as raw bytes — it is far
    /// too large to deserialise inside a program.
    #[account(address = sysvar::slot_hashes::id())]
    pub slot_hashes: UncheckedAccount<'info>,
    /// Anyone. Drawing the seed is deterministic, so there is nothing to gain by being the
    /// one who calls it — and letting anyone call it means the operator cannot sit on a
    /// round while it works out what the outcome would be.
    pub caller: Signer<'info>,
}

#[derive(Accounts)]
pub struct PostReveal<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = operator @ GameError::NotOperator)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SESSION_SEED, session.id.to_le_bytes().as_ref()], bump = session.bump)]
    pub session: Account<'info, Session>,
    #[account(
        mut,
        seeds = [
            ROUND_SEED,
            session.id.to_le_bytes().as_ref(),
            session.current_round.to_le_bytes().as_ref()
        ],
        bump = round.bump
    )]
    pub round: Account<'info, Round>,
    pub operator: Signer<'info>,
}

#[derive(Accounts)]
pub struct SettleRound<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = operator @ GameError::NotOperator)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SESSION_SEED, session.id.to_le_bytes().as_ref()], bump = session.bump)]
    pub session: Account<'info, Session>,
    #[account(
        mut,
        seeds = [
            ROUND_SEED,
            session.id.to_le_bytes().as_ref(),
            session.current_round.to_le_bytes().as_ref()
        ],
        bump = round.bump
    )]
    pub round: Account<'info, Round>,
    pub operator: Signer<'info>,
    // Survivors' seat PDAs arrive as remaining_accounts.
}

#[derive(Accounts)]
pub struct Finalize<'info> {
    #[account(mut, seeds = [SESSION_SEED, session.id.to_le_bytes().as_ref()], bump = session.bump)]
    pub session: Account<'info, Session>,
    #[account(
        seeds = [
            ROUND_SEED,
            session.id.to_le_bytes().as_ref(),
            session.settled_round.to_le_bytes().as_ref()
        ],
        bump = round.bump
    )]
    pub round: Account<'info, Round>,
    #[account(mut, seeds = [VAULT_SEED, session.id.to_le_bytes().as_ref()], bump = session.vault_bump)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, constraint = treasury_tokens.owner == session.terms.treasury)]
    pub treasury_tokens: InterfaceAccount<'info, TokenAccount>,
    /// Where the burn share lands. Pinned by its seeds, so a caller supplying the accounts
    /// cannot route a session's burn anywhere else.
    #[account(mut, seeds = [BURN_SEED], bump)]
    pub burn_reserve: InterfaceAccount<'info, TokenAccount>,
    /// Read-only: nothing is destroyed here any more, only moved. The mint is writable in
    /// `crank_burn` alone, which is the one place supply actually changes.
    #[account(address = vault.mint)]
    pub mint: InterfaceAccount<'info, Mint>,
    /// Permissionless: anyone may close out a session whose window has passed.
    pub caller: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
}

/// Paying one seat what it is owed.
///
/// There is no player signature here, and that is the whole point: a payout is something
/// the game does to you, not something you have to go and ask for. What replaces the
/// signature as the safety check is the destination — `player_tokens` must be the exact
/// account this seat pledged from, recorded at `claim_seat` and unchangeable since. A
/// caller supplies the accounts but cannot choose where the money lands.
#[derive(Accounts)]
pub struct Payout<'info> {
    #[account(mut, seeds = [SESSION_SEED, session.id.to_le_bytes().as_ref()], bump = session.bump)]
    pub session: Account<'info, Session>,
    /// Re-derived from the player it names, so a seat cannot be passed off as another.
    #[account(
        mut,
        seeds = [SEAT_SEED, session.id.to_le_bytes().as_ref(), seat.player.as_ref()],
        bump = seat.bump,
        constraint = seat.session == session.id @ GameError::WrongSession
    )]
    pub seat: Account<'info, Seat>,
    #[account(mut, seeds = [VAULT_SEED, session.id.to_le_bytes().as_ref()], bump = session.vault_bump)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, address = seat.payout_tokens @ GameError::WrongTokenAccount)]
    pub player_tokens: InterfaceAccount<'info, TokenAccount>,
    #[account(address = vault.mint)]
    pub mint: InterfaceAccount<'info, Mint>,
    /// Anyone. They pay the fee and get nothing — usually the house, sometimes the player
    /// themselves if the house has stopped running.
    pub caller: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct ForceAbort<'info> {
    #[account(mut, seeds = [SESSION_SEED, session.id.to_le_bytes().as_ref()], bump = session.bump)]
    pub session: Account<'info, Session>,
    pub caller: Signer<'info>,
}
