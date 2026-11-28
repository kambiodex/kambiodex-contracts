// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @title KAMBIODEX Vault
/// @notice KBD-only staking. Every deposit mints one stake NFT to the depositor.
///         Stake NFTs are bound to the wallet that created them (they cannot be
///         transferred or sold). Each one is locked for 7 days, after which it can
///         be withdrawn. Rewards are paid in KBD, pro rata to the amount staked,
///         and all rewards of a wallet can be claimed in a single transaction.
/// @dev Rewards come only from `notifyReward` (called by the Collector with the KBD
///      bought from protocol fees). There is no emission and no owner.
///      Reward accounting uses a global accumulator (`accRewardPerShare`) and a
///      per-NFT debt, so each distribution costs O(1) gas.
contract KambiodexVault is ERC721, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Minimum time a stake NFT stays locked after its deposit.
    uint256 public constant LOCK_PERIOD = 7 days;
    /// @notice Minimum KBD per stake NFT (also keeps the reward accumulator far from overflow)
    uint256 public constant MIN_STAKE = 20 ether;
    uint256 private constant ACC_PRECISION = 1e36;

    struct StakeInfo {
        uint128 amount; // KBD staked in this NFT
        uint64 start; // deposit timestamp
        uint256 rewardDebt; // amount * accRewardPerShare at the last settlement
    }

    /// @notice The KBD token (the only token accepted and paid).
    IERC20 public immutable kbd;

    /// @notice Accumulated KBD reward per staked KBD, scaled by 1e36.
    uint256 public accRewardPerShare;
    /// @notice Total KBD staked by all wallets.
    uint256 public totalStaked;
    /// @notice Number of wallets with at least one active stake NFT.
    uint256 public stakerCount;
    /// @notice Rewards received while nothing was staked; distributed with the next reward.
    uint256 public queuedRewards;
    /// @notice Total KBD rewards ever received.
    uint256 public totalRewardsReceived;

    uint256 private _nextId = 1;
    mapping(uint256 => StakeInfo) private _stakes;
    mapping(address => uint256) private _stakedOf;
    mapping(address => uint256[]) private _idsOf;
    mapping(uint256 => uint256) private _idIndex; // position of an id in _idsOf[owner]

    event Staked(address indexed owner, uint256 indexed id, uint256 amount);
    event Withdrawn(address indexed owner, uint256 indexed id, uint256 amount);
    event Claimed(address indexed owner, uint256 amount);
    event RewardAdded(address indexed from, uint256 amount, uint256 distributed);

    error ZeroAmount();
    error BelowMinimum();
    error NotOwner();
    error StillLocked(uint256 unlockTime);
    error NonTransferable();

    constructor(IERC20 kbd_) ERC721("KAMBIODEX Vault Stake", "KBD-STAKE") {
        kbd = kbd_;
    }

    // ------------------------------------------------------------------
    // Staking
    // ------------------------------------------------------------------

    /// @notice Stake `amount` KBD. Mints a new stake NFT to the caller.
    /// @return id The id of the new stake NFT.
    function stake(uint256 amount) external nonReentrant returns (uint256 id) {
        if (amount < MIN_STAKE) revert BelowMinimum();
        kbd.safeTransferFrom(msg.sender, address(this), amount);

        id = _nextId++;
        _stakes[id] = StakeInfo({
            amount: SafeCast.toUint128(amount),
            start: SafeCast.toUint64(block.timestamp),
            rewardDebt: (amount * accRewardPerShare) / ACC_PRECISION
        });
        totalStaked += amount;
        if (_stakedOf[msg.sender] == 0) stakerCount++;
        _stakedOf[msg.sender] += amount;

        _idIndex[id] = _idsOf[msg.sender].length;
        _idsOf[msg.sender].push(id);
        _mint(msg.sender, id);

        emit Staked(msg.sender, id, amount);
    }

    /// @notice Withdraw an unlocked stake NFT. Its pending reward is paid too and the NFT is burned.
    function withdraw(uint256 id) external nonReentrant {
        if (_ownerOf(id) != msg.sender) revert NotOwner();
        StakeInfo memory s = _stakes[id];
        uint256 unlock = uint256(s.start) + LOCK_PERIOD;
        if (block.timestamp < unlock) revert StillLocked(unlock);

        uint256 reward = _pending(s);
        uint256 amount = s.amount;

        totalStaked -= amount;
        _stakedOf[msg.sender] -= amount;
        if (_stakedOf[msg.sender] == 0) stakerCount--;
        _removeId(msg.sender, id);
        delete _stakes[id];
        _burn(id);

        kbd.safeTransfer(msg.sender, amount + reward);
        emit Withdrawn(msg.sender, id, amount);
        if (reward > 0) emit Claimed(msg.sender, reward);
    }

    /// @notice Claim the rewards of all stake NFTs of the caller in one transaction.
    function claimAll() external nonReentrant returns (uint256 total) {
        uint256[] storage ids = _idsOf[msg.sender];
        uint256 acc = accRewardPerShare;
        for (uint256 i; i < ids.length; ++i) {
            StakeInfo storage s = _stakes[ids[i]];
            uint256 accrued = (uint256(s.amount) * acc) / ACC_PRECISION;
            total += accrued - s.rewardDebt;
            s.rewardDebt = accrued;
        }
        if (total > 0) {
            kbd.safeTransfer(msg.sender, total);
            emit Claimed(msg.sender, total);
        }
    }

    // ------------------------------------------------------------------
    // Rewards
    // ------------------------------------------------------------------

    /// @notice Add `amount` KBD as rewards for current stakers (pulled from the caller).
    /// @dev Anyone may add rewards; in practice the Collector does it after converting fees.
    function notifyReward(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        kbd.safeTransferFrom(msg.sender, address(this), amount);
        totalRewardsReceived += amount;

        uint256 toDistribute = amount + queuedRewards;
        if (totalStaked == 0) {
            queuedRewards = toDistribute;
            emit RewardAdded(msg.sender, amount, 0);
            return;
        }
        queuedRewards = 0;
        accRewardPerShare += (toDistribute * ACC_PRECISION) / totalStaked;
        emit RewardAdded(msg.sender, amount, toDistribute);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    /// @notice KBD staked by `account` across all its stake NFTs.
    function stakedOf(address account) external view returns (uint256) {
        return _stakedOf[account];
    }

    /// @notice Ids of the stake NFTs of `account` (order not guaranteed; lower id = older stake).
    function stakeIdsOf(address account) external view returns (uint256[] memory) {
        return _idsOf[account];
    }

    /// @notice Details of a stake NFT.
    function stakeInfo(uint256 id)
        external
        view
        returns (uint256 amount, uint256 start, uint256 unlockTime, uint256 pending)
    {
        StakeInfo memory s = _stakes[id];
        return (s.amount, s.start, s.start == 0 ? 0 : uint256(s.start) + LOCK_PERIOD, _pending(s));
    }

    /// @notice Total claimable rewards of `account`.
    function pendingOf(address account) external view returns (uint256 total) {
        uint256[] storage ids = _idsOf[account];
        for (uint256 i; i < ids.length; ++i) total += _pending(_stakes[ids[i]]);
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _pending(StakeInfo memory s) private view returns (uint256) {
        return (uint256(s.amount) * accRewardPerShare) / ACC_PRECISION - s.rewardDebt;
    }

    function _removeId(address owner, uint256 id) private {
        uint256[] storage ids = _idsOf[owner];
        uint256 i = _idIndex[id];
        uint256 last = ids[ids.length - 1];
        ids[i] = last;
        _idIndex[last] = i;
        ids.pop();
        delete _idIndex[id];
    }

    /// @dev Stake NFTs can only be minted and burned, never transferred.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        address from = _ownerOf(tokenId);
        if (from != address(0) && to != address(0)) revert NonTransferable();
        return super._update(to, tokenId, auth);
    }

    /// @dev Approvals are pointless for non-transferable tokens.
    function approve(address, uint256) public pure override {
        revert NonTransferable();
    }

    function setApprovalForAll(address, bool) public pure override {
        revert NonTransferable();
    }
}
