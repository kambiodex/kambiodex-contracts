// Launch parameters — model "4b" (see the simulations document). Prices in US$ are only used to compute
// the initial pool prices and amounts: update them on launch day.
//
// Every pool is KBD/coin at 0.05% and starts at KBD = US$ 0.10:
//   layer 1  anchor: full range, 50 KBD + US$ 5 of the coin (never removed)
//   layer 2  wall:   KBD only, US$ 0.101 → 100,000 — ONLY in the USDT and USDC pools
//                    (a wall priced in a volatile coin would sell KBD below US$ 0.10 when that coin falls)
//   layer 3  concentrated: US$ `concUsd` of the coin + the KBD the range needs, around US$ 0.10
//            stables 0.099–0.101; volatiles 0.05–0.125 = the coin can move −20% … +100% vs the dollar
//            (with KBD held at US$ 0.10 by the stable pools) before the position leaves its range
// After the pools: STAKE_KBD goes to the Vault. Everything else (100,000,000 − anchors − layer 3 − stake)
// is split between the two walls, so the total is exactly 100,000,000 KBD.
//
// Two wallets on mainnet:
//   - launch wallet (Trezor): anchors, walls and the 500,000 KBD stake
//   - personal wallet: layer 3 (real money), added through the site. Before the walls the launch wallet
//     sends it PERSONAL_KBD — the KBD layer 3 needs at US$ 0.10 (2 × 14,851 + 4 × 2,523 ≈ 39,794),
//     plus a margin. Any KBD left over stays in the personal wallet.

const KBD_PRICE_USD = 0.1;
const TOTAL_KBD = 100_000_000;
const STAKE_KBD = 500_000;
const PERSONAL_KBD = 57_000; // sent to the personal wallet for layer 3 (networks with concBy: "personal")

// When the coin prices below were taken. On mainnet 01-deploy refuses to create the pools with prices older than 6 h.
const PRICES_AT = "2026-11-21T23:20:00-04:00"; // Trezor Suite quotes

const POOLS = [
  { symbol: "USDT", priceUsd: 1, wall: true, concUsd: 1_500, concLowUsd: 0.099, concHighUsd: 0.101 },
  { symbol: "USDC", priceUsd: 1, wall: true, concUsd: 1_500, concLowUsd: 0.099, concHighUsd: 0.101 },
  { symbol: "WBNB", priceUsd: 540.96, wall: false, concUsd: 700, concLowUsd: 0.1 / 2, concHighUsd: 0.1 / 0.8 },
  { symbol: "ETH", priceUsd: 1683.45, wall: false, concUsd: 700, concLowUsd: 0.1 / 2, concHighUsd: 0.1 / 0.8 },
  { symbol: "BTCB", priceUsd: 60082.61, wall: false, concUsd: 700, concLowUsd: 0.1 / 2, concHighUsd: 0.1 / 0.8 },
  { symbol: "AAVE", priceUsd: 97.24, wall: false, concUsd: 700, concLowUsd: 0.1 / 2, concHighUsd: 0.1 / 0.8 },
];

const POOL_FEE = 500; // 0.05%
const TICK_SPACING = 10;
const ANCHOR_KBD = 50; // layer 1: 50 KBD + US$ 5 of the paired coin
const ANCHOR_USD = 5;
const WALL_LOW_USD = 0.101; // layer 2 from US$ 0.101 ...
const WALL_HIGH_USD = 100_000; // ... to US$ 100,000 per KBD
const OBSERVATION_CARDINALITY = 200; // oracle history for the Collector TWAP

/// Per network: WBNB address, the scale of the coins in layer 3 (testnet BNB comes from a faucet) and who
/// adds layer 3: "launch" = 02-create-pools does it; "personal" = the personal wallet adds it through the
/// site, and 02-create-pools sends it PERSONAL_KBD first (personal wallet address: env PERSONAL_WALLET).
const NETWORKS = {
  bsc: { wbnb: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", concScale: 1, testTokens: false, concBy: "personal",
         launchWallet: process.env.LAUNCH_WALLET, // hardware wallet that receives the 100,000,000 KBD (set LAUNCH_WALLET in your environment)
         deployer: "0xbc06E8a2810CBfBF3284F3111a45c484aDD3C33c", // single-use deploy wallet
         createPools: true, // 01-deploy creates the 6 pools at KBD = US$ 0.10 + oracle, so nobody can create them first at another price
         tokens: { // official BNB Smart Chain tokens (all 18 decimals)
           USDT: "0x55d398326f99059fF775485246999027B3197955",
           USDC: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",
           ETH: "0x2170Ed0880ac9A755fd29B2688956BD959F933F8",
           BTCB: "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c",
           AAVE: "0xfb6115445Bff7b52FeB98650C87f44907E58f802",
         } },
  get bscFork() { return { ...this.bsc, deployer: null }; }, // rehearsal on a local copy of mainnet
  bscTestnet: { wbnb: "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd", concScale: 0.05, testTokens: true, concBy: "launch" },
  hardhat: { wbnb: null, concScale: 0.05, testTokens: true, concBy: "launch" },
  localhost: { wbnb: null, concScale: 0.05, testTokens: true, concBy: "launch" },
};

/// Test tokens deployed on testnet (stand-ins for the real BNB Chain tokens, all 18 decimals like on mainnet)
const TEST_TOKENS = [
  { symbol: "USDT", name: "Tether USD (KAMBIODEX test)" },
  { symbol: "USDC", name: "USD Coin (KAMBIODEX test)" },
  { symbol: "ETH", name: "Ethereum Token (KAMBIODEX test)" },
  { symbol: "BTCB", name: "BTCB Token (KAMBIODEX test)" },
  { symbol: "AAVE", name: "Aave Token (KAMBIODEX test)" },
];

module.exports = {
  KBD_PRICE_USD, TOTAL_KBD, STAKE_KBD, PERSONAL_KBD, PRICES_AT, POOLS, POOL_FEE, TICK_SPACING, ANCHOR_KBD, ANCHOR_USD, WALL_LOW_USD,
  WALL_HIGH_USD, OBSERVATION_CARDINALITY, NETWORKS, TEST_TOKENS,
};
