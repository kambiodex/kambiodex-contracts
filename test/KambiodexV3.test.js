const { expect } = require("chai");
const { ethers } = require("hardhat");
const { E, FEE, deployDex, createKbdUsdtPool } = require("./fixtures");

describe("KAMBIODEX V3 fork", function () {
  describe("Factory", function () {
    it("has exactly the four Uniswap V3 fee tiers", async function () {
      const { factory } = await deployDex();
      expect(await factory.feeAmountTickSpacing(100)).to.equal(1);
      expect(await factory.feeAmountTickSpacing(500)).to.equal(10);
      expect(await factory.feeAmountTickSpacing(3000)).to.equal(60);
      expect(await factory.feeAmountTickSpacing(10000)).to.equal(200);
      expect(await factory.feeAmountTickSpacing(2500)).to.equal(0);
    });

    it("no fee tier can ever be added", async function () {
      const { factory } = await deployDex();
      await expect(factory.enableFeeAmount(2500, 50)).to.be.revertedWith("FTL");
    });

    it("the owner can be handed over only once (to the Collector) and is then locked", async function () {
      const { factory, deployer, alice, collector } = await deployDex();
      await expect(factory.connect(alice).setOwner(alice.address)).to.be.reverted;
      await expect(factory.setOwner(ethers.ZeroAddress)).to.be.reverted;
      await factory.setOwner(collector.address);
      expect(await factory.owner()).to.equal(collector.address);
      expect(await factory.ownerLocked()).to.equal(true);
      await expect(factory.connect(collector).setOwner(deployer.address)).to.be.reverted;
      await expect(factory.setOwner(deployer.address)).to.be.reverted;
    });
  });

  describe("Pools", function () {
    it("every new pool charges the 1/6 protocol share from the start, on both tokens", async function () {
      const d = await deployDex();
      for (const fee of [FEE.LOWEST, FEE.LOW, FEE.MEDIUM, FEE.HIGH]) {
        const { pool } = await createKbdUsdtPool(d, fee, E(1000));
        const slot0 = await pool.slot0();
        expect(slot0.feeProtocol).to.equal(6 + (6 << 4));
      }
    });

    it("nobody can change the protocol share, not even the factory owner", async function () {
      const d = await deployDex();
      const { pool } = await createKbdUsdtPool(d);
      await d.factory.setOwner(d.collector.address);
      await expect(pool.connect(d.collector).setFeeProtocol(0, 0)).to.be.revertedWith("FPL");
      await expect(pool.connect(d.collector).setFeeProtocol(10, 10)).to.be.revertedWith("FPL");
      await expect(pool.setFeeProtocol(4, 4)).to.be.revertedWith("FPL");
    });

    it("a swap sends 1/6 of the fee to the protocol and 5/6 to the liquidity provider", async function () {
      const d = await deployDex();
      const { pool, token0, token1, kbdIs0 } = await createKbdUsdtPool(d);
      const usdtAddr = await d.usdt.getAddress();
      const kbdAddr = await d.kbd.getAddress();
      const amountIn = E(1000); // 1,000 USDT
      await d.router.connect(d.alice).exactInputSingle({
        tokenIn: usdtAddr, tokenOut: kbdAddr, fee: FEE.LOW, recipient: d.alice.address,
        deadline: 2n ** 40n, amountIn, amountOutMinimum: 0, sqrtPriceLimitX96: 0,
      });
      const fee = (amountIn * 500n) / 1_000_000n; // 0.5 USDT
      const protocol = await pool.protocolFees();
      const protocolUsdt = kbdIs0 ? protocol.token1 : protocol.token0;
      expect(protocolUsdt).to.be.closeTo(fee / 6n, 2n);

      // LP collects the remaining 5/6
      const before = await d.usdt.balanceOf(d.deployer.address);
      await d.npm.collect({ tokenId: 1, recipient: d.deployer.address, amount0Max: 2n ** 128n - 1n, amount1Max: 2n ** 128n - 1n });
      const lpGot = (await d.usdt.balanceOf(d.deployer.address)) - before;
      expect(lpGot).to.be.closeTo((fee * 5n) / 6n, 2n);
    });

    it("only the factory owner (Collector) can collect the protocol share", async function () {
      const d = await deployDex();
      const { pool, kbdIs0 } = await createKbdUsdtPool(d);
      await d.router.connect(d.alice).exactInputSingle({
        tokenIn: await d.usdt.getAddress(), tokenOut: await d.kbd.getAddress(), fee: FEE.LOW,
        recipient: d.alice.address, deadline: 2n ** 40n, amountIn: E(6000), amountOutMinimum: 0, sqrtPriceLimitX96: 0,
      });
      await d.factory.setOwner(d.collector.address);
      const max = 2n ** 128n - 1n;
      await expect(pool.connect(d.alice).collectProtocol(d.alice.address, max, max)).to.be.reverted;
      await expect(pool.collectProtocol(d.deployer.address, max, max)).to.be.reverted;
      await pool.connect(d.collector).collectProtocol(d.collector.address, max, max);
      const got = await d.usdt.balanceOf(d.collector.address);
      // 6,000 USDT * 0.05% / 6 = 0.5 USDT (V3 keeps 1 wei in the pool)
      expect(got).to.be.closeTo(E("0.5"), 2n);
    });

    it("the router and quoter work through the pool address computed from the new init code hash", async function () {
      const d = await deployDex();
      await createKbdUsdtPool(d);
      const params = {
        tokenIn: await d.usdt.getAddress(), tokenOut: await d.kbd.getAddress(),
        amountIn: E(100), fee: FEE.LOW, sqrtPriceLimitX96: 0,
      };
      const quote = await d.quoter.quoteExactInputSingle.staticCall(params);
      // 100 USDT at 0.10 → ~1,000 KBD minus 0.05% fee and a little price impact
      expect(quote.amountOut).to.be.closeTo(E(999), E(1));
      const before = await d.kbd.balanceOf(d.bob.address);
      await d.router.connect(d.bob).exactInputSingle({
        ...params, recipient: d.bob.address, deadline: 2n ** 40n, amountOutMinimum: quote.amountOut,
      });
      expect((await d.kbd.balanceOf(d.bob.address)) - before).to.equal(quote.amountOut);
    });

    it("position NFTs carry the KAMBIODEX name and are transferable (like Uniswap)", async function () {
      const d = await deployDex();
      await createKbdUsdtPool(d);
      expect(await d.npm.name()).to.equal("KAMBIODEX Positions NFT");
      expect(await d.npm.symbol()).to.equal("KBDX-POS");
      await d.npm.transferFrom(d.deployer.address, d.alice.address, 1);
      expect(await d.npm.ownerOf(1)).to.equal(d.alice.address);
      const uri = await d.npm.tokenURI(1);
      const json = JSON.parse(Buffer.from(uri.split(",")[1], "base64").toString());
      expect(json.name).to.contain("KAMBIODEX");
    });
  });
});
