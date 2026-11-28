// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity =0.7.6;

import 'oz3/token/ERC20/IERC20.sol';
import 'oz3/token/ERC20/SafeERC20.sol';
import 'oz3/utils/ReentrancyGuard.sol';

import '../v3-core/interfaces/IUniswapV3Factory.sol';
import '../v3-core/interfaces/IUniswapV3Pool.sol';
import '../v3-core/interfaces/callback/IUniswapV3SwapCallback.sol';
import '../v3-core/libraries/TickMath.sol';
import '../v3-periphery/libraries/OracleLibrary.sol';

interface IKambiodexVault {
    function stakedOf(address account) external view returns (uint256);

    function notifyReward(uint256 amount) external;
}

interface IBurnable {
    function burn(uint256 amount) external;
}

/// @title KAMBIODEX Collector
/// @notice Owner of the KAMBIODEX factory. It collects the protocol share (1/6 of every fee) from the pools,
///         converts it into KBD and splits the KBD: 1% to the caller (who pays the gas), 0.5% burned and
///         98.5% sent to the Vault as staking rewards.
/// @dev No owner and no admin functions. Protections against price manipulation:
///      - only a fixed list of tokens (set at deployment) is ever sold, and each one only through its
///        official token/KBD pool in the 0.05% tier (one pool per pair and tier, created by the launch wallet);
///        any other token collected stays in this contract forever;
///      - conversions use the 30-minute TWAP of that pool as reference; a pool without enough history is
///        skipped for this run instead of reverting the whole run;
///      - each swap stops at 0.5% from the TWAP (sqrtPriceLimit): what is not converted stays here
///        and is converted in a later run (natural batching).
///      Only wallets with at least US$ 200 worth of staked KBD (valued at the KBD/USD TWAP) can run it.
///
///      Governance (add-only): the wallet with the most KBD staked can take the governor post. The governor can
///      request a new token to be converted, through its KBD pool in any fee tier of the factory. The request
///      cannot be changed; after 48 hours the governor of that moment confirms it or rejects it. Tokens are never
///      removed and the 6 tokens of the deployment list always use their official 0.05% pools.
contract KambiodexCollector is IUniswapV3SwapCallback, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint32 public constant TWAP_WINDOW = 30 minutes;
    /// @notice Maximum distance from the TWAP accepted in a conversion: 50 ticks ≈ 0.5%
    int24 public constant MAX_TWAP_DEVIATION_TICKS = 50;
    /// @notice Shares of each run, in basis points of the KBD distributed
    uint256 public constant CALLER_BPS = 100; // 1%
    uint256 public constant BURN_BPS = 50; // 0.5%
    uint256 private constant BPS = 10_000;

    IUniswapV3Factory public immutable factory;
    address public immutable kbd;
    IKambiodexVault public immutable vault;
    /// @notice Dollar stablecoin used to value the caller's stake (USDT on BNB Chain)
    address public immutable usd;
    /// @notice Fee tier of the KBD/USD pool used to value the caller's stake
    uint24 public immutable usdPoolFee;
    /// @notice Minimum stake value to run the collector, in `usd` units (US$ 200)
    uint256 public immutable minStakeUsd;

    /// @notice Fee tier of the official KBD pools used for conversions of the deployment list (0.05%)
    uint24 public constant CONVERSION_FEE = 500;
    /// @notice Waiting time between a governance request and its decision
    uint256 public constant GOVERNANCE_DELAY = 48 hours;

    /// @dev Tokens that are converted into KBD (deployment list + tokens added by governance)
    address[] private _convertTokens;
    mapping(address => bool) public isConvertible;
    /// @notice Fee tier of the token/KBD pool used to convert each token (0 = not converted)
    mapping(address => uint24) public convertFee;

    /// @notice Current governor (address(0) until someone with KBD staked takes the post)
    address public governor;

    struct Request {
        uint24 fee;
        uint64 readyAt;
    }
    /// @dev Pending requests, by token
    mapping(address => Request) private _requests;
    address[] private _pendingTokens;

    event Run(address indexed caller, uint256 kbdDistributed, uint256 callerReward, uint256 burned, uint256 toVault);
    event Converted(address indexed token, address indexed pool, uint256 amountIn, uint256 kbdOut);
    event GovernorChanged(address indexed previous, address indexed governor, uint256 staked);
    event TokenRequested(address indexed token, address indexed pool, uint24 fee, uint256 readyAt, address indexed governor);
    event TokenAdded(address indexed token, address indexed pool, uint24 fee, address indexed governor);
    event TokenRejected(address indexed token, address indexed governor);

    modifier onlyGovernor() {
        require(msg.sender == governor, 'NOT_GOVERNOR');
        _;
    }

    constructor(
        IUniswapV3Factory _factory,
        address _kbd,
        IKambiodexVault _vault,
        address _usd,
        uint24 _usdPoolFee,
        uint256 _minStakeUsd,
        address[] memory convertTokens_
    ) {
        require(_kbd != address(0) && _usd != address(0) && address(_vault) != address(0), 'ZERO');
        for (uint256 i; i < convertTokens_.length; i++) {
            address tk = convertTokens_[i];
            require(tk != address(0) && tk != _kbd && !isConvertible[tk], 'BAD_TOKEN');
            isConvertible[tk] = true;
            convertFee[tk] = CONVERSION_FEE;
            _convertTokens.push(tk);
        }
        factory = _factory;
        kbd = _kbd;
        vault = _vault;
        usd = _usd;
        minStakeUsd = _minStakeUsd;
        usdPoolFee = _usdPoolFee;
    }

    // ------------------------------------------------------------------
    // Run
    // ------------------------------------------------------------------

    /// @notice Collect the protocol share of `pools`, convert it into KBD and distribute it.
    /// @param pools KAMBIODEX pools to collect from (any pool created by the factory)
    function run(address[] calldata pools) external nonReentrant {
        require(isEligible(msg.sender), 'STAKE_TOO_LOW');

        for (uint256 i; i < pools.length; i++) {
            IUniswapV3Pool pool = IUniswapV3Pool(pools[i]);
            address t0 = pool.token0();
            address t1 = pool.token1();
            require(factory.getPool(t0, t1, pool.fee()) == pools[i], 'NOT_POOL');
            pool.collectProtocol(address(this), type(uint128).max, type(uint128).max);
            if (t0 != kbd) _convert(t0);
            if (t1 != kbd) _convert(t1);
        }

        uint256 total = IERC20(kbd).balanceOf(address(this));
        if (total == 0) {
            emit Run(msg.sender, 0, 0, 0, 0);
            return;
        }
        uint256 callerReward = (total * CALLER_BPS) / BPS;
        uint256 burned = (total * BURN_BPS) / BPS;
        uint256 toVault = total - callerReward - burned;

        if (burned > 0) IBurnable(kbd).burn(burned);
        if (callerReward > 0) IERC20(kbd).safeTransfer(msg.sender, callerReward);
        IERC20(kbd).safeApprove(address(vault), 0);
        IERC20(kbd).safeApprove(address(vault), toVault);
        vault.notifyReward(toVault);

        emit Run(msg.sender, total, callerReward, burned, toVault);
    }

    // ------------------------------------------------------------------
    // Governance (add-only)
    // ------------------------------------------------------------------

    /// @notice Take the governor post. Requires more KBD staked than the current governor
    ///         (any KBD staked when the post is empty). Stakes are locked for 7 days in the Vault.
    function claimGovernor() external {
        address current = governor;
        require(msg.sender != current, 'ALREADY_GOVERNOR');
        uint256 mine = vault.stakedOf(msg.sender);
        require(mine > 0 && mine > (current == address(0) ? 0 : vault.stakedOf(current)), 'NOT_ENOUGH_STAKE');
        governor = msg.sender;
        emit GovernorChanged(current, msg.sender, mine);
    }

    /// @notice Request a new token to be converted into KBD through its `token`/KBD pool of tier `fee`.
    ///         The request cannot be changed; it can be decided after 48 hours.
    function requestToken(address token, uint24 fee) external onlyGovernor {
        require(token != address(0) && token != kbd && !isConvertible[token], 'BAD_TOKEN');
        require(_requests[token].readyAt == 0, 'ALREADY_REQUESTED');
        address pool = factory.getPool(token, kbd, fee);
        require(pool != address(0), 'NO_POOL');
        require(IUniswapV3Pool(pool).liquidity() > 0, 'NO_LIQUIDITY');
        uint256 readyAt = block.timestamp + GOVERNANCE_DELAY;
        _requests[token] = Request({fee: fee, readyAt: uint64(readyAt)});
        _pendingTokens.push(token);
        emit TokenRequested(token, pool, fee, readyAt, msg.sender);
    }

    /// @notice After 48 hours, the current governor adds the requested token (for ever).
    function confirmToken(address token) external onlyGovernor {
        Request memory r = _takeReadyRequest(token);
        isConvertible[token] = true;
        convertFee[token] = r.fee;
        _convertTokens.push(token);
        emit TokenAdded(token, factory.getPool(token, kbd, r.fee), r.fee, msg.sender);
    }

    /// @notice After 48 hours, the current governor discards the request.
    function rejectToken(address token) external onlyGovernor {
        _takeReadyRequest(token);
        emit TokenRejected(token, msg.sender);
    }

    /// @notice Pending requests: tokens, fee tiers and the time each one can be decided
    function pendingRequests()
        external
        view
        returns (address[] memory tokens, uint24[] memory fees, uint256[] memory readyAt)
    {
        uint256 n = _pendingTokens.length;
        tokens = new address[](n);
        fees = new uint24[](n);
        readyAt = new uint256[](n);
        for (uint256 i; i < n; i++) {
            address tk = _pendingTokens[i];
            tokens[i] = tk;
            fees[i] = _requests[tk].fee;
            readyAt[i] = _requests[tk].readyAt;
        }
    }

    /// @dev Removes a request that is past its 48 hours and returns it
    function _takeReadyRequest(address token) private returns (Request memory r) {
        r = _requests[token];
        require(r.readyAt != 0, 'NO_REQUEST');
        require(block.timestamp >= r.readyAt, 'TOO_EARLY');
        delete _requests[token];
        uint256 n = _pendingTokens.length;
        for (uint256 i; i < n; i++) {
            if (_pendingTokens[i] == token) {
                _pendingTokens[i] = _pendingTokens[n - 1];
                _pendingTokens.pop();
                break;
            }
        }
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    /// @notice Value in `usd` of the KBD staked by `account`, at the KBD/USD TWAP
    function stakeValueUsd(address account) public view returns (uint256) {
        uint256 staked = vault.stakedOf(account);
        if (staked == 0) return 0;
        (int24 tick, ) = OracleLibrary.consult(usdPool(), TWAP_WINDOW);
        return OracleLibrary.getQuoteAtTick(tick, uint128(staked), kbd, usd);
    }

    /// @notice KBD/USD pool used to value stakes (it may be created after this contract)
    function usdPool() public view returns (address pool) {
        pool = factory.getPool(kbd, usd, usdPoolFee);
        require(pool != address(0), 'NO_USD_POOL');
    }

    /// @notice True when `account` has at least US$ 200 of staked KBD
    function isEligible(address account) public view returns (bool) {
        return stakeValueUsd(account) >= minStakeUsd;
    }

    /// @notice Tokens that are converted into KBD
    function convertTokens() external view returns (address[] memory) {
        return _convertTokens;
    }

    /// @notice KBD pool used to convert `token` (address(0) if the token is not converted or the pool does not exist)
    function kbdPool(address token) public view returns (address) {
        if (!isConvertible[token]) return address(0);
        return factory.getPool(token, kbd, convertFee[token]);
    }

    // ------------------------------------------------------------------
    // Conversion
    // ------------------------------------------------------------------

    /// @dev Sells the whole balance of `token` for KBD, never more than 0.5% away from the TWAP.
    ///      If the price is already outside the band, or there is no KBD pool, the token waits for a later run.
    function _convert(address token) private {
        uint256 amount = IERC20(token).balanceOf(address(this));
        if (amount == 0 || amount > uint256(type(int256).max)) return;
        address poolAddr = kbdPool(token);
        if (poolAddr == address(0)) return;
        bool zeroForOne = token < kbd; // selling token0 moves the price (and tick) down
        (bool ok, uint160 limit) = _priceLimit(poolAddr, zeroForOne);
        if (!ok) return;

        uint256 kbdBefore = IERC20(kbd).balanceOf(address(this));
        IUniswapV3Pool(poolAddr).swap(address(this), zeroForOne, int256(amount), limit, abi.encode(token, poolAddr));
        emit Converted(token, poolAddr, amount - IERC20(token).balanceOf(address(this)), IERC20(kbd).balanceOf(address(this)) - kbdBefore);
    }

    /// @dev Price limit 0.5% away from the 30-minute TWAP, in the direction of the sale.
    ///      ok = false when the pool has no liquidity, no price history yet, or the price is already outside the band.
    function _priceLimit(address poolAddr, bool zeroForOne) private view returns (bool ok, uint160 limit) {
        IUniswapV3Pool pool = IUniswapV3Pool(poolAddr);
        if (pool.liquidity() == 0) return (false, 0);
        (bool hasTwap, int24 twapTick) = _twapTick(poolAddr);
        if (!hasTwap) return (false, 0); // not enough price history yet: try again in a later run
        int24 limitTick = zeroForOne ? twapTick - MAX_TWAP_DEVIATION_TICKS : twapTick + MAX_TWAP_DEVIATION_TICKS;
        if (limitTick < TickMath.MIN_TICK + 1) limitTick = TickMath.MIN_TICK + 1;
        if (limitTick > TickMath.MAX_TICK - 1) limitTick = TickMath.MAX_TICK - 1;
        limit = TickMath.getSqrtRatioAtTick(limitTick);
        (uint160 current, , , , , , ) = pool.slot0();
        ok = zeroForOne ? current > limit : current < limit;
    }

    /// @dev 30-minute average tick of `pool`; ok = false when the pool cannot answer (e.g. not enough history)
    function _twapTick(address pool) private view returns (bool ok, int24 tick) {
        uint32[] memory secondsAgos = new uint32[](2);
        secondsAgos[0] = TWAP_WINDOW;
        try IUniswapV3Pool(pool).observe(secondsAgos) returns (int56[] memory tickCumulatives, uint160[] memory) {
            int56 delta = tickCumulatives[1] - tickCumulatives[0];
            tick = int24(delta / int56(TWAP_WINDOW));
            if (delta < 0 && (delta % int56(TWAP_WINDOW) != 0)) tick--;
            ok = true;
        } catch {
            ok = false;
        }
    }

    /// @inheritdoc IUniswapV3SwapCallback
    function uniswapV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external override {
        (address token, address poolAddr) = abi.decode(data, (address, address));
        require(msg.sender == poolAddr, 'BAD_CALLER');
        IUniswapV3Pool pool = IUniswapV3Pool(poolAddr);
        require(factory.getPool(pool.token0(), pool.token1(), pool.fee()) == poolAddr, 'NOT_POOL');
        uint256 owed = uint256(amount0Delta > 0 ? amount0Delta : amount1Delta);
        IERC20(token).safeTransfer(msg.sender, owed);
    }
}
