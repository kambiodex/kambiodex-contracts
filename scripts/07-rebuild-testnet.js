// TESTNET ONLY — run by the LAUNCH WALLET (0xB090…Ede8f) after its positions were removed during tests.
// For each of the 6 KBD pools:
//   1) reads which positions the launch wallet still has (anchor = full range, wall = the saved wall ticks,
//      anything else = layer 3)
//   2) recreates the anchor if missing (with no liquidity the price cannot be moved)
//   3) if layer 3 is missing: brings the pool price back to KBD = US$ 0.10 with swaps of the exact amount needed
//      (test tokens are minted as needed; only the WBNB needed is wrapped from tBNB), then
//   4) recreates layer 3 with the CURRENT config ranges (5% of the mainnet value)
// Then recreates the walls (USDT and USDC only) with every KBD left in the wallet except KEEP_KBD.
//
//   npx hardhat run scripts/07-rebuild-testnet.js --network bscTestnet

const { ethers, network } = require("hardhat");
const C = require("./config");
const { load, save, waitTx, units, priceToTick, sqrtPriceX96, retry } = require("./lib");

const KEEP_KBD = 10_000; // left in the launch wallet for manual tests
const MIN_TICK = -887270;
const MAX_TICK = 887270;
const SP = C.TICK_SPACING;
const down = (t) => Math.floor(t / SP) * SP;
const up = (t) => Math.ceil(t / SP) * SP;
const deadline = () => Math.floor(Date.now() / 1000) + 1800;

async function main() {
  if (!["bscTestnet", "localhost", "hardhat"].includes(network.name)) throw new Error("testnet only");
  const d = load();
  const [signer] = await ethers.getSigners();
  const me = signer.address;
  if (me !== (d.launchWallet || process.env.LAUNCH_WALLET)) throw new Error(`Run with the launch wallet ${(d.launchWallet || process.env.LAUNCH_WALLET)} (current ${me})`);
  const net = C.NETWORKS[network.name];
  const npm = await ethers.getContractAt("KambiodexPositionManager", d.contracts.positionManager);
  const router = await ethers.getContractAt("KambiodexSwapRouter", d.contracts.swapRouter);
  const kbd = await ethers.getContractAt("KambiodexToken", d.contracts.kbd);
  const kbdAddr = d.contracts.kbd;

  // every position of the launch wallet that still has liquidity
  const n = Number(await retry("NFT count", () => npm.balanceOf(me)));
  const mine = [];
  for (let i = 0; i < n; i++) {
    const id = await retry("tokenOfOwnerByIndex", () => npm.tokenOfOwnerByIndex(me, i));
    const p = await retry("positions", () => npm.positions(id));
    if (p.liquidity > 0n) mine.push({ id: Number(id), t0: p.token0, t1: p.token1, fee: Number(p.fee), lo: Number(p.tickLower), hi: Number(p.tickUpper) });
  }
  console.log(`Launch wallet: ${mine.length} positions with liquidity (of ${n} NFTs)`);

  const approved = new Set();
  async function approve(token, spender, label) {
    const k = `${token}:${spender}`;
    if (approved.has(k)) return;
    const t = await ethers.getContractAt("TestToken", token);
    if ((await retry("allowance", () => t.allowance(me, spender))) < 2n ** 200n) {
      await waitTx(`approve ${label}`, t.approve(spender, ethers.MaxUint256));
    }
    approved.add(k);
  }
  async function have(sym, addr, need) {
    const t = await ethers.getContractAt(sym === "WBNB" ? "WETH9" : "TestToken", addr);
    const bal = await retry("balance", () => t.balanceOf(me));
    if (bal >= need) return;
    if (sym === "WBNB") await waitTx("wrap tBNB → WBNB", t.deposit({ value: need - bal }));
    else if (addr !== kbdAddr) await waitTx(`mint test ${sym}`, t.mint(me, need - bal + units(1000)));
    else throw new Error(`not enough KBD (${ethers.formatEther(bal)})`);
  }

  for (const p of C.POOLS) {
    const key = `KBD/${p.symbol}`;
    const done = d.pools[key];
    const xAddr = d.tokens[p.symbol];
    const kbdIs0 = done.kbdIsToken0;
    const [token0, token1] = kbdIs0 ? [kbdAddr, xAddr] : [xAddr, kbdAddr];
    const pool = await ethers.getContractAt("KambiodexV3Pool", done.pool);
    const here = mine.filter((m) => m.t0.toLowerCase() === token0.toLowerCase() && m.t1.toLowerCase() === token1.toLowerCase() && m.fee === C.POOL_FEE);
    const anchor = here.find((m) => m.lo === MIN_TICK && m.hi === MAX_TICK);
    const wall = done.wallTicks && here.find((m) => m.lo === done.wallTicks[0] && m.hi === done.wallTicks[1]);
    const conc = here.find((m) => m !== anchor && m !== wall);
    console.log(`\n${key}: anchor ${anchor ? "#" + anchor.id : "missing"} · layer 3 ${conc ? "#" + conc.id : "missing"}${p.wall ? ` · wall ${wall ? "#" + wall.id : "missing"}` : ""}`);
    if (anchor) done.anchorId = anchor.id;
    if (wall) done.wallId = wall.id; else delete done.wallId;
    if (conc) { done.concId = conc.id; continue; }

    // 1) anchor if missing — first, so the pool has liquidity for the price swap
    //    (a swap in a pool with no liquidity at all is refused by the router)
    if (!anchor) {
      const ax = units(C.ANCHOR_USD / p.priceUsd);
      await have(p.symbol, xAddr, ax);
      await approve(xAddr, d.contracts.positionManager, p.symbol);
      await approve(kbdAddr, d.contracts.positionManager, "KBD");
      const [a0, a1] = kbdIs0 ? [units(C.ANCHOR_KBD), ax] : [ax, units(C.ANCHOR_KBD)];
      const rc = await waitTx("anchor (full range)", npm.mint({ token0, token1, fee: C.POOL_FEE, tickLower: MIN_TICK, tickUpper: MAX_TICK,
        amount0Desired: a0, amount1Desired: a1, amount0Min: 0, amount1Min: 0, recipient: me, deadline: deadline() }));
      done.anchorId = minted(npm, rc).id;
    }

    // 2) price back to KBD = US$ 0.10
    const price = kbdIs0 ? C.KBD_PRICE_USD / p.priceUsd : p.priceUsd / C.KBD_PRICE_USD; // token1 per token0
    const target = sqrtPriceX96(price);
    const Q96 = 2n ** 96n;
    for (let round = 0; round < 5; round++) {
      const s0 = await retry("slot0", () => pool.slot0());
      const gap = Number(s0.tick) - priceToTick(price);
      console.log(`  price is ${(Math.pow(1.0001, kbdIs0 ? gap : -gap) * 100 - 100).toFixed(2)}% from KBD = US$ 0.10`);
      if (Math.abs(gap) <= 2) break;
      const zeroForOne = s0.sqrtPriceX96 > target; // price must go down → token0 in
      const tokenIn = zeroForOne ? token0 : token1;
      const symIn = tokenIn === kbdAddr ? "KBD" : p.symbol;
      // exact amount to move the price through the liquidity now active (+5% margin, + the 0.05% fee)
      const L = await retry("liquidity", () => pool.liquidity(), (x) => x > 0n);
      const sP = s0.sqrtPriceX96;
      let need = zeroForOne ? (L * Q96 * (sP - target)) / (sP * target) : (L * (target - sP)) / Q96;
      need = (need * 1060n) / 1000n + 1000n;
      await have(symIn, tokenIn, need);
      await approve(tokenIn, d.contracts.swapRouter, `${symIn} for the router`);
      await waitTx(`swap ${ethers.formatEther(need)} ${symIn} until KBD = US$ 0.10`, router.exactInputSingle({
        tokenIn, tokenOut: zeroForOne ? token1 : token0, fee: C.POOL_FEE, recipient: me, deadline: deadline(),
        amountIn: need, amountOutMinimum: 0, sqrtPriceLimitX96: target,
      }));
      // wait until the RPC shows the new price
      await retry("slot0 after the swap", () => pool.slot0(), (x) => x.sqrtPriceX96 !== sP).catch(() => {});
    }

    // 3) layer 3 with the current config range
    const [lower, upper] = kbdIs0
      ? [down(priceToTick(p.concLowUsd / p.priceUsd)), up(priceToTick(p.concHighUsd / p.priceUsd))]
      : [down(priceToTick(p.priceUsd / p.concHighUsd)), up(priceToTick(p.priceUsd / p.concLowUsd))];
    // public RPC nodes can lag a block behind the swap: read until the price is the new one
    const current = Number((await retry("slot0 after the swap", () => pool.slot0(), (x) => lower < Number(x.tick) && Number(x.tick) < upper).catch(() => pool.slot0())).tick);
    if (!(lower < current && current < upper)) throw new Error(`range ${lower}…${upper} does not contain the price (tick ${current})`);
    const concX = units((p.concUsd * net.concScale) / p.priceUsd);
    const kbdMax = units(((p.concUsd * net.concScale) / C.KBD_PRICE_USD) * 2);
    await have(p.symbol, xAddr, concX);
    await approve(xAddr, d.contracts.positionManager, p.symbol);
    await approve(kbdAddr, d.contracts.positionManager, "KBD");
    const [a0, a1] = kbdIs0 ? [kbdMax, concX] : [concX, kbdMax];
    const rc = await waitTx(`layer 3 (US$ ${p.concUsd * net.concScale} of ${p.symbol}, US$ ${p.concLowUsd.toFixed(4)}–${p.concHighUsd.toFixed(4)})`, npm.mint({
      token0, token1, fee: C.POOL_FEE, tickLower: lower, tickUpper: upper,
      amount0Desired: a0, amount1Desired: a1, amount0Min: 0, amount1Min: 0, recipient: me, deadline: deadline() }));
    const m = minted(npm, rc);
    Object.assign(done, { concId: m.id, concTicks: [lower, upper],
      concKbd: ethers.formatEther(kbdIs0 ? m.amount0 : m.amount1), concCoin: ethers.formatEther(kbdIs0 ? m.amount1 : m.amount0) });
    console.log(`  layer 3 #${m.id}: ${done.concKbd} KBD + ${done.concCoin} ${p.symbol}`);
    save(d);
  }

  // 4) walls with the KBD left (minus KEEP_KBD)
  const todo = C.POOLS.filter((p) => p.wall && !d.pools[`KBD/${p.symbol}`].wallId);
  if (todo.length) {
    const bal = await retry("KBD balance", () => kbd.balanceOf(me));
    const keep = units(KEEP_KBD);
    if (bal <= keep) throw new Error(`only ${ethers.formatEther(bal)} KBD left for the walls`);
    let rest = bal - keep;
    await approve(kbdAddr, d.contracts.positionManager, "KBD");
    for (let i = 0; i < todo.length; i++) {
      const p = todo[i];
      const done = d.pools[`KBD/${p.symbol}`];
      const amount = i === todo.length - 1 ? rest : rest / BigInt(todo.length - i);
      rest -= amount;
      const pool = await ethers.getContractAt("KambiodexV3Pool", done.pool);
      const current = Number((await retry("slot0", () => pool.slot0())).tick);
      const kbdIs0 = done.kbdIsToken0;
      const lower = kbdIs0 ? up(priceToTick(C.WALL_LOW_USD / p.priceUsd)) : up(priceToTick(p.priceUsd / C.WALL_HIGH_USD));
      const upper = kbdIs0 ? down(priceToTick(C.WALL_HIGH_USD / p.priceUsd)) : down(priceToTick(p.priceUsd / C.WALL_LOW_USD));
      if (kbdIs0 ? lower <= current : upper > current) throw new Error(`KBD/${p.symbol}: the wall must start above the price`);
      const xAddr = d.tokens[p.symbol];
      const [token0, token1] = kbdIs0 ? [kbdAddr, xAddr] : [xAddr, kbdAddr];
      const rc = await waitTx(`\nKBD/${p.symbol} wall ${Number(ethers.formatEther(amount)).toLocaleString("en-US")} KBD`, npm.mint({
        token0, token1, fee: C.POOL_FEE, tickLower: lower, tickUpper: upper,
        amount0Desired: kbdIs0 ? amount : 0n, amount1Desired: kbdIs0 ? 0n : amount, amount0Min: 0, amount1Min: 0, recipient: me, deadline: deadline() }));
      const m = minted(npm, rc);
      Object.assign(done, { wallId: m.id, wallTicks: [lower, upper], wallKbd: ethers.formatEther(kbdIs0 ? m.amount0 : m.amount1) });
      save(d);
    }
  }
  save(d);
  console.log(`\nKBD left in the launch wallet: ${ethers.formatEther(await kbd.balanceOf(me))}`);
  for (const p of C.POOLS) {
    const x = d.pools[`KBD/${p.symbol}`];
    console.log(`KBD/${p.symbol}: anchor #${x.anchorId} · layer 3 #${x.concId}${x.wallId ? ` · wall #${x.wallId}` : ""}`);
  }
}

function minted(npm, rc) {
  for (const log of rc.logs) {
    try {
      const ev = npm.interface.parseLog(log);
      if (ev && ev.name === "IncreaseLiquidity") return { id: Number(ev.args.tokenId), amount0: ev.args.amount0, amount1: ev.args.amount1 };
    } catch {}
  }
  throw new Error("position id not found");
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
