require("dotenv").config();
// Mainnet secrets live in a SEPARATE file (.env.mainnet) and are never mixed with the testnet .env
const mainnetEnv = require("fs").existsSync(".env.mainnet") ? require("dotenv").parse(require("fs").readFileSync(".env.mainnet")) : {};
require("@nomicfoundation/hardhat-chai-matchers");
require("@nomicfoundation/hardhat-verify");
require("@nomicfoundation/hardhat-ethers");
const fs = require("fs");
const path = require("path");
const { subtask } = require("hardhat/config");
const { TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD } = require("hardhat/builtin-tasks/task-names");

// Use the solc-js compilers from node_modules (no network download needed).
const LOCAL_SOLC = {
  "0.8.24": { pkg: "solc", long: "0.8.24+commit.e11b9ed9" },
  "0.7.6": { pkg: "solc-076", long: "0.7.6+commit.7338295f" },
};
subtask(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD, async (args, hre, runSuper) => {
  const local = LOCAL_SOLC[args.solcVersion];
  if (!local) return runSuper();
  return {
    compilerPath: require.resolve(`${local.pkg}/soljson.js`),
    isSolcJs: true,
    version: args.solcVersion,
    longVersion: local.long,
  };
});

// Uniswap V3 fork (core + periphery) is compiled with solc 0.7.6, as upstream.
const v076 = (runs) => ({
  version: "0.7.6",
  settings: { optimizer: { enabled: true, runs }, metadata: { bytecodeHash: "none" } },
});
const overrides = {};
function walk(dir) {
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isDirectory()) walk(p);
    else if (p.endsWith(".sol")) overrides[p.split(path.sep).join("/")] = v076(1_000_000);
  }
}
walk("contracts/v3-core");
walk("contracts/v3-periphery");
walk("contracts/collector");
for (const f of ["@uniswap/lib/contracts/libraries/SafeERC20Namer.sol", "@uniswap/lib/contracts/libraries/AddressStringUtil.sol", "base64-sol/base64.sol"])
  overrides[f] = v076(1_000_000);
overrides["contracts/v3-core/KambiodexV3Factory.sol"] = v076(800);
overrides["contracts/v3-core/KambiodexV3Pool.sol"] = v076(800);
overrides["contracts/v3-core/KambiodexV3PoolDeployer.sol"] = v076(800);
overrides["contracts/v3-periphery/KambiodexPositionManager.sol"] = v076(2000);
overrides["contracts/v3-periphery/KambiodexPositionDescriptor.sol"] = v076(1000);
overrides["contracts/v3-periphery/libraries/KambiodexNFTDescriptor.sol"] = v076(1000);
overrides["contracts/v3-periphery/libraries/NFTSVG.sol"] = v076(1000);

const accounts = process.env.PRIVATE_KEY ? [process.env.PRIVATE_KEY] : [];

module.exports = {
  networks: {
    bscTestnet: {
      url: process.env.BSC_TESTNET_RPC || "https://data-seed-prebsc-1-s1.bnbchain.org:8545",
      chainId: 97,
      // legacy gas price (0.2 gwei); the testnet rejects tips below 0.1 gwei
      gasPrice: Math.round(Number(process.env.GAS_PRICE_GWEI || 0.2) * 1e9),
      accounts,
    },
    // rehearsal on a local copy of mainnet: in one terminal  $env:FORK="1"; npx hardhat node
    // and in another one  npx hardhat run scripts/01-deploy.js --network bscFork
    ...(process.env.FORK === "1" ? { hardhat: { chainId: 56, hardfork: "cancun", chains: { 56: { hardforkHistory: { cancun: 0 } } }, forking: { url: mainnetEnv.BSC_MAINNET_RPC || "https://bsc-dataseed.bnbchain.org" } } } : {}),
    bscFork: { url: "http://127.0.0.1:8545", chainId: 56, timeout: 600000 },
    // BNB Smart Chain mainnet — deploy wallet 0xbc06…C33c, key and NodeReal RPC only in .env.mainnet
    bsc: {
      url: mainnetEnv.BSC_MAINNET_RPC || "https://bsc-dataseed.bnbchain.org",
      chainId: 56,
      gasPrice: Math.round(Number(mainnetEnv.GAS_PRICE_GWEI || 0.1) * 1e9),
      accounts: mainnetEnv.MAINNET_PRIVATE_KEY ? [mainnetEnv.MAINNET_PRIVATE_KEY] : [],
    },
  },
  // BscScan verification through the Etherscan V2 API (one key for all chains)
  etherscan: { apiKey: process.env.ETHERSCAN_API_KEY || "" },
  sourcify: { enabled: false },
  solidity: {
    compilers: [
      { version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "paris" } },
      v076(1_000_000),
    ],
    overrides,
  },
};
