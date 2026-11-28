const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("Deployment order", function () {
  it("Factory → KBD → Vault → Collector → factory owner = Collector, before any pool exists", async function () {
    const [deployer, trezor] = await ethers.getSigners();
    const factory = await (await ethers.getContractFactory("KambiodexV3Factory")).deploy();
    const kbd = await (await ethers.getContractFactory("KambiodexToken")).deploy(trezor.address);
    const usdt = await (await ethers.getContractFactory("TestToken")).deploy("Tether USD", "USDT", 18);
    const vault = await (await ethers.getContractFactory("KambiodexVault")).deploy(await kbd.getAddress());
    const collector = await (await ethers.getContractFactory("KambiodexCollector")).deploy(
      await factory.getAddress(), await kbd.getAddress(), await vault.getAddress(),
      await usdt.getAddress(), 500, ethers.parseEther("200"), [await usdt.getAddress()]
    );
    await factory.setOwner(await collector.getAddress());
    expect(await factory.owner()).to.equal(await collector.getAddress());
    expect(await kbd.balanceOf(trezor.address)).to.equal(ethers.parseEther("100000000"));
    expect(await kbd.balanceOf(deployer.address)).to.equal(0);
    await expect(collector.usdPool()).to.be.revertedWith("NO_USD_POOL");
  });
});
