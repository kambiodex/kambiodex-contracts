// Run by the LAUNCH WALLET (testnet: 0xB090…Ede8f). Model "4b", for each of the 6 pools (all 0.05%):
//   - creates and initializes the pool at KBD = US$ 0.10
//   - raises the oracle history (observation cardinality) so the Collector TWAP works
//   - layer 1: full-range anchor with 50 KBD + US$ 5 of the paired coin
//   - layer 3: concentrated position around US$ 0.10 with US$ concUsd of the coin + the KBD it needs
//     (only where the network has concBy: "launch"; with concBy: "personal" the launch wallet instead sends
//     PERSONAL_KBD to the personal wallet — env PERSONAL_WALLET — which adds layer 3 through the site)
// Then layer 2: the KBD-only walls (US$ 0.101 → 100,000) in the USDT and USDC pools only, with every KBD
// left except STAKE_KBD (staked by 03-stake.js), so the total is exactly 100,000,000.
//
//   npx hardhat run scripts/02-create-pools.js --network bscTestnet

const { ethers, network } = require("hardhat");
const C = require("./config");
const { load, save, waitTx, units, priceToTick, sqrtPriceX96, retry, waitCode } = require("./lib");

const MIN_TICK = -887270; // full range for tick spacing 10
const MAX_TICK = 887270;
const SP = C.TICK_SPACING;
const down = (t) => Math.floor(t / SP) * SP;
const up = (t) => Math.ceil(t / SP) * SP;
const deadline = () => Math.floor(Date.now() / 1000) + 1800;

async function main() {
  const d = load();
  const [signer] = await ethers.getSigners();
  if (signer.address !== (d.launchWallet || process.env.LAUNCH_WALLET)) {
    throw new Error(`Run this script with the launch wallet ${(d.launchWallet || process.env.LAUNCH_WALLET)} (current signer ${signer.address})`);
  }
  const npm = await ethers.getContractAt("KambiodexPositionManager", d.contracts.positionManager);
  const factory = await ethers.getContractAt("KambiodexV3Factory", d.contracts.factory);
  const kbd = await ethers.getContractAt("KambiodexToken", d.contracts.kbd);
  const kbdAddr = d.contracts.kbd;
  const npmAddr = d.contracts.positionManager;

  const net = C.NETWORKS[network.name];
  const launchConc = net.concBy !== "personal";
  const personal = launchConc ? null : ethers.getAddress(process.env.PERSONAL_WALLET || "");
  if (personal && personal === signer.address) throw new Error("PERSONAL_WALLET must be a different wallet");
  if ((await retry("allowance", () => kbd.allowance(signer.address, npmAddr))) < units(C.TOTAL_KBD)) {
    await waitTx("approve KBD", kbd.approve(npmAddr, ethers.MaxUint256));
  }

  for (const p of C.POOLS) {
    const key = `KBD/${p.symbol}`;
    const done = d.pools[key] || {};
    console.log(`\n${key} (0.05%)`);
    const xAddr = d.tokens[p.symbol];
    const x = await ethers.getContractAt("TestToken", xAddr);
    const kbdIs0 = kbdAddr.toLowerCase() < xAddr.toLowerCase();
    const [token0, token1] = kbdIs0 ? [kbdAddr, xAddr] : [xAddr, kbdAddr];
    const kbdInX = C.KBD_PRICE_USD / p.priceUsd; // coin X per 1 KBD
    const price = kbdIs0 ? kbdInX : 1 / kbdInX; // token1 per token0

    // 1) create + initialize
    let poolAddr = await retry("getPool", () => factory.getPool(token0, token1, C.POOL_FEE));
    if (poolAddr === ethers.ZeroAddress) {
      await waitTx("create pool", npm.createAndInitializePoolIfNecessary(token0, token1, C.POOL_FEE, sqrtPriceX96(price)));
      poolAddr = await retry("getPool", () => factory.getPool(token0, token1, C.POOL_FEE), (a) => a !== ethers.ZeroAddress);
    }
    await waitCode(poolAddr);
    const pool = await ethers.getContractAt("KambiodexV3Pool", poolAddr);
    done.pool = poolAddr;
    done.kbdIsToken0 = kbdIs0;

    // 2) oracle history for the Collector TWAP
    const slot0 = await retry("slot0", () => pool.slot0());
    if (Number(slot0.observationCardinalityNext) < C.OBSERVATION_CARDINALITY) {
      await waitTx(`observation cardinality → ${C.OBSERVATION_CARDINALITY}`, pool.increaseObservationCardinalityNext(C.OBSERVATION_CARDINALITY));
    }

    // coin needed: anchor + layer 3 (WBNB is wrapped from BNB when needed)
    const anchorX = units(C.ANCHOR_USD / p.priceUsd);
    const concX = units((p.concUsd * net.concScale) / p.priceUsd);
    const needX = (done.anchorId ? 0n : anchorX) + (done.concId || !launchConc ? 0n : concX);
    if (p.symbol === "WBNB" && needX > 0n) {
      const wbnb = await ethers.getContractAt("WETH9", xAddr);
      const have = await retry("WBNB balance", () => wbnb.balanceOf(signer.address));
      if (have < needX) await waitTx("wrap BNB → WBNB", wbnb.deposit({ value: needX - have }));
    }
    if (needX > 0n && (await retry("allowance", () => x.allowance(signer.address, npmAddr))) < needX) {
      await waitTx(`approve ${p.symbol}`, x.approve(npmAddr, ethers.MaxUint256));
    }

    // 3) layer 1 — anchor, full range
    if (!done.anchorId) {
      const [a0, a1] = kbdIs0 ? [units(C.ANCHOR_KBD), anchorX] : [anchorX, units(C.ANCHOR_KBD)];
      const rc = await waitTx("layer 1 (anchor, full range)", npm.mint({
        token0, token1, fee: C.POOL_FEE, tickLower: MIN_TICK, tickUpper: MAX_TICK,
        amount0Desired: a0, amount1Desired: a1, amount0Min: 0, amount1Min: 0, recipient: signer.address, deadline: deadline(),
      }));
      done.anchorId = minted(npm, rc).id;
      d.pools[key] = done; save(d);
    }

    // 4) layer 3 — concentrated around US$ 0.10: the coin amount is fixed, the pool takes the KBD it needs
    if (launchConc && !done.concId) {
      const current = Number((await retry("slot0", () => pool.slot0())).tick);
      const [lower, upper] = kbdIs0
        ? [down(priceToTick(p.concLowUsd / p.priceUsd)), up(priceToTick(p.concHighUsd / p.priceUsd))]
        : [down(priceToTick(p.priceUsd / p.concHighUsd)), up(priceToTick(p.priceUsd / p.concLowUsd))];
      if (!(lower < current && current < upper)) throw new Error(`layer 3 range ${lower}…${upper} does not contain the price (tick ${current})`);
      const kbdMax = units(((p.concUsd * net.concScale) / C.KBD_PRICE_USD) * 2); // more than enough: the coin limits the position
      const [a0, a1] = kbdIs0 ? [kbdMax, concX] : [concX, kbdMax];
      const rc = await waitTx(`layer 3 (US$ ${p.concUsd * net.concScale} of ${p.symbol}, US$ ${p.concLowUsd}–${p.concHighUsd}, ticks ${lower}…${upper})`, npm.mint({
        token0, token1, fee: C.POOL_FEE, tickLower: lower, tickUpper: upper,
        amount0Desired: a0, amount1Desired: a1, amount0Min: 0, amount1Min: 0, recipient: signer.address, deadline: deadline(),
      }));
      const m = minted(npm, rc);
      done.concId = m.id;
      done.concTicks = [lower, upper];
      done.concKbd = ethers.formatEther(kbdIs0 ? m.amount0 : m.amount1);
      done.concCoin = ethers.formatEther(kbdIs0 ? m.amount1 : m.amount0);
      console.log(`  layer 3 took ${done.concKbd} KBD + ${done.concCoin} ${p.symbol}`);
      d.pools[key] = done; save(d);
    }
    console.log(`  pool ${poolAddr} · position #${done.anchorId} (anchor)${launchConc ? ` and #${done.concId} (layer 3)` : ""}`);
  }

  // 5) KBD for layer 3 goes to the personal wallet BEFORE the walls (the walls take every KBD left)
  if (personal && !d.personalKbd) {
    await waitTx(`send ${C.PERSONAL_KBD.toLocaleString("en-US")} KBD to the personal wallet ${personal}`, kbd.transfer(personal, units(C.PERSONAL_KBD)));
    d.personalKbd = { wallet: personal, kbd: C.PERSONAL_KBD };
    save(d);
  }

  // 6) layer 2 — walls only in the USDT and USDC pools, with every KBD left except the stake
  const walls = C.POOLS.filter((p) => p.wall);
  const todo = walls.filter((p) => !d.pools[`KBD/${p.symbol}`].wallId);
  if (todo.length) {
    const bal = await retry("KBD balance", () => kbd.balanceOf(signer.address));
    const stake = units(C.STAKE_KBD);
    if (bal <= stake) throw new Error(`not enough KBD left for the walls (${ethers.formatEther(bal)})`);
    let rest = bal - stake;
    for (let i = 0; i < todo.length; i++) {
      const p = todo[i];
      const key = `KBD/${p.symbol}`;
      const done = d.pools[key];
      const amount = i === todo.length - 1 ? rest : rest / BigInt(todo.length - i);
      rest -= amount;
      const pool = await ethers.getContractAt("KambiodexV3Pool", done.pool);
      const current = Number((await retry("slot0", () => pool.slot0())).tick);
      const kbdIs0 = done.kbdIsToken0;
      let lower, upper;
      if (kbdIs0) {
        lower = up(priceToTick(C.WALL_LOW_USD / p.priceUsd));
        upper = down(priceToTick(C.WALL_HIGH_USD / p.priceUsd));
        if (lower <= current) throw new Error("wall must start above the current price");
      } else {
        lower = up(priceToTick(p.priceUsd / C.WALL_HIGH_USD));
        upper = down(priceToTick(p.priceUsd / C.WALL_LOW_USD));
        if (upper > current) throw new Error("wall must end below the current price");
      }
      const [token0, token1] = kbdIs0 ? [kbdAddr, d.tokens[p.symbol]] : [d.tokens[p.symbol], kbdAddr];
      const [a0, a1] = kbdIs0 ? [amount, 0n] : [0n, amount];
      const rc = await waitTx(`\n${key} layer 2 (wall ${Number(ethers.formatEther(amount)).toLocaleString("en-US")} KBD, ticks ${lower}…${upper})`, npm.mint({
        token0, token1, fee: C.POOL_FEE, tickLower: lower, tickUpper: upper,
        amount0Desired: a0, amount1Desired: a1, amount0Min: 0, amount1Min: 0, recipient: signer.address, deadline: deadline(),
      }));
      const m = minted(npm, rc);
      done.wallId = m.id;
      done.wallTicks = [lower, upper];
      done.wallKbd = ethers.formatEther(kbdIs0 ? m.amount0 : m.amount1);
      save(d);
    }
  }

  console.log(`\nKBD left in the launch wallet: ${ethers.formatEther(await kbd.balanceOf(signer.address))} (to stake: ${C.STAKE_KBD.toLocaleString("en-US")})`);
  console.log(`Saved deployments/${network.name}.json`);
}

/// position id and amounts of the IncreaseLiquidity event
function minted(npm, rc) {
  for (const log of rc.logs) {
    try {
      const ev = npm.interface.parseLog(log);
      if (ev && ev.name === "IncreaseLiquidity") return { id: Number(ev.args.tokenId), amount0: ev.args.amount0, amount1: ev.args.amount1 };
    } catch {}
  }
  throw new Error("position id not found");
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
