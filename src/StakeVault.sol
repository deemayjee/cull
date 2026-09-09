// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20, SafeToken} from "./SafeToken.sol";

/// @title StakeVault
/// @notice Custodies seat stakes for every season. Players approve this contract once
///         and can then claim seats in any number of seasons without re-approving.
/// @dev Stakes are always returned in full. A season releases them by calling
///      `release()`, which every terminal path (finish or abort) reaches — so there is
///      no state in which a player's stake is permanently stranded by protocol logic.
contract StakeVault {
    using SafeToken for IERC20;

    IERC20 public immutable token;

    address public owner;
    address public factory;

    /// @dev season => player => amount currently held
    mapping(address => mapping(address => uint256)) public staked;
    /// @dev season => whether withdrawals are open
    mapping(address => bool) public released;
    mapping(address => bool) public isSeason;

    event FactorySet(address indexed factory);
    event SeasonRegistered(address indexed season);
    event Locked(address indexed season, address indexed player, uint256 amount);
    event Released(address indexed season);
    event Withdrawn(address indexed season, address indexed player, uint256 amount);

    error NotOwner();
    error NotFactory();
    error NotSeason();
    error FactoryAlreadySet();
    error StillLocked();
    error NothingStaked();
    error AlreadyStaked();

    constructor(IERC20 _token, address _owner) {
        token = _token;
        owner = _owner;
    }

    /// @notice One-time wiring, resolving the factory/vault construction cycle.
    function setFactory(address _factory) external {
        if (msg.sender != owner) revert NotOwner();
        if (factory != address(0)) revert FactoryAlreadySet();
        factory = _factory;
        emit FactorySet(_factory);
    }

    function registerSeason(address season) external {
        if (msg.sender != factory) revert NotFactory();
        isSeason[season] = true;
        emit SeasonRegistered(season);
    }

    /// @notice Pull a seat stake from `player`. Called by a registered season.
    function lock(address player, uint256 amount) external {
        if (!isSeason[msg.sender]) revert NotSeason();
        if (staked[msg.sender][player] != 0) revert AlreadyStaked();
        staked[msg.sender][player] = amount;
        emit Locked(msg.sender, player, amount);
        token.safeTransferFrom(player, address(this), amount);
    }

    /// @notice Open withdrawals for the calling season. Idempotent.
    function release() external {
        if (!isSeason[msg.sender]) revert NotSeason();
        released[msg.sender] = true;
        emit Released(msg.sender);
    }

    /// @notice Pull your stake back once the season has reached a terminal state.
    function withdraw(address season) external {
        if (!released[season]) revert StillLocked();
        uint256 amount = staked[season][msg.sender];
        if (amount == 0) revert NothingStaked();
        staked[season][msg.sender] = 0;
        emit Withdrawn(season, msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }
}
