# KAMBIODEX — BNB Chain contracts

Smart contracts of [KAMBIODEX](https://www.kambiodex.com), a decentralized exchange on BNB Chain.
Swap tokens straight from your own wallet, earn fees by providing liquidity, and stake KBD in the Vault to share the protocol fees.

- Website: https://www.kambiodex.com
- X: https://x.com/KAMBIODEX
- Discord: https://discord.gg/66hyQbnVD

## Mainnet deployment (BNB Smart Chain, chainId 56)

| Contract | Address |
|---|---|
| KBD token (KAMBIODEX) | [`0x554994613d2C311F178Cf864F8121c7B61994853`](https://bscscan.com/address/0x554994613d2C311F178Cf864F8121c7B61994853) |
| KambiodexV3Factory | [`0xADc7c6b43B830a368c187D4158a62bb4ca04DC36`](https://bscscan.com/address/0xADc7c6b43B830a368c187D4158a62bb4ca04DC36) |
| KambiodexSwapRouter | [`0x2A40F38d2b88E42448e4CF5f545ae6c99267Cc3e`](https://bscscan.com/address/0x2A40F38d2b88E42448e4CF5f545ae6c99267Cc3e) |
| KambiodexPositionManager (KAMBIODEX Positions NFT) | [`0x23f0c65C040590383cDBf70bc289343A40387704`](https://bscscan.com/address/0x23f0c65C040590383cDBf70bc289343A40387704) |
| KambiodexPositionDescriptor | [`0x9daAD790B45C21eCDB3532415483E5B41A0b91bc`](https://bscscan.com/address/0x9daAD790B45C21eCDB3532415483E5B41A0b91bc) |
| KambiodexNFTDescriptor (library) | [`0xD5964185BB91D86C1f541b88F0Fc4592D568347e`](https://bscscan.com/address/0xD5964185BB91D86C1f541b88F0Fc4592D568347e) |
| KambiodexQuoterV2 | [`0xb63154b3BD91aCa4FeC167D8e35eeACB2ffC2d40`](https://bscscan.com/address/0xb63154b3BD91aCa4FeC167D8e35eeACB2ffC2d40) |
| KambiodexTickLens | [`0x7Cd20C27a71413bE2Fff6FbAcB1C3D08bD6892d6`](https://bscscan.com/address/0x7Cd20C27a71413bE2Fff6FbAcB1C3D08bD6892d6) |
| KambiodexMulticall | [`0x3A543f9FcB3949e2c7F9964F97B36c937bd1D0e0`](https://bscscan.com/address/0x3A543f9FcB3949e2c7F9964F97B36c937bd1D0e0) |
| KambiodexVault (staking) | [`0xFa149bfDdb1657521e72Ba67231DEC3A303A928a`](https://bscscan.com/address/0xFa149bfDdb1657521e72Ba67231DEC3A303A928a) |
| KambiodexCollector (Factory owner, locked) | [`0xE2994dDAd61A7411De5268E883E999A84cFB8835`](https://bscscan.com/address/0xE2994dDAd61A7411De5268E883E999A84cFB8835) |

All addresses are also in [`deployments/bsc.json`](deployments/bsc.json). Always check a token address on this page or on the website before you trade.

## Contracts

| Contract | Path | Purpose |
|---|---|---|
| `KambiodexToken` | `contracts/KambiodexToken.sol` | KBD token: fixed supply of 100,000,000, no owner/admin, no mint, burnable, EIP-2612 permit |
| `KambiodexVault` | `contracts/KambiodexVault.sol` | KBD-only staking: one non-transferable NFT per deposit, 7-day lock, pro-rata KBD rewards, claim all in one transaction |
| `KambiodexV3Factory` / `KambiodexV3Pool` | `contracts/v3-core/` | Uniswap V3 core fork (see changes below) |
| `KambiodexPositionManager`, `KambiodexSwapRouter`, `QuoterV2`, `TickLens`, … | `contracts/v3-periphery/` | Uniswap V3 periphery fork |
| `KambiodexCollector` | `contracts/collector/KambiodexCollector.sol` | Factory owner: collects the protocol share, converts it into KBD and splits 1% caller / 0.5% burn / 98.5% Vault |

## How fees work

- Swap fee tiers: 0.01%, 0.05%, 0.3% and 1%.
- Liquidity providers keep 5/6 of every swap fee. The other 1/6 is the protocol share, fixed in the pool code.
- The Collector turns the protocol share into KBD: 98.5% goes to the Vault (stakers), 0.5% is burned and 1% pays whoever runs it.
- Nobody can change the fee tiers or the protocol share after deployment: the Factory owner is the Collector contract and `setOwner` is locked.

## Changes to Uniswap V3

Upstream: Uniswap/v3-core @ 5ea68a7 and Uniswap/v3-periphery @ 24ccf01 (BUSL-1.1, converted to GPL-2.0-or-later on 2023-04-01).

- Factory: fee tiers 0.01% (tick 1), 0.05% (10), 0.3% (60) and 1% (200) are set in the constructor; `enableFeeAmount` always reverts; `setOwner` works once (deployer → Collector) and is then locked.
- Pool: the protocol share is fixed at 1/6 of swap and flash fees for both tokens from `initialize`; `setFeeProtocol` always reverts.
- `PoolAddress.POOL_INIT_CODE_HASH` updated to the KAMBIODEX pool bytecode.
- Position NFT renamed to "KAMBIODEX Positions NFT" (`KBDX-POS`); NFT description text rebranded.

## Collector

- Anyone with at least US$ 200 of staked KBD (valued at the 30-minute TWAP of the KBD/USDT 0.05% pool) can call `run(pools)` and pays the gas.
- Each non-KBD token is sold for KBD in its most liquid KBD pool, never more than ~0.5% (50 ticks) away from that pool's 30-minute TWAP. What cannot be converted within the band waits for a later run.
- Pools need enough oracle history: call `increaseObservationCardinalityNext` on each KBD pool right after creating it (e.g. 100–300).

## Deployment order

1. Core + periphery (Factory, NFTDescriptor library, PositionDescriptor, PositionManager, SwapRouter, QuoterV2, TickLens)
2. `KambiodexToken(recipient)`
3. `KambiodexVault(kbd)`
4. `KambiodexCollector(factory, kbd, vault, USDT, 500, 200e18)`
5. `factory.setOwner(collector)` (one time only)

| Script | What it does |
|---|---|
| `scripts/01-deploy.js` | DEX core + periphery, KBD, Vault, Collector, `factory.setOwner(collector)` (test tokens on testnet) |
| `scripts/02-create-pools.js` | KBD pools at 0.05% with oracle history (200 slots) and initial liquidity |
| `scripts/03-stake.js` | Stakes KBD in the Vault |
| `scripts/04-check.js` | Read-only report: factory owner, fee tiers, pool prices, Vault, Collector eligibility |
| `scripts/05-verify.js` | Source verification on BscScan |
| `scripts/06-run-collector.js` | Runs the Collector on the KBD pools |

## Build and test

```bash
npm install --legacy-peer-deps
npx hardhat compile
npx hardhat test
```

To deploy, copy `.env.example` to `.env` and fill in your own values. Never commit `.env` files.

## Security

These contracts are provided as is. Use them at your own risk and never trade more than you can afford to lose.
If you find a vulnerability, please report it privately to kambiodex@kambiodex.com instead of opening a public issue.

## License

GPL-2.0-or-later (see [LICENSE](LICENSE)). The Uniswap V3 parts keep their original copyright notices.
