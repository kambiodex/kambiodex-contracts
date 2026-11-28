// Verifies the source code of every deployed contract on BscScan (Etherscan V2 API key in .env).
//
//   npx hardhat run scripts/05-verify.js --network bscTestnet

const { run, ethers } = require("hardhat");
const { load } = require("./lib");
const { TEST_TOKENS } = require("./config");

async function verify(label, address, constructorArguments = [], libraries) {
  try {
    await run("verify:verify", { address, constructorArguments, ...(libraries ? { libraries } : {}) });
    console.log(`✓ ${label}`);
  } catch (e) {
    const msg = e.message || String(e);
    console.log(`${/already verified/i.test(msg) ? "✓" : "✗"} ${label}: ${msg.split("\n")[0]}`);
  }
}

async function main() {
  const d = load();
  const c = d.contracts;
  await verify("KambiodexV3Factory", c.factory);
  await verify("KambiodexNFTDescriptor", c.nftDescriptorLibrary);
  await verify("KambiodexPositionDescriptor", c.positionDescriptor,
    [d.tokens.WBNB, ethers.encodeBytes32String("BNB")], { KambiodexNFTDescriptor: c.nftDescriptorLibrary });
  await verify("KambiodexPositionManager", c.positionManager, [c.factory, d.tokens.WBNB, c.positionDescriptor]);
  await verify("KambiodexSwapRouter", c.swapRouter, [c.factory, d.tokens.WBNB]);
  await verify("KambiodexQuoterV2", c.quoterV2, [c.factory, d.tokens.WBNB]);
  await verify("KambiodexTickLens", c.tickLens);
  await verify("KambiodexMulticall", c.multicall);
  await verify("KambiodexToken", c.kbd, [(d.launchWallet || process.env.LAUNCH_WALLET)]);
  await verify("KambiodexVault", c.vault, [c.kbd]);
  await verify("KambiodexCollector", c.collector, [c.factory, c.kbd, c.vault, d.tokens.USDT, 500, ethers.parseEther("200"), d.collectorTokens.map((s) => d.tokens[s])]);
  if (d.chainId !== 56) for (const t of TEST_TOKENS) await verify(`TestToken ${t.symbol}`, d.tokens[t.symbol], [t.name, t.symbol, 18]);
  // pools are created by the factory with CREATE2; BscScan matches them automatically once one pool is verified
  const first = Object.values(d.pools)[0];
  if (first) await verify("KambiodexV3Pool (first pool)", first.pool);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
