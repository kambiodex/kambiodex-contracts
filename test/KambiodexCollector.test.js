const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { E, FEE, SPACING, minTick, maxTick, encodeSqrtPrice, deployDex } = require("./fixtures");

const MAX = 2n ** 128n - 1n;
const DEADLINE = 2n ** 40n;

/// Creates a pool where 1 `a` = num/den `b` and adds full-range liquidity (`amountA` of a)
async function createPool(d, a, b, num, den, amountA, fee = FEE.LOW) {
  const aAddr = await a.getAddress();
  const bAddr = await b.getAddress();
  const aIs0 = aAddr.toLowerCase() < bAddr.toLowerCase();
  const [t0, t1] = aIs0 ? [aAddr, bAddr] : [bAddr, aAddr];
  const sqrt = aIs0 ? encodeSqrtPrice(num, den) : encodeSqrtPrice(den, num);
  await d.npm.createAndInitializePoolIfNecessary(t0, t1, fee, sqrt);
  const amountB = (amountA * num) / den;
  const [a0, a1] = aIs0 ? [amountA, amountB] : [amountB, amountA];
  const s = SPACING[fee];
  await d.npm.mint({
    token0: t0, token1: t1, fee, tickLower: minTick(s), tickUpper: maxTick(s),
    amount0Desired: a0, amount1Desired: a1, amount0Min: 0, amount1Min: 0,
    recipient: d.deployer.address, deadline: DEADLINE,
  });
  const pool = await ethers.getContractAt("KambiodexV3Pool", await d.factory.getPool(t0, t1, fee));
  await pool.increaseObservationCardinalityNext(100);
  return pool;
}

async function swap(d, signer, tokenIn, tokenOut, amountIn, fee = FEE.LOW) {
  return d.router.connect(signer).exactInputSingle({
    tokenIn: await tokenIn.getAddress(), tokenOut: await tokenOut.getAddress(), fee,
    recipient: signer.address, deadline: DEADLINE, amountIn, amountOutMinimum: 0, sqrtPriceLimitX96: 0,
  });
}

async function setup() {
  const d = await deployDex();
  const eth = await (await ethers.getContractFactory("TestToken")).deploy("Ethereum Token", "ETH", 18);
  for (const s of [d.deployer, d.alice, d.bob]) {
    await eth.mint(s.address, E(10_000));
    for (const c of [d.npm, d.router]) await eth.connect(s).approve(await c.getAddress(), ethers.MaxUint256);
  }
  // KBD = US$ 0.10, ETH = US$ 3,000 → 1 ETH = 30,000 KBD
  const kbdUsdt = await createPool(d, d.kbd, d.usdt, 1n, 10n, E(10_000_000));
  const kbdEth = await createPool(d, eth, d.kbd, 30_000n, 1n, E(300));
  const usdtEth = await createPool(d, eth, d.usdt, 3_000n, 1n, E(300)); // pool without KBD

  const vault = await (await ethers.getContractFactory("KambiodexVault")).deploy(await d.kbd.getAddress());
  const collector = await (await ethers.getContractFactory("KambiodexCollector")).deploy(
    await d.factory.getAddress(), await d.kbd.getAddress(), await vault.getAddress(),
    await d.usdt.getAddress(), FEE.LOW, E(200), [await d.usdt.getAddress(), await eth.getAddress()]
  );
  await d.factory.setOwner(await collector.getAddress());

  // stakes: deployer US$ 300 (eligible), alice US$ 100 (not eligible)
  const v = await vault.getAddress();
  await d.kbd.approve(v, ethers.MaxUint256);
  await d.kbd.connect(d.alice).approve(v, ethers.MaxUint256);
  await vault.stake(E(3000));
  await vault.connect(d.alice).stake(E(1000));

  await time.increase(3600); // build TWAP history
  return { ...d, eth, kbdUsdt, kbdEth, usdtEth, vault, collector };
}

/// Round-trip trades: they create fees in both tokens without moving the price much
async function trade(d) {
  await swap(d, d.bob, d.usdt, d.kbd, E(50_000));
  await swap(d, d.bob, d.kbd, d.usdt, E(498_000));
  await swap(d, d.bob, d.eth, d.kbd, E(5));
  await swap(d, d.bob, d.kbd, d.eth, E(149_000));
  await swap(d, d.bob, d.eth, d.usdt, E(5));
  await swap(d, d.bob, d.usdt, d.eth, E(14_900));
  await time.increase(3600);
}

describe("KambiodexCollector", function () {
  it("values stakes at the KBD/USD TWAP and requires US$ 200 to run", async function () {
    const d = await setup();
    expect(await d.collector.stakeValueUsd(d.deployer.address)).to.be.closeTo(E(300), E("0.1"));
    expect(await d.collector.isEligible(d.deployer.address)).to.equal(true);
    expect(await d.collector.isEligible(d.alice.address)).to.equal(false);
    await expect(d.collector.connect(d.alice).run([await d.kbdUsdt.getAddress()])).to.be.revertedWith("STAKE_TOO_LOW");
    await expect(d.collector.connect(d.bob).run([await d.kbdUsdt.getAddress()])).to.be.revertedWith("STAKE_TOO_LOW");
  });

  it("rejects addresses that are not KAMBIODEX pools", async function () {
    const d = await setup();
    const fake = await (await ethers.getContractFactory("TestToken")).deploy("x", "x", 18);
    await expect(d.collector.run([await fake.getAddress()])).to.be.reverted;
  });

  it("collects the 1/6 share, converts it into KBD and splits 1% / 0.5% / 98.5%", async function () {
    const d = await setup();
    await trade(d);
    const pools = [await d.kbdUsdt.getAddress(), await d.kbdEth.getAddress(), await d.usdtEth.getAddress()];
    const supplyBefore = await d.kbd.totalSupply();
    const callerBefore = await d.kbd.balanceOf(d.deployer.address);

    const tx = await d.collector.run(pools);
    const rc = await tx.wait();
    const ev = rc.logs.map((l) => { try { return d.collector.interface.parseLog(l); } catch { return null; } })
      .find((e) => e && e.name === "Run");
    const [, total, callerReward, burned, toVault] = ev.args;

    // value check, 1/6 of the fees: USDT pool 4.17 USDT + 41.5 KBD, ETH pool 0.000417 ETH + 12.4 KBD,
    // USDT/ETH pool 0.000417 ETH + 1.24 USDT ≈ US$ 13.3 in total → ≈ 133 KBD at US$ 0.10
    expect(total).to.be.closeTo(E(133), E(2));
    expect(callerReward).to.equal((total * 100n) / 10000n);
    expect(burned).to.equal((total * 50n) / 10000n);
    expect(toVault).to.equal(total - callerReward - burned);

    expect(supplyBefore - (await d.kbd.totalSupply())).to.equal(burned);
    expect((await d.kbd.balanceOf(d.deployer.address)) - callerBefore).to.equal(callerReward);
    expect(await d.vault.totalRewardsReceived()).to.equal(toVault);
    // stakers share the Vault part pro rata (3,000 : 1,000)
    expect(await d.vault.pendingOf(d.deployer.address)).to.be.closeTo((toVault * 3n) / 4n, 2n);
    expect(await d.vault.pendingOf(d.alice.address)).to.be.closeTo(toVault / 4n, 2n);

    // nothing worth mentioning is left behind
    const c = await d.collector.getAddress();
    expect(await d.kbd.balanceOf(c)).to.equal(0);
    expect(await d.usdt.balanceOf(c)).to.be.lessThan(E("0.001"));
    expect(await d.eth.balanceOf(c)).to.be.lessThan(E("0.000001"));
  });

  it("does not buy KBD when the price was pushed above the TWAP band (anti-manipulation)", async function () {
    const d = await setup();
    await trade(d);
    // someone pumps KBD in the USDT pool right before the run
    await swap(d, d.bob, d.usdt, d.kbd, E(200_000));
    await d.collector.run([await d.kbdUsdt.getAddress()]);
    // the USDT part was collected but not converted: it waits for a later run
    expect(await d.usdt.balanceOf(await d.collector.getAddress())).to.be.greaterThan(E(8));
    // after the price returns and the TWAP settles, the next run converts it
    await swap(d, d.bob, d.kbd, d.usdt, E(1_650_000));
    await time.increase(3600);
    await d.collector.run([await d.kbdUsdt.getAddress()]);
    expect(await d.usdt.balanceOf(await d.collector.getAddress())).to.be.lessThan(E("0.01"));
  });

  it("a run with nothing to collect does not revert", async function () {
    const d = await setup();
    await expect(d.collector.run([await d.kbdUsdt.getAddress()])).to.emit(d.collector, "Run");
  });

  it("nobody can call the swap callback to drain the collector", async function () {
    const d = await setup();
    const data = ethers.AbiCoder.defaultAbiCoder().encode(
      ["address", "address"], [await d.usdt.getAddress(), await d.kbdUsdt.getAddress()]
    );
    await expect(d.collector.connect(d.bob).uniswapV3SwapCallback(1, 0, data)).to.be.revertedWith("BAD_CALLER");
  });
});
module.exports = { createPool, swap, setup, trade };
