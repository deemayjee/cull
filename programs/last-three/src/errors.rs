use anchor_lang::prelude::*;

#[error_code]
pub enum GameError {
    #[msg("only the authority may do that")]
    NotAuthority,
    #[msg("only the operator may do that")]
    NotOperator,
    #[msg("the session is not in the phase this requires")]
    WrongPhase,
    #[msg("the previous session is still running")]
    PreviousSessionLive,
    #[msg("a rake above 10% is not allowed")]
    RakeTooHigh,
    #[msg("the payout split must sum to 100%")]
    BadPayout,
    #[msg("that ladder does not describe an elimination down to three")]
    BadLadder,
    #[msg("the refund rung must be a real rung above the podium")]
    BadRefundRung,
    #[msg("this wallet already holds a seat in this session")]
    SeatTaken,
    #[msg("the session is full")]
    SessionFull,
    #[msg("too few players to run a session")]
    FieldTooSmall,
    #[msg("you do not hold enough to enter")]
    HoldTooSmall,
    #[msg("that round is already settled")]
    AlreadySettled,
    #[msg("the previous round is not settled yet")]
    NotSettled,
    #[msg("more survivors were recorded than the ladder allows")]
    TooManySurvivors,
    #[msg("that player is not alive going into this round")]
    NotAlive,
    #[msg("the dispute window has not closed")]
    DisputeWindowOpen,
    #[msg("rounds remain")]
    RoundsRemain,
    #[msg("you are not on the podium")]
    NotAWinner,
    #[msg("no refund is due")]
    NoRefundDue,
    #[msg("already claimed")]
    AlreadyClaimed,
    #[msg("the session has not overrun its deadline")]
    DeadlineNotReached,
    #[msg("the session is already over")]
    Terminal,
    #[msg("that account does not belong to this session")]
    WrongSession,
    #[msg("a payout may only go to the account the entry was pledged from")]
    WrongTokenAccount,
    #[msg("this round's seed is already drawn and cannot be drawn again")]
    SeedAlreadyDrawn,
    #[msg("this round has no seed yet — nothing may be revealed before it is drawn")]
    SeedNotDrawn,
    #[msg("no slot has passed since the commit; the seed cannot be drawn yet")]
    SeedTooEarly,
    #[msg("the slot the seed depends on has aged out of the sysvar")]
    SeedUnavailable,
    #[msg("the reveal URI is too long")]
    UriTooLong,
    #[msg("the burn interval has not elapsed since the last one")]
    BurnTooSoon,
    #[msg("the burn reserve is empty")]
    BurnReserveEmpty,
    #[msg("the burn rate must be between 1 and 10000 bps and the interval positive")]
    BadBurnSchedule,
    #[msg("arithmetic overflowed")]
    Overflow,
}
