// Read-only check of a deployment: owner of the factory, KBD supply, pool prices in US$, Vault totals.
//
//   npx hardhat run scripts/04-check.js --network bscTestnet

const { ethers } = require("hardhat");
const C = require("./config");
const { load } = require("./lib");

async function main() {
  const d = load();
  const factory = await ethers.getContractAt("KambiodexV3Factory", d.contracts.factory);
  const kbd = await ethers.getContractAt("KambiodexToken", d.contracts.kbd);
  const vault = await ethers.getContractAt("KambiodexVault", d.contracts.vault);
  const collector = await ethers.getContractAt("KambiodexCollector", d.contracts.collector);

  const ok = (cond, label) => console.log(`${cond ? "✓" : "✗"} ${label}`);
  ok((await factory.owner()) === d.contracts.collector && (await factory.ownerLocked()), "factory owner = Collector (locked)");
  for (const [fee, sp] of [[100, 1], [500, 10], [3000, 60], [10000, 200]]) {
    ok(Number(await factory.feeAmountTickSpacing(fee)) === sp, `fee tier ${fee / 10000}% → tick spacing ${sp}`);
  }
  console.log(`KBD supply ${ethers.formatEther(await kbd.totalSupply())} · launch wallet ${ethers.formatEther(await kbd.balanceOf((d.launchWallet || process.env.LAUNCH_WALLET)))}`);

  for (const p of C.POOLS) {
    const info = d.pools[`KBD/${p.symbol}`];
    if (!info) continue;
    const pool = await ethers.getContractAt("KambiodexV3Pool", info.pool);
    const s = await pool.slot0();
    const sq = Number(s.sqrtPriceX96) / 2 ** 96;
    const price = sq * sq; // token1 per token0
    const kbdInX = info.kbdIsToken0 ? price : 1 / price;
    ok(Number(s.feeProtocol) === 102, `KBD/${p.symbol}: protocol 1/6 · KBD = US$ ${(kbdInX * p.priceUsd).toFixed(5)} · oracle slots ${s.observationCardinalityNext}`);
  }
  // where the 100,000,000 KBD are
  let inPools = 0n;
  for (const p of C.POOLS) {
    const info = d.pools[`KBD/${p.symbol}`];
    if (!info) continue;
    const b = await kbd.balanceOf(info.pool);
    inPools += b;
    console.log(`  KBD in the KBD/${p.symbol} pool: ${Number(ethers.formatEther(b)).toLocaleString("en-US")}`);
  }
  const inVault = await kbd.balanceOf(d.contracts.vault), inWallet = await kbd.balanceOf((d.launchWallet || process.env.LAUNCH_WALLET));
  const supply = await kbd.totalSupply();
  const inPersonal = d.personalKbd ? await kbd.balanceOf(d.personalKbd.wallet) : 0n;
  const fmt = (v) => Number(ethers.formatEther(v)).toLocaleString("en-US");
  ok(inPools + inVault + inWallet + inPersonal === supply, `pools ${fmt(inPools)} + Vault ${fmt(inVault)} + launch wallet ${fmt(inWallet)}${d.personalKbd ? ` + personal wallet ${fmt(inPersonal)}` : ""} = supply`);
  console.log(`Vault: ${ethers.formatEther(await vault.totalStaked())} KBD staked by ${await vault.stakerCount()} wallet(s), rewards received ${ethers.formatEther(await vault.totalRewardsReceived())}`);
  try {
    console.log(`Launch wallet can run the Collector: ${await collector.isEligible((d.launchWallet || process.env.LAUNCH_WALLET))} (stake ≈ US$ ${Number(ethers.formatEther(await collector.stakeValueUsd((d.launchWallet || process.env.LAUNCH_WALLET)))).toFixed(2)})`);
  } catch (e) {
    console.log(`Collector eligibility not available yet (${e.shortMessage || e.message}) — the TWAP needs 30 minutes of history`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
