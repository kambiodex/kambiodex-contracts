// SPDX-License-Identifier: BUSL-1.1
pragma solidity =0.7.6;

import './interfaces/IUniswapV3Factory.sol';

import './KambiodexV3PoolDeployer.sol';
import './NoDelegateCall.sol';

import './KambiodexV3Pool.sol';

/// @title KAMBIODEX V3 factory (fork of the Uniswap V3 factory)
/// @notice Deploys pools. KAMBIODEX changes:
///  - the four fee tiers (0.01%, 0.05%, 0.3%, 1%) are fixed in the constructor; no tier can be added;
///  - every pool charges a fixed protocol share of 1/6 (see KambiodexV3Pool), which nobody can change;
///  - the owner can be set only once, to the Collector contract, and is then locked forever.
///    The owner's only remaining power is to collect the protocol share (collectProtocol on each pool).
contract KambiodexV3Factory is IUniswapV3Factory, KambiodexV3PoolDeployer, NoDelegateCall {
    /// @inheritdoc IUniswapV3Factory
    address public override owner;

    /// @notice True once the owner was handed to the Collector; after that it never changes
    bool public ownerLocked;

    /// @inheritdoc IUniswapV3Factory
    mapping(uint24 => int24) public override feeAmountTickSpacing;
    /// @inheritdoc IUniswapV3Factory
    mapping(address => mapping(address => mapping(uint24 => address))) public override getPool;

    constructor() {
        owner = msg.sender;
        emit OwnerChanged(address(0), msg.sender);

        feeAmountTickSpacing[100] = 1;
        emit FeeAmountEnabled(100, 1);
        feeAmountTickSpacing[500] = 10;
        emit FeeAmountEnabled(500, 10);
        feeAmountTickSpacing[3000] = 60;
        emit FeeAmountEnabled(3000, 60);
        feeAmountTickSpacing[10000] = 200;
        emit FeeAmountEnabled(10000, 200);
    }

    /// @inheritdoc IUniswapV3Factory
    function createPool(
        address tokenA,
        address tokenB,
        uint24 fee
    ) external override noDelegateCall returns (address pool) {
        require(tokenA != tokenB);
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        require(token0 != address(0));
        int24 tickSpacing = feeAmountTickSpacing[fee];
        require(tickSpacing != 0);
        require(getPool[token0][token1][fee] == address(0));
        pool = deploy(address(this), token0, token1, fee, tickSpacing);
        getPool[token0][token1][fee] = pool;
        // populate mapping in the reverse direction, deliberate choice to avoid the cost of comparing addresses
        getPool[token1][token0][fee] = pool;
        emit PoolCreated(token0, token1, fee, tickSpacing, pool);
    }

    /// @inheritdoc IUniswapV3Factory
    /// @dev KAMBIODEX: callable once, by the deployer, to hand the factory to the Collector contract
    function setOwner(address _owner) external override {
        require(msg.sender == owner && !ownerLocked && _owner != address(0));
        ownerLocked = true;
        emit OwnerChanged(owner, _owner);
        owner = _owner;
    }

    /// @inheritdoc IUniswapV3Factory
    /// @dev KAMBIODEX: fee tiers are fixed forever, so this function always reverts
    function enableFeeAmount(uint24, int24) public pure override {
        revert('FTL');
    }
}
