// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";

/// @title KAMBIODEX (KBD)
/// @notice Fixed-supply BEP-20 token of the KAMBIODEX exchange on BNB Chain.
/// @dev The whole supply is minted once, at deployment, to `recipient`.
///      There is no owner, no further minting, no transfer tax, no pause and no blacklist.
///      Any holder can burn its own tokens (or tokens it was approved to spend),
///      which permanently reduces `totalSupply`. EIP-2612 `permit` is supported.
contract KambiodexToken is ERC20, ERC20Burnable, ERC20Permit {
    /// @notice Initial (and maximum) supply: 100,000,000 KBD with 18 decimals.
    uint256 public constant INITIAL_SUPPLY = 100_000_000 ether;

    error ZeroAddress();

    /// @param recipient Wallet that receives the whole initial supply.
    constructor(address recipient) ERC20("KAMBIODEX", "KBD") ERC20Permit("KAMBIODEX") {
        if (recipient == address(0)) revert ZeroAddress();
        _mint(recipient, INITIAL_SUPPLY);
    }
}
