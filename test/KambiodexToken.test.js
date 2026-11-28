const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("KambiodexToken", function () {
  async function deploy() {
    const [deployer, alice, bob] = await ethers.getSigners();
    const Token = await ethers.getContractFactory("KambiodexToken");
    const kbd = await Token.deploy(deployer.address);
    return { kbd, deployer, alice, bob };
  }

  it("has name, symbol, decimals and mints 100,000,000 KBD to the recipient", async function () {
    const { kbd, deployer } = await deploy();
    expect(await kbd.name()).to.equal("KAMBIODEX");
    expect(await kbd.symbol()).to.equal("KBD");
    expect(await kbd.decimals()).to.equal(18);
    const supply = ethers.parseEther("100000000");
    expect(await kbd.totalSupply()).to.equal(supply);
    expect(await kbd.balanceOf(deployer.address)).to.equal(supply);
  });

  it("rejects the zero address as recipient", async function () {
    const Token = await ethers.getContractFactory("KambiodexToken");
    await expect(Token.deploy(ethers.ZeroAddress)).to.be.revertedWithCustomError(Token, "ZeroAddress");
  });

  it("transfers without any tax", async function () {
    const { kbd, alice } = await deploy();
    await kbd.transfer(alice.address, ethers.parseEther("1000"));
    expect(await kbd.balanceOf(alice.address)).to.equal(ethers.parseEther("1000"));
  });

  it("burn reduces totalSupply", async function () {
    const { kbd } = await deploy();
    await kbd.burn(ethers.parseEther("5"));
    expect(await kbd.totalSupply()).to.equal(ethers.parseEther("99999995"));
  });

  it("burnFrom needs an allowance", async function () {
    const { kbd, deployer, alice } = await deploy();
    await expect(kbd.connect(alice).burnFrom(deployer.address, 1)).to.be.reverted;
    await kbd.approve(alice.address, 10);
    await kbd.connect(alice).burnFrom(deployer.address, 10);
    expect(await kbd.totalSupply()).to.equal(ethers.parseEther("100000000") - 10n);
  });

  it("has no mint function and no owner", async function () {
    const { kbd } = await deploy();
    expect(kbd.mint).to.equal(undefined);
    expect(kbd.owner).to.equal(undefined);
  });

  it("supports EIP-2612 permit", async function () {
    const { kbd, deployer, alice } = await deploy();
    const value = ethers.parseEther("7");
    const deadline = (await ethers.provider.getBlock("latest")).timestamp + 3600;
    const { chainId } = await ethers.provider.getNetwork();
    const domain = { name: "KAMBIODEX", version: "1", chainId, verifyingContract: await kbd.getAddress() };
    const types = {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    };
    const msg = { owner: deployer.address, spender: alice.address, value, nonce: 0, deadline };
    const sig = ethers.Signature.from(await deployer.signTypedData(domain, types, msg));
    await kbd.connect(alice).permit(deployer.address, alice.address, value, deadline, sig.v, sig.r, sig.s);
    expect(await kbd.allowance(deployer.address, alice.address)).to.equal(value);
  });
});
