// Security review — proofs of concept. Each test shows a weakness found in the review.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { E, FEE, encodeSqrtPrice } = require("./fixtures");
const { setup, trade } = require("./KambiodexCollector.test.js");

const DEADLINE = 2n ** 40n;

/// attacker pool KBD/ETH in another fee tier, priced at 1 ETH = 1 KBD (real price: 1 ETH = 30,000 KBD),
/// with a narrow position so its in-range liquidity is larger than the official pool's
async function attackerPool(d, fee, cardinality) {
  const [, , , , attacker] = await ethers.getSigners();
  const ethA = await d.eth.getAddress(), kbdA = await d.kbd.getAddress();
  const ethIs0 = ethA.toLowerCase() < kbdA.toLowerCase();
  const [t0, t1] = ethIs0 ? [ethA, kbdA] : [kbdA, ethA];
  await d.npm.connect(attacker).createAndInitializePoolIfNecessary(t0, t1, fee, encodeSqrtPrice(1n, 1n));
  const pool = await ethers.getContractAt("KambiodexV3Pool", await d.factory.getPool(t0, t1, fee));
  if (cardinality) await pool.connect(attacker).increaseObservationCardinalityNext(cardinality);
  await d.eth.mint(attacker.address, E(1000));
  await d.kbd.connect(d.bob).transfer(attacker.address, E(1000));
  for (const tk of [d.eth, d.kbd]) await tk.connect(attacker).approve(await d.npm.getAddress(), ethers.MaxUint256);
  const sp = { 500: 10, 3000: 60, 10000: 200 }[fee];
  await d.npm.connect(attacker).mint({
    token0: t0, token1: t1, fee, tickLower: -sp, tickUpper: sp,
    amount0Desired: E(1000), amount1Desired: E(1000), amount0Min: 0, amount1Min: 0,
    recipient: attacker.address, deadline: DEADLINE,
  });
  return { pool, attacker };
}

function convertedEvents(collector, rc) {
  return rc.logs.map((l) => { try { return collector.interface.parseLog(l); } catch { return null; } })
    .filter((e) => e && e.name === "Converted");
}

describe("Security review — attacks now fail", function () {
  it("H-1 fixed: a KBD pool made by an attacker in another fee tier is never used; ETH is sold in the official 0.05% pool at a fair price", async function () {
    const d = await setup();
    const { pool: evil } = await attackerPool(d, FEE.MEDIUM, 100);
    expect(await d.collector.kbdPool(await d.eth.getAddress())).to.equal(await d.kbdEth.getAddress());
    await trade(d);
    const rc = await (await d.collector.run([await d.kbdEth.getAddress()])).wait();
    const ethAddr = await d.eth.getAddress();
    const ev = convertedEvents(d.collector, rc).find((e) => e.args.token === ethAddr);
    expect(ev.args.pool).to.equal(await d.kbdEth.getAddress());
    expect(ev.args.pool).to.not.equal(await evil.getAddress());
    const ethIn = Number(ethers.formatEther(ev.args.amountIn)), kbdOut = Number(ethers.formatEther(ev.args.kbdOut));
    console.log(`      collected ${ethIn.toFixed(6)} ETH → ${kbdOut.toFixed(4)} KBD (fair ≈ ${(ethIn * 30000).toFixed(4)})`);
    expect(kbdOut).to.be.closeTo(ethIn * 30000, ethIn * 30000 * 0.01);
  });

  it("H-1 fixed: tokens outside the official list are collected but never sold", async function () {
    const d = await setup();
    const junk = await (await ethers.getContractFactory("TestToken")).deploy("Junk", "JNK", 18);
    expect(await d.collector.isConvertible(await junk.getAddress())).to.equal(false);
    expect(await d.collector.kbdPool(await junk.getAddress())).to.equal(ethers.ZeroAddress);
    expect((await d.collector.convertTokens()).length).to.equal(2);
  });

  it("M-1 fixed: an official pool without 30 minutes of history is skipped, the rest of the run still works", async function () {
    const { deployDex } = require("./fixtures");
    const { createPool, swap } = require("./KambiodexCollector.test.js");
    const d = await deployDex();
    const eth = await (await ethers.getContractFactory("TestToken")).deploy("Ethereum Token", "ETH", 18);
    for (const sg of [d.deployer, d.bob]) {
      await eth.mint(sg.address, E(10_000));
      for (const c of [d.npm, d.router]) await eth.connect(sg).approve(await c.getAddress(), ethers.MaxUint256);
    }
    const kbdUsdt = await createPool(d, d.kbd, d.usdt, 1n, 10n, E(10_000_000));
    const vault = await (await ethers.getContractFactory("KambiodexVault")).deploy(await d.kbd.getAddress());
    const collector = await (await ethers.getContractFactory("KambiodexCollector")).deploy(
      await d.factory.getAddress(), await d.kbd.getAddress(), await vault.getAddress(),
      await d.usdt.getAddress(), FEE.LOW, E(200), [await d.usdt.getAddress(), await eth.getAddress()]
    );
    await d.factory.setOwner(await collector.getAddress());
    await d.kbd.approve(await vault.getAddress(), ethers.MaxUint256);
    await vault.stake(E(3000));
    await swap(d, d.bob, d.usdt, d.kbd, E(50_000));
    await swap(d, d.bob, d.kbd, d.usdt, E(490_000));
    await time.increase(3600);
    // official KBD/ETH pool created only now: it has trades (fees) but no 30-minute history
    const kbdEth = await createPool(d, eth, d.kbd, 30_000n, 1n, E(300));
    await swap(d, d.bob, eth, d.kbd, E(5));
    const rc = await (await collector.run([await kbdUsdt.getAddress(), await kbdEth.getAddress()])).wait();
    const conv = convertedEvents(collector, rc).map((e) => e.args.token);
    expect(conv).to.include(await d.usdt.getAddress()); // USDT converted
    expect(conv).to.not.include(await eth.getAddress()); // ETH skipped this time
    expect(await eth.balanceOf(await collector.getAddress())).to.be.greaterThan(0n); // ETH waits in the Collector
    expect(await vault.totalRewardsReceived()).to.be.greaterThan(0n);
  });

  it("M-2 fixed: dust stakes are refused (minimum 20 KBD), so the reward math cannot be pushed to overflow", async function () {
    const d = await setup();
    await time.increase(7 * 24 * 3600);
    await d.vault.withdraw(1);
    await d.vault.connect(d.alice).withdraw(2);
    const [, , , , attacker] = await ethers.getSigners();
    await d.kbd.connect(d.bob).transfer(attacker.address, E(20));
    await d.kbd.connect(attacker).approve(await d.vault.getAddress(), ethers.MaxUint256);
    await expect(d.vault.connect(attacker).stake(1n)).to.be.revertedWithCustomError(d.vault, "BelowMinimum");
    await d.vault.connect(attacker).stake(E(20)); // smallest possible stake
    await d.kbd.connect(d.bob).approve(await d.vault.getAddress(), ethers.MaxUint256);
    await d.vault.connect(d.bob).notifyReward(E(500_000)); // even a huge reward
    await expect(d.vault.stake(E(3000))).to.not.be.reverted;
  });
});
