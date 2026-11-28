const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const E = (n) => ethers.parseEther(String(n));
const WEEK = 7 * 24 * 60 * 60;

describe("KambiodexVault", function () {
  async function deploy() {
    const [deployer, alice, bob, collector] = await ethers.getSigners();
    const kbd = await (await ethers.getContractFactory("KambiodexToken")).deploy(deployer.address);
    const vault = await (await ethers.getContractFactory("KambiodexVault")).deploy(await kbd.getAddress());
    const v = await vault.getAddress();
    for (const s of [alice, bob, collector]) {
      await kbd.transfer(s.address, E(1_000_000));
      await kbd.connect(s).approve(v, ethers.MaxUint256);
    }
    return { kbd, vault, deployer, alice, bob, collector };
  }

  it("stake mints one NFT per deposit and tracks totals", async function () {
    const { vault, alice, bob } = await deploy();
    await vault.connect(alice).stake(E(100));
    await vault.connect(alice).stake(E(50));
    await vault.connect(bob).stake(E(30));
    expect(await vault.balanceOf(alice.address)).to.equal(2);
    expect(await vault.ownerOf(1)).to.equal(alice.address);
    expect(await vault.ownerOf(3)).to.equal(bob.address);
    expect(await vault.totalStaked()).to.equal(E(180));
    expect(await vault.stakedOf(alice.address)).to.equal(E(150));
    expect(await vault.stakerCount()).to.equal(2);
    expect(await vault.stakeIdsOf(alice.address)).to.deep.equal([1n, 2n]);
  });

  it("rejects stakes below the 20 KBD minimum", async function () {
    const { vault, alice } = await deploy();
    await expect(vault.connect(alice).stake(0)).to.be.revertedWithCustomError(vault, "BelowMinimum");
    await expect(vault.connect(alice).stake(E("19.999"))).to.be.revertedWithCustomError(vault, "BelowMinimum");
    await expect(vault.connect(alice).stake(E(20))).to.not.be.reverted;
  });

  it("stake NFTs cannot be transferred or approved", async function () {
    const { vault, alice, bob } = await deploy();
    await vault.connect(alice).stake(E(20));
    await expect(vault.connect(alice).transferFrom(alice.address, bob.address, 1)).to.be.revertedWithCustomError(vault, "NonTransferable");
    await expect(
      vault.connect(alice)["safeTransferFrom(address,address,uint256)"](alice.address, bob.address, 1)
    ).to.be.revertedWithCustomError(vault, "NonTransferable");
    await expect(vault.connect(alice).approve(bob.address, 1)).to.be.revertedWithCustomError(vault, "NonTransferable");
    await expect(vault.connect(alice).setApprovalForAll(bob.address, true)).to.be.revertedWithCustomError(vault, "NonTransferable");
  });

  it("each stake is locked for 7 days", async function () {
    const { vault, alice } = await deploy();
    await vault.connect(alice).stake(E(20));
    await time.increase(WEEK - 10);
    await expect(vault.connect(alice).withdraw(1)).to.be.revertedWithCustomError(vault, "StillLocked");
    await time.increase(10);
    await expect(vault.connect(alice).withdraw(1)).to.not.be.reverted;
  });

  it("only the owner can withdraw", async function () {
    const { vault, alice, bob } = await deploy();
    await vault.connect(alice).stake(E(20));
    await time.increase(WEEK);
    await expect(vault.connect(bob).withdraw(1)).to.be.revertedWithCustomError(vault, "NotOwner");
  });

  it("rewards are split pro rata to the amount staked", async function () {
    const { vault, alice, bob, collector } = await deploy();
    await vault.connect(alice).stake(E(300));
    await vault.connect(bob).stake(E(100));
    await vault.connect(collector).notifyReward(E(40));
    expect(await vault.pendingOf(alice.address)).to.equal(E(30));
    expect(await vault.pendingOf(bob.address)).to.equal(E(10));
  });

  it("a late staker does not get earlier rewards", async function () {
    const { vault, alice, bob, collector } = await deploy();
    await vault.connect(alice).stake(E(100));
    await vault.connect(collector).notifyReward(E(10));
    await vault.connect(bob).stake(E(100));
    await vault.connect(collector).notifyReward(E(10));
    expect(await vault.pendingOf(alice.address)).to.equal(E(15));
    expect(await vault.pendingOf(bob.address)).to.equal(E(5));
  });

  it("claimAll pays every NFT of the wallet in one transaction", async function () {
    const { kbd, vault, alice, collector } = await deploy();
    await vault.connect(alice).stake(E(100));
    await vault.connect(alice).stake(E(100));
    await vault.connect(alice).stake(E(200));
    await vault.connect(collector).notifyReward(E(40));
    const before = await kbd.balanceOf(alice.address);
    await expect(vault.connect(alice).claimAll()).to.emit(vault, "Claimed").withArgs(alice.address, E(40));
    expect((await kbd.balanceOf(alice.address)) - before).to.equal(E(40));
    expect(await vault.pendingOf(alice.address)).to.equal(0);
    // claiming again pays nothing
    await vault.connect(alice).claimAll();
    expect((await kbd.balanceOf(alice.address)) - before).to.equal(E(40));
  });

  it("claim is allowed while the stake is still locked", async function () {
    const { vault, alice, collector } = await deploy();
    await vault.connect(alice).stake(E(100));
    await vault.connect(collector).notifyReward(E(5));
    await expect(vault.connect(alice).claimAll()).to.emit(vault, "Claimed").withArgs(alice.address, E(5));
  });

  it("withdraw returns the stake plus its pending reward and burns the NFT", async function () {
    const { kbd, vault, alice, bob, collector } = await deploy();
    await vault.connect(alice).stake(E(100));
    await vault.connect(bob).stake(E(100));
    await vault.connect(collector).notifyReward(E(20));
    await time.increase(WEEK);
    const before = await kbd.balanceOf(alice.address);
    await vault.connect(alice).withdraw(1);
    expect((await kbd.balanceOf(alice.address)) - before).to.equal(E(110));
    await expect(vault.ownerOf(1)).to.be.reverted;
    expect(await vault.totalStaked()).to.equal(E(100));
    expect(await vault.stakerCount()).to.equal(1);
    expect(await vault.stakeIdsOf(alice.address)).to.deep.equal([]);
    // later rewards go only to bob
    await vault.connect(collector).notifyReward(E(10));
    expect(await vault.pendingOf(bob.address)).to.equal(E(20));
  });

  it("withdrawing one NFT keeps the others of the same wallet", async function () {
    const { vault, alice } = await deploy();
    await vault.connect(alice).stake(E(20));
    await vault.connect(alice).stake(E(30));
    await vault.connect(alice).stake(E(40));
    await time.increase(WEEK);
    await vault.connect(alice).withdraw(1);
    const ids = (await vault.stakeIdsOf(alice.address)).map(Number).sort();
    expect(ids).to.deep.equal([2, 3]);
    expect(await vault.stakedOf(alice.address)).to.equal(E(70));
    expect(await vault.stakerCount()).to.equal(1);
  });

  it("rewards sent while nothing is staked are queued for the next distribution", async function () {
    const { vault, alice, collector } = await deploy();
    await vault.connect(collector).notifyReward(E(10));
    expect(await vault.queuedRewards()).to.equal(E(10));
    await vault.connect(alice).stake(E(100));
    expect(await vault.pendingOf(alice.address)).to.equal(0);
    await vault.connect(collector).notifyReward(E(1));
    expect(await vault.queuedRewards()).to.equal(0);
    expect(await vault.pendingOf(alice.address)).to.equal(E(11));
  });

  it("the vault always holds enough KBD for all stakes and rewards", async function () {
    const { kbd, vault, alice, bob, collector } = await deploy();
    await vault.connect(alice).stake(E("333.333333333333333333"));
    await vault.connect(bob).stake(E("777.777777777777777777"));
    for (let i = 0; i < 5; i++) await vault.connect(collector).notifyReward(E("1.234567891234567891"));
    await time.increase(WEEK);
    await vault.connect(alice).withdraw(1);
    await vault.connect(bob).withdraw(2);
    // only rounding dust may stay behind
    expect(await kbd.balanceOf(await vault.getAddress())).to.be.lessThan(10n);
  });
});
