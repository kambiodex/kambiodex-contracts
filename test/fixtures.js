const { ethers } = require("hardhat");

const E = (n) => ethers.parseEther(String(n));
const Q96 = 2n ** 96n;

function sqrtBigInt(n) {
  if (n < 2n) return n;
  let x = n, y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + n / x) / 2n; }
  return x;
}

/// sqrtPriceX96 for "1 token0 = price token1" (both 18 decimals), price given as a ratio num/den
function encodeSqrtPrice(num, den) {
  return sqrtBigInt((num * Q96 * Q96) / den);
}

const FEE = { LOWEST: 100, LOW: 500, MEDIUM: 3000, HIGH: 10000 };
const SPACING = { 100: 1, 500: 10, 3000: 60, 10000: 200 };
const minTick = (s) => Math.ceil(-887272 / s) * s;
const maxTick = (s) => Math.floor(887272 / s) * s;

async function deployDex() {
  const [deployer, alice, bob, collector] = await ethers.getSigners();
  const weth = await (await ethers.getContractFactory("WETH9")).deploy();
  const factory = await (await ethers.getContractFactory("KambiodexV3Factory")).deploy();
  const nftDescLib = await (await ethers.getContractFactory("KambiodexNFTDescriptor")).deploy();
  const Descriptor = await ethers.getContractFactory("KambiodexPositionDescriptor", {
    libraries: { KambiodexNFTDescriptor: await nftDescLib.getAddress() },
  });
  const descriptor = await Descriptor.deploy(await weth.getAddress(), ethers.encodeBytes32String("BNB"));
  const npm = await (await ethers.getContractFactory("KambiodexPositionManager")).deploy(
    await factory.getAddress(), await weth.getAddress(), await descriptor.getAddress()
  );
  const router = await (await ethers.getContractFactory("KambiodexSwapRouter")).deploy(
    await factory.getAddress(), await weth.getAddress()
  );
  const quoter = await (await ethers.getContractFactory("KambiodexQuoterV2")).deploy(
    await factory.getAddress(), await weth.getAddress()
  );
  const kbd = await (await ethers.getContractFactory("KambiodexToken")).deploy(deployer.address);
  const usdt = await (await ethers.getContractFactory("TestToken")).deploy("Tether USD", "USDT", 18);
  for (const s of [deployer, alice, bob]) {
    await usdt.mint(s.address, E(10_000_000));
    for (const c of [npm, router]) {
      await kbd.connect(s).approve(await c.getAddress(), ethers.MaxUint256);
      await usdt.connect(s).approve(await c.getAddress(), ethers.MaxUint256);
    }
  }
  await kbd.transfer(alice.address, E(1_000_000));
  await kbd.transfer(bob.address, E(1_000_000));
  return { deployer, alice, bob, collector, weth, factory, descriptor, npm, router, quoter, kbd, usdt };
}

/// Creates the KBD/USDT pool at 1 KBD = 0.10 USDT and adds a full-range position
async function createKbdUsdtPool(d, fee = FEE.LOW, kbdAmount = E(1_000_000)) {
  const kbdAddr = await d.kbd.getAddress();
  const usdtAddr = await d.usdt.getAddress();
  const kbdIs0 = kbdAddr.toLowerCase() < usdtAddr.toLowerCase();
  const [token0, token1] = kbdIs0 ? [kbdAddr, usdtAddr] : [usdtAddr, kbdAddr];
  // price = token1 per token0
  const sqrtPrice = kbdIs0 ? encodeSqrtPrice(1n, 10n) : encodeSqrtPrice(10n, 1n);
  await d.npm.createAndInitializePoolIfNecessary(token0, token1, fee, sqrtPrice);
  const usdtAmount = kbdAmount / 10n;
  const [a0, a1] = kbdIs0 ? [kbdAmount, usdtAmount] : [usdtAmount, kbdAmount];
  const s = SPACING[fee];
  await d.npm.mint({
    token0, token1, fee, tickLower: minTick(s), tickUpper: maxTick(s),
    amount0Desired: a0, amount1Desired: a1, amount0Min: 0, amount1Min: 0,
    recipient: d.deployer.address, deadline: 2n ** 40n,
  });
  const pool = await ethers.getContractAt("KambiodexV3Pool", await d.factory.getPool(token0, token1, fee));
  return { pool, token0, token1, kbdIs0 };
}

module.exports = { E, FEE, SPACING, minTick, maxTick, encodeSqrtPrice, deployDex, createKbdUsdtPool };
