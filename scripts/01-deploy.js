// Deploys KAMBIODEX in the agreed order:
//   DEX core + periphery → KBD → Vault → Collector → factory owner = Collector (one time, locked)
// On test networks it also deploys the test tokens (USDT, USDC, ETH, BTCB, AAVE) and mints them to the launch wallet.
//
//   npx hardhat run scripts/01-deploy.js --network bscTestnet

const { ethers, network } = require("hardhat");
const C = require("./config");
const { NETWORKS, TEST_TOKENS } = C;
// the only tokens the Collector ever sells (each one through its official 0.05% KBD pool)
const CONVERT_LIST = ["USDT", "USDC", "WBNB", "ETH", "BTCB", "AAVE"];
const { save, waitTx, sqrtPriceX96, priceToTick, retry } = require("./lib");

async function deploy(name, args = [], opts = {}) {
  const f = await ethers.getContractFactory(name, opts);
  const c = await f.deploy(...args);
  await c.waitForDeployment();
  const address = await c.getAddress();
  console.log(`  ✓ ${name} ${address}`);
  return c;
}

async function main() {
  const net = NETWORKS[network.name];
  if (!net) throw new Error(`Network ${network.name} is not configured in scripts/config.js`);
  const [deployer] = await ethers.getSigners();
  if (net.deployer && deployer.address !== ethers.getAddress(net.deployer)) {
    throw new Error(`Wrong deploy wallet: ${deployer.address} (expected ${net.deployer}) — check .env.mainnet`);
  }
  const launchWallet = ethers.getAddress(net.launchWallet || process.env.LAUNCH_WALLET || deployer.address);
  if (!net.testTokens && !net.launchWallet) throw new Error("Mainnet needs LAUNCH_WALLET (the hardware wallet that receives the KBD)");
  if (!net.testTokens && launchWallet === deployer.address) throw new Error("On mainnet the KBD must go to the Trezor, not to the deploy wallet");
  if (net.createPools) {
    const ageH = (Date.now() - Date.parse(C.PRICES_AT)) / 3.6e6;
    if (!(ageH >= 0 && ageH < 6)) throw new Error(`Coin prices in scripts/config.js are from ${C.PRICES_AT} (${ageH.toFixed(1)} h ago): update them and PRICES_AT`);
    console.log(`Coin prices from ${C.PRICES_AT} (${ageH.toFixed(1)} h ago): ` + C.POOLS.map((p) => `${p.symbol} ${p.priceUsd}`).join(" · "));
  }
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log(`Network ${network.name} · deployer ${deployer.address} · ${ethers.formatEther(balance)} BNB`);
  console.log(`Launch wallet (receives 100,000,000 KBD): ${launchWallet}\n`);

  // WBNB: official one on BNB Chain, a local copy on the in-process network
  let wbnb = net.wbnb;
  if (wbnb) {
    const w = await ethers.getContractAt("WETH9", wbnb);
    const symbol = await w.symbol();
    if (symbol !== "WBNB") throw new Error(`Unexpected token at ${wbnb}: ${symbol}`);
    console.log(`  · WBNB ${wbnb}`);
  } else {
    wbnb = await (await deploy("WETH9")).getAddress();
  }

  console.log("\n1) DEX (Uniswap V3 fork)");
  const factory = await deploy("KambiodexV3Factory");
  const nftDescriptorLib = await deploy("KambiodexNFTDescriptor");
  const descriptor = await deploy(
    "KambiodexPositionDescriptor",
    [wbnb, ethers.encodeBytes32String("BNB")],
    { libraries: { KambiodexNFTDescriptor: await nftDescriptorLib.getAddress() } }
  );
  const positionManager = await deploy("KambiodexPositionManager", [
    await factory.getAddress(), wbnb, await descriptor.getAddress(),
  ]);
  const swapRouter = await deploy("KambiodexSwapRouter", [await factory.getAddress(), wbnb]);
  const quoterV2 = await deploy("KambiodexQuoterV2", [await factory.getAddress(), wbnb]);
  const tickLens = await deploy("KambiodexTickLens");
  const multicall = await deploy("KambiodexMulticall");

  console.log("\n2) KBD token");
  const kbd = await deploy("KambiodexToken", [launchWallet]);

  // test tokens first: the Collector needs the USDT address
  const tokens = {};
  if (net.testTokens) {
    console.log("\n   Test tokens");
    for (const t of TEST_TOKENS) {
      const c = await deploy("TestToken", [t.name, t.symbol, 18]);
      tokens[t.symbol] = await c.getAddress();
      await waitTx(`mint 10,000,000 ${t.symbol} to the launch wallet`, c.mint(launchWallet, ethers.parseEther("10000000")));
    }
  } else {
    console.log("\n   Official BNB Chain tokens");
    for (const [sym, addr] of Object.entries(net.tokens)) {
      const t = await ethers.getContractAt("TestToken", addr);
      const [s, dec] = [await t.symbol(), Number(await t.decimals())];
      if (s !== sym || dec !== 18) throw new Error(`Unexpected token at ${addr}: ${s} with ${dec} decimals (expected ${sym}, 18)`);
      tokens[sym] = addr;
      console.log(`  · ${sym} ${addr}`);
    }
  }
  tokens.WBNB = wbnb;

  console.log("\n3) Vault");
  const vault = await deploy("KambiodexVault", [await kbd.getAddress()]);

  console.log("\n4) Collector");
  const collector = await deploy("KambiodexCollector", [
    await factory.getAddress(), await kbd.getAddress(), await vault.getAddress(),
    tokens.USDT, 500, ethers.parseEther("200"),
    CONVERT_LIST.map((sym) => tokens[sym]),
  ]);

  console.log("\n5) Factory owner → Collector (one time, then locked)");
  await waitTx("setOwner", factory.setOwner(await collector.getAddress()));
  if ((await factory.owner()) !== (await collector.getAddress()) || !(await factory.ownerLocked())) {
    throw new Error("Factory owner was not handed to the Collector");
  }

  const data = {
    network: network.name,
    chainId: Number((await ethers.provider.getNetwork()).chainId),
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    launchWallet,
    contracts: {
      factory: await factory.getAddress(),
      nftDescriptorLibrary: await nftDescriptorLib.getAddress(),
      positionDescriptor: await descriptor.getAddress(),
      positionManager: await positionManager.getAddress(),
      swapRouter: await swapRouter.getAddress(),
      quoterV2: await quoterV2.getAddress(),
      tickLens: await tickLens.getAddress(),
      multicall: await multicall.getAddress(),
      kbd: await kbd.getAddress(),
      vault: await vault.getAddress(),
      collector: await collector.getAddress(),
    },
    collectorTokens: CONVERT_LIST,
    tokens,
    pools: {},
  };
  save(data);

  if (net.createPools) {
    console.log("\n6) The 6 KBD pools at 0.05%, KBD = US$ 0.10, oracle history " + C.OBSERVATION_CARDINALITY);
    const kbdAddr = await kbd.getAddress();
    for (const p of C.POOLS) {
      const x = tokens[p.symbol];
      const kbdIs0 = BigInt(kbdAddr) < BigInt(x);
      const [token0, token1] = kbdIs0 ? [kbdAddr, x] : [x, kbdAddr];
      const price = kbdIs0 ? C.KBD_PRICE_USD / p.priceUsd : p.priceUsd / C.KBD_PRICE_USD; // token1 per token0
      // create + initialize in ONE transaction, so nobody can slip a different starting price in between
      await waitTx(`KBD/${p.symbol}: create at US$ ${p.priceUsd} per ${p.symbol}`,
        positionManager.createAndInitializePoolIfNecessary(token0, token1, C.POOL_FEE, sqrtPriceX96(price)));
      const poolAddr = await retry("getPool", () => factory.getPool(token0, token1, C.POOL_FEE), (a) => a !== ethers.ZeroAddress);
      const pool = await ethers.getContractAt("KambiodexV3Pool", poolAddr);
      const tick = Number((await retry("slot0", () => pool.slot0(), (s0) => s0.sqrtPriceX96 > 0n)).tick);
      if (Math.abs(tick - priceToTick(price)) > 5) throw new Error(`KBD/${p.symbol} started at another price (tick ${tick}): stop and check`);
      await waitTx(`KBD/${p.symbol}: oracle history ${C.OBSERVATION_CARDINALITY}`, pool.increaseObservationCardinalityNext(C.OBSERVATION_CARDINALITY));
      data.pools[`KBD/${p.symbol}`] = { pool: poolAddr, kbdIsToken0: kbdIs0, priceUsdAtCreation: p.priceUsd };
      save(data);
    }
  }

  const kbdBal = await kbd.balanceOf(launchWallet);
  console.log(`\nKBD in the launch wallet: ${ethers.formatEther(kbdBal)} · deployer KBD: ${ethers.formatEther(await kbd.balanceOf(deployer.address === launchWallet ? ethers.ZeroAddress : deployer.address))}`);
  console.log(`Saved deployments/${network.name}.json`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
