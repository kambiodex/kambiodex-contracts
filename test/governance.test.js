// Collector governance: the largest staker adds tokens (add-only, 48 h, any fee tier)
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { E, FEE } = require("./fixtures");
const { createPool, swap, setup } = require("./KambiodexCollector.test.js");

const H48 = 48 * 3600;

/// New token GOV with a GOV/KBD pool in the 1% tier: 1 GOV = 10 KBD
async function withGovToken(d) {
  const gov = await (await ethers.getContractFactory("TestToken")).deploy("Gov Token", "GOV", 18);
  for (const s of [d.deployer, d.alice, d.bob]) {
    await gov.mint(s.address, E(1_000_000));
    for (const c of [d.npm, d.router]) await gov.connect(s).approve(await c.getAddress(), ethers.MaxUint256);
  }
  const govPool = await createPool(d, gov, d.kbd, 10n, 1n, E(100_000), FEE.HIGH);
  return { gov, govPool };
}

async function stakeBob(d, amount) {
  await d.kbd.connect(d.bob).approve(await d.vault.getAddress(), ethers.MaxUint256);
  await d.vault.connect(d.bob).stake(amount);
}

describe("Collector governance", function () {
  it("the post starts empty; only a wallet with more KBD staked than the governor can take it", async function () {
    const d = await setup(); // deployer 3,000 KBD staked, alice 1,000, bob 0
    const c = d.collector;
    expect(await c.governor()).to.equal(ethers.ZeroAddress);
    await expect(c.connect(d.bob).claimGovernor()).to.be.revertedWith("NOT_ENOUGH_STAKE");

    await c.connect(d.alice).claimGovernor(); // empty post: any stake takes it
    expect(await c.governor()).to.equal(d.alice.address);
    await expect(c.connect(d.alice).claimGovernor()).to.be.revertedWith("ALREADY_GOVERNOR");

    await expect(c.claimGovernor()).to.emit(c, "GovernorChanged").withArgs(d.alice.address, d.deployer.address, E(3000));
    await expect(c.connect(d.alice).claimGovernor()).to.be.revertedWith("NOT_ENOUGH_STAKE");

    await stakeBob(d, E(3000)); // equal is not enough
    await expect(c.connect(d.bob).claimGovernor()).to.be.revertedWith("NOT_ENOUGH_STAKE");
    await stakeBob(d, E(20));
    await c.connect(d.bob).claimGovernor();
    expect(await c.governor()).to.equal(d.bob.address);
  });

  it("a governor who withdraws the stake can be replaced by anyone with stake", async function () {
    const d = await setup();
    await d.collector.claimGovernor();
    await time.increase(7 * 24 * 3600);
    for (const id of await d.vault.stakeIdsOf(d.deployer.address)) await d.vault.withdraw(id);
    await d.collector.connect(d.alice).claimGovernor();
    expect(await d.collector.governor()).to.equal(d.alice.address);
  });

  it("only the governor requests; the pool must be a factory KBD pool with liquidity; official tokens and KBD are refused", async function () {
    const d = await setup();
    const { gov } = await withGovToken(d);
    const c = d.collector;
    const govA = await gov.getAddress();
    await expect(c.requestToken(govA, FEE.HIGH)).to.be.revertedWith("NOT_GOVERNOR");
    await c.claimGovernor();

    await expect(c.requestToken(govA, FEE.LOW)).to.be.revertedWith("NO_POOL"); // no GOV/KBD pool at 0.05%
    await expect(c.requestToken(await d.eth.getAddress(), FEE.HIGH)).to.be.revertedWith("BAD_TOKEN"); // official
    await expect(c.requestToken(await d.kbd.getAddress(), FEE.HIGH)).to.be.revertedWith("BAD_TOKEN");
    await expect(c.requestToken(ethers.ZeroAddress, FEE.HIGH)).to.be.revertedWith("BAD_TOKEN");

    // pool that exists but has no liquidity
    const empty = await (await ethers.getContractFactory("TestToken")).deploy("Empty", "EMP", 18);
    const [t0, t1] = [await empty.getAddress(), await d.kbd.getAddress()].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
    await d.factory.createPool(t0, t1, FEE.MEDIUM);
    await expect(c.requestToken(await empty.getAddress(), FEE.MEDIUM)).to.be.revertedWith("NO_LIQUIDITY");

    await expect(c.requestToken(govA, FEE.HIGH)).to.emit(c, "TokenRequested");
    await expect(c.requestToken(govA, FEE.MEDIUM)).to.be.revertedWith("ALREADY_REQUESTED"); // cannot be changed
    const [tokens, fees] = await c.pendingRequests();
    expect(tokens).to.deep.equal([govA]);
    expect(fees.map(Number)).to.deep.equal([FEE.HIGH]);
  });

  it("48 h wait, then the governor confirms; the token is converted through the chosen 1% pool", async function () {
    const d = await setup();
    const { gov, govPool } = await withGovToken(d);
    const c = d.collector;
    const govA = await gov.getAddress();
    await c.claimGovernor();
    await c.requestToken(govA, FEE.HIGH);

    await time.increase(H48 - 60);
    await expect(c.confirmToken(govA)).to.be.revertedWith("TOO_EARLY");
    await expect(c.rejectToken(govA)).to.be.revertedWith("TOO_EARLY");
    await time.increase(60);
    await expect(c.connect(d.alice).confirmToken(govA)).to.be.revertedWith("NOT_GOVERNOR");
    await expect(c.confirmToken(govA)).to.emit(c, "TokenAdded").withArgs(govA, await govPool.getAddress(), FEE.HIGH, d.deployer.address);

    expect(await c.isConvertible(govA)).to.equal(true);
    expect(await c.kbdPool(govA)).to.equal(await govPool.getAddress());
    expect(await c.convertTokens()).to.include(govA);
    expect((await c.pendingRequests())[0].length).to.equal(0);
    await expect(c.requestToken(govA, FEE.HIGH)).to.be.revertedWith("BAD_TOKEN"); // already in the list
    await expect(c.confirmToken(govA)).to.be.revertedWith("NO_REQUEST");

    // fees in GOV are converted at a fair price (1 GOV = 10 KBD, 1% pool)
    await swap(d, d.bob, gov, d.kbd, E(1000), FEE.HIGH);
    await swap(d, d.bob, d.kbd, gov, E(9_800), FEE.HIGH);
    await time.increase(3600);
    const rc = await (await c.run([await govPool.getAddress()])).wait();
    const ev = rc.logs.map((l) => { try { return c.interface.parseLog(l); } catch { return null; } })
      .find((e) => e && e.name === "Converted" && e.args.token === govA);
    const inGov = Number(ethers.formatEther(ev.args.amountIn)), outKbd = Number(ethers.formatEther(ev.args.kbdOut));
    console.log(`      collected ${inGov.toFixed(4)} GOV → ${outKbd.toFixed(4)} KBD (fair ≈ ${(inGov * 10).toFixed(4)})`);
    expect(outKbd).to.be.closeTo(inGov * 10, inGov * 10 * 0.02);
  });

  it("if the governor changes during the 48 h, the new governor decides; the old one cannot", async function () {
    const d = await setup();
    const { gov } = await withGovToken(d);
    const c = d.collector;
    const govA = await gov.getAddress();
    await c.claimGovernor();
    await c.requestToken(govA, FEE.HIGH);
    await stakeBob(d, E(5000));
    await c.connect(d.bob).claimGovernor();
    await time.increase(H48);
    await expect(c.confirmToken(govA)).to.be.revertedWith("NOT_GOVERNOR");
    await expect(c.connect(d.bob).rejectToken(govA)).to.emit(c, "TokenRejected").withArgs(govA, d.bob.address);
    expect(await c.isConvertible(govA)).to.equal(false);
    expect((await c.pendingRequests())[0].length).to.equal(0);
    // a rejected token can be requested again (new 48 h)
    await c.connect(d.bob).requestToken(govA, FEE.HIGH);
    await expect(c.connect(d.bob).confirmToken(govA)).to.be.revertedWith("TOO_EARLY");
  });

  it("several requests at once; deciding one keeps the others", async function () {
    const d = await setup();
    const { gov } = await withGovToken(d);
    const other = await (await ethers.getContractFactory("TestToken")).deploy("Other", "OTH", 18);
    for (const ct of [d.npm]) await other.approve(await ct.getAddress(), ethers.MaxUint256);
    await other.mint(d.deployer.address, E(1_000_000));
    await createPool(d, other, d.kbd, 1n, 1n, E(10_000), FEE.MEDIUM);
    const c = d.collector;
    await c.claimGovernor();
    await c.requestToken(await gov.getAddress(), FEE.HIGH);
    await c.requestToken(await other.getAddress(), FEE.MEDIUM);
    await time.increase(H48);
    await c.confirmToken(await gov.getAddress());
    const [tokens, fees] = await c.pendingRequests();
    expect(tokens).to.deep.equal([await other.getAddress()]);
    expect(fees.map(Number)).to.deep.equal([FEE.MEDIUM]);
    await c.confirmToken(await other.getAddress());
    expect((await c.convertTokens()).length).to.equal(4);
  });

  it("attack: a governor-added token whose pool is pushed far from its price is not sold (30-min TWAP band still applies)", async function () {
    const d = await setup();
    const { gov, govPool } = await withGovToken(d);
    const c = d.collector;
    const govA = await gov.getAddress();
    await c.claimGovernor();
    await c.requestToken(govA, FEE.HIGH);
    await time.increase(H48);
    await c.confirmToken(govA);
    await swap(d, d.bob, gov, d.kbd, E(1000), FEE.HIGH); // fees in GOV
    await time.increase(3600);
    // attacker dumps GOV right before the run: price far below the 30-min average
    await swap(d, d.alice, gov, d.kbd, E(50_000), FEE.HIGH);
    const before = await gov.balanceOf(await c.getAddress());
    await c.run([await govPool.getAddress(), await d.kbdEth.getAddress()]);
    const kept = await gov.balanceOf(await c.getAddress());
    expect(kept).to.be.gt(before); // collected and kept, not sold at the bad price
  });
});
