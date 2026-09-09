// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "./SafeToken.sol";
import {StakeVault} from "./StakeVault.sol";
import {Season, IStakeVault} from "./Season.sol";

/// @title SeasonFactory
/// @notice Deploys seasons and is the only thing allowed to authorise one against the
///         shared vault — so a rogue contract cannot register itself and pull stakes.
contract SeasonFactory {
    IERC20 public immutable token;
    StakeVault public immutable vault;

    address public owner;
    address[] public seasons;

    event SeasonCreated(address indexed season, uint256 indexed index, uint16 seats, uint256 stakeAmount);
    event OwnerTransferred(address indexed from, address indexed to);

    error NotOwner();
    error ZeroAddress();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(IERC20 _token, StakeVault _vault, address _owner) {
        token = _token;
        vault = _vault;
        owner = _owner;
    }

    function createSeason(
        address operator,
        address treasury,
        uint256 stakeAmount,
        uint16[] memory ladder,
        uint16[] memory payoutBps,
        uint64 disputeWindow,
        uint64 maxDuration
    ) external onlyOwner returns (address season) {
        if (operator == address(0) || treasury == address(0)) revert ZeroAddress();

        season = address(
            new Season(
                token,
                IStakeVault(address(vault)),
                operator,
                treasury,
                stakeAmount,
                ladder,
                payoutBps,
                disputeWindow,
                maxDuration
            )
        );

        vault.registerSeason(season);
        seasons.push(season);
        emit SeasonCreated(season, seasons.length - 1, ladder[0], stakeAmount);
    }

    function transferOwner(address to) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        emit OwnerTransferred(owner, to);
        owner = to;
    }

    function seasonCount() external view returns (uint256) {
        return seasons.length;
    }
}
