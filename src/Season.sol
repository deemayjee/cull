// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20, SafeToken} from "./SafeToken.sol";

interface IStakeVault {
    function lock(address player, uint256 amount) external;
    function release() external;
}

/// @title Season
/// @notice One cohort of Last Three: a fixed field of seats walks down an elimination
///         ladder, one round per trading session, until the final rung remains.
///
/// @dev The contract does NOT score the game. Scoring is open-to-close equity returns,
///      which cannot be computed on chain at any sane gas cost. What this contract does
///      is make the operator's scoring *verifiable and non-retroactive*:
///
///        - picks are sealed behind a Merkle root posted BEFORE the market opens,
///        - the full pick set is published at the open and pinned here by URI,
///        - the survivor set is checked against the ladder, so the operator cannot
///          resurrect a dead player, seat a stranger, double-count a survivor, or
///          quietly change how many people advance,
///        - every settlement carries a dispute window before it can be built upon,
///        - and every terminal path returns every stake.
///
///      The operator is trusted for one thing only: which players actually had the
///      best returns. Everything structural is enforced here.
contract Season {
    using SafeToken for IERC20;

    enum Phase {
        Draft, // funding the prize
        Registration, // seats being claimed
        Commit, // pick window open, root not yet posted
        Reveal, // root posted, picks being published
        Settle, // picks public, awaiting survivor set
        Finished, // final round settled and confirmed
        Aborted // terminal escape hatch; stakes returned, prize refunded
    }

    uint256 internal constant BPS = 10_000;

    // ---------------------------------------------------------------- config

    IERC20 public immutable token;
    IStakeVault public immutable vault;
    address public immutable operator;
    address public immutable treasury;
    uint256 public immutable stakeAmount;
    /// @notice Delay before a settlement can be built upon or paid out.
    uint64 public immutable disputeWindow;
    /// @notice Wall-clock ceiling on a season. Past this, anyone can free the stakes.
    uint64 public immutable maxDuration;

    /// @notice Field size at each rung. ladder[0] is the seat count, ladder[n] the
    ///         number left after round n. Strictly decreasing, e.g. [100,50,24,12,6,3].
    uint16[] public ladder;
    /// @notice Prize split for the final rung, in basis points, in finishing order.
    uint16[] public payoutBps;

    // ----------------------------------------------------------------- state

    Phase public phase;
    /// @notice Round currently being played, 1-indexed. 0 before the first round opens.
    uint256 public currentRound;
    /// @notice Highest round with a recorded survivor set.
    uint256 public settledRound;
    uint256 public prizePool;
    uint64 public deadline;

    address[] public seats;
    /// @notice 1-indexed seat number. This is the player's identity in the UI (#047).
    mapping(address => uint16) public seatOf;
    /// @dev A player is alive iff they hold a seat and survived the latest settled round.
    mapping(address => uint256) public lastSurvivedRound;
    mapping(uint256 => address[]) internal _roundSurvivors;

    mapping(uint256 => bytes32) public commitRoot;
    mapping(uint256 => string) public revealURI;
    mapping(uint256 => uint64) public settledAt;
    mapping(address => bool) public prizeClaimed;

    // ---------------------------------------------------------------- events

    event PrizeFunded(uint256 amount, uint256 total);
    event RegistrationOpened(uint64 deadline);
    event SeatClaimed(address indexed player, uint16 indexed seat);
    event CommitOpened(uint256 indexed round);
    event CommitRootPosted(uint256 indexed round, bytes32 root);
    event PicksRevealed(uint256 indexed round, string uri);
    event RoundSettled(uint256 indexed round, uint256 survivors, uint256 eliminated);
    event SettlementRevoked(uint256 indexed round);
    event SeasonFinished(address[] winners);
    event PrizeClaimed(address indexed player, uint256 rank, uint256 amount);
    event SeasonAborted(bool forced);

    // ---------------------------------------------------------------- errors

    error NotOperator();
    error WrongPhase();
    error BadLadder();
    error BadPayout();
    error NoPrize();
    error SeatTaken();
    error SeasonFull();
    error FieldNotFull();
    error AlreadySettled();
    error NotSettled();
    error WrongSurvivorCount();
    error NotAlive(address player);
    error DisputeWindowOpen();
    error DisputeWindowClosed();
    error RoundsRemain();
    error NotAWinner();
    error AlreadyClaimed();
    error DeadlineNotReached();
    error Terminal();

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    modifier inPhase(Phase p) {
        if (phase != p) revert WrongPhase();
        _;
    }

    constructor(
        IERC20 _token,
        IStakeVault _vault,
        address _operator,
        address _treasury,
        uint256 _stakeAmount,
        uint16[] memory _ladder,
        uint16[] memory _payoutBps,
        uint64 _disputeWindow,
        uint64 _maxDuration
    ) {
        // A ladder needs a seat count plus at least one round, and must strictly narrow.
        if (_ladder.length < 2) revert BadLadder();
        for (uint256 i = 1; i < _ladder.length; ++i) {
            if (_ladder[i] == 0 || _ladder[i] >= _ladder[i - 1]) revert BadLadder();
        }
        // The split must cover exactly the final rung and exactly the whole pot.
        if (_payoutBps.length != _ladder[_ladder.length - 1]) revert BadPayout();
        uint256 sum;
        for (uint256 i; i < _payoutBps.length; ++i) {
            sum += _payoutBps[i];
        }
        if (sum != BPS) revert BadPayout();

        token = _token;
        vault = _vault;
        operator = _operator;
        treasury = _treasury;
        stakeAmount = _stakeAmount;
        ladder = _ladder;
        payoutBps = _payoutBps;
        disputeWindow = _disputeWindow;
        maxDuration = _maxDuration;
        phase = Phase.Draft;
    }

    // ------------------------------------------------------------ setup

    /// @notice Fund the prize before seats open. Announced pot, funded pot, same number.
    function fundPrize(uint256 amount) external inPhase(Phase.Draft) {
        prizePool += amount;
        emit PrizeFunded(amount, prizePool);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    function openRegistration() external onlyOperator inPhase(Phase.Draft) {
        if (prizePool == 0) revert NoPrize();
        phase = Phase.Registration;
        deadline = uint64(block.timestamp) + maxDuration;
        emit RegistrationOpened(deadline);
    }

    /// @notice Claim a bunk. Stake is pulled by the vault and returned when the season ends.
    function claimSeat() external inPhase(Phase.Registration) returns (uint16 seat) {
        if (seatOf[msg.sender] != 0) revert SeatTaken();
        if (seats.length >= ladder[0]) revert SeasonFull();

        seats.push(msg.sender);
        seat = uint16(seats.length);
        seatOf[msg.sender] = seat;
        emit SeatClaimed(msg.sender, seat);

        if (stakeAmount != 0) vault.lock(msg.sender, stakeAmount);
    }

    // ------------------------------------------------------------ round loop

    /// @notice Open the pick window for the next round.
    /// @dev From Registration this requires a full field: the ladder is fixed at
    ///      construction, so a short field would make the elimination counts nonsense.
    ///      A season that fails to fill is aborted, not started.
    function openCommit() external onlyOperator {
        if (phase == Phase.Registration) {
            if (seats.length != ladder[0]) revert FieldNotFull();
        } else if (phase == Phase.Settle) {
            if (settledRound != currentRound) revert NotSettled();
            if (settledRound >= ladder.length - 1) revert RoundsRemain();
            // Do not build on a settlement that can still be revoked.
            if (block.timestamp < settledAt[settledRound] + disputeWindow) revert DisputeWindowOpen();
        } else {
            revert WrongPhase();
        }

        currentRound += 1;
        phase = Phase.Commit;
        emit CommitOpened(currentRound);
    }

    /// @notice Close the pick window by pinning the Merkle root of all sealed picks.
    /// @dev Must land before the market opens. Nothing about a pick can change after this.
    function postCommitRoot(bytes32 root) external onlyOperator inPhase(Phase.Commit) {
        commitRoot[currentRound] = root;
        phase = Phase.Reveal;
        emit CommitRootPosted(currentRound, root);
    }

    /// @notice Publish where the full pick set and Merkle tree can be read and verified.
    function postReveal(string calldata uri) external onlyOperator inPhase(Phase.Reveal) {
        revealURI[currentRound] = uri;
        phase = Phase.Settle;
        emit PicksRevealed(currentRound, uri);
    }

    /// @notice Record who survived the round.
    /// @param survivors Exactly `ladder[currentRound]` living players. For the FINAL
    ///        round these must be in finishing order — index 0 takes payoutBps[0].
    function settleRound(address[] calldata survivors) external onlyOperator inPhase(Phase.Settle) {
        uint256 round = currentRound;
        if (settledRound == round) revert AlreadySettled();
        if (survivors.length != ladder[round]) revert WrongSurvivorCount();

        address[] storage recorded = _roundSurvivors[round];
        for (uint256 i; i < survivors.length; ++i) {
            address p = survivors[i];
            // One check covers three attacks: seating a stranger, resurrecting an
            // eliminated player, and listing the same survivor twice (the first pass
            // moves them to `round`, so a repeat no longer reads `round - 1`).
            if (seatOf[p] == 0 || lastSurvivedRound[p] != round - 1) revert NotAlive(p);
            lastSurvivedRound[p] = round;
            recorded.push(p);
        }

        settledRound = round;
        settledAt[round] = uint64(block.timestamp);
        emit RoundSettled(round, survivors.length, ladder[round - 1] - ladder[round]);
    }

    /// @notice Undo the most recent settlement while its dispute window is still open.
    /// @dev The bounded escape hatch for a bad price feed. Only the latest round can be
    ///      unwound, and only before anything is built on top of it.
    function revokeSettlement() external onlyOperator inPhase(Phase.Settle) {
        uint256 round = settledRound;
        if (round == 0 || round != currentRound) revert NotSettled();
        if (block.timestamp >= settledAt[round] + disputeWindow) revert DisputeWindowClosed();

        address[] storage recorded = _roundSurvivors[round];
        for (uint256 i; i < recorded.length; ++i) {
            lastSurvivedRound[recorded[i]] = round - 1;
        }
        delete _roundSurvivors[round];
        delete settledAt[round];
        settledRound = round - 1;
        emit SettlementRevoked(round);
    }

    // ------------------------------------------------------------ payout

    /// @notice Confirm the final settlement, freeing stakes and opening prize claims.
    function finalize() external inPhase(Phase.Settle) {
        uint256 finalRound = ladder.length - 1;
        if (settledRound != finalRound) revert RoundsRemain();
        if (block.timestamp < settledAt[finalRound] + disputeWindow) revert DisputeWindowOpen();

        phase = Phase.Finished;
        vault.release();
        emit SeasonFinished(_roundSurvivors[finalRound]);
    }

    /// @notice Winners pull their share. Pull, not push, so one unreachable winner
    ///         cannot block the other two.
    function claimPrize() external inPhase(Phase.Finished) {
        if (prizeClaimed[msg.sender]) revert AlreadyClaimed();

        address[] storage winners = _roundSurvivors[settledRound];
        uint256 rank = type(uint256).max;
        for (uint256 i; i < winners.length; ++i) {
            if (winners[i] == msg.sender) {
                rank = i;
                break;
            }
        }
        if (rank == type(uint256).max) revert NotAWinner();

        prizeClaimed[msg.sender] = true;
        uint256 amount = (prizePool * payoutBps[rank]) / BPS;
        emit PrizeClaimed(msg.sender, rank + 1, amount);
        token.safeTransfer(msg.sender, amount);
    }

    // ------------------------------------------------------------ escape hatches

    /// @notice Operator-triggered abort. Returns every stake and refunds the prize.
    function abort() external onlyOperator {
        _abort(false);
    }

    /// @notice Permissionless abort once the season has overrun its ceiling.
    /// @dev Without this, an operator who walks away mid-season strands every stake
    ///      forever. Players should not have to trust that you stay online.
    function forceAbort() external {
        if (deadline == 0 || block.timestamp <= deadline) revert DeadlineNotReached();
        _abort(true);
    }

    function _abort(bool forced) internal {
        if (phase == Phase.Finished || phase == Phase.Aborted) revert Terminal();
        phase = Phase.Aborted;
        vault.release();

        uint256 refund = prizePool;
        prizePool = 0;
        emit SeasonAborted(forced);
        if (refund != 0) token.safeTransfer(treasury, refund);
    }

    // ------------------------------------------------------------ views

    function isAlive(address player) external view returns (bool) {
        return seatOf[player] != 0 && lastSurvivedRound[player] == settledRound;
    }

    function seatCount() external view returns (uint256) {
        return seats.length;
    }

    function totalRounds() external view returns (uint256) {
        return ladder.length - 1;
    }

    function ladderAt(uint256 round) external view returns (uint16) {
        return ladder[round];
    }

    function roundSurvivors(uint256 round) external view returns (address[] memory) {
        return _roundSurvivors[round];
    }

    /// @notice How many players are still standing.
    function aliveCount() external view returns (uint256) {
        return settledRound == 0 ? seats.length : _roundSurvivors[settledRound].length;
    }
}
