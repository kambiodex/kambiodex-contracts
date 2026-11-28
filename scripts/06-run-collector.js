// Runs the Collector on all bridge pools (needs ≥ US$ 200 of staked KBD and 30 minutes of price history).
//
//   npx hardhat run scripts/06-run-collector.js --network bscTestnet

const { ethers } = require("hardhat");
const { load } = require("./lib");

async function main() {
  const d = load();
  const [signer] = await ethers.getSigners();
  const collector = await ethers.getContractAt("KambiodexCollector", d.contracts.collector);
  const vault = await ethers.getContractAt("KambiodexVault", d.contracts.vault);
  const value = await collector.stakeValueUsd(signer.address);
  console.log(`Stake of ${signer.address} ≈ US$ ${Number(ethers.formatEther(value)).toFixed(2)}`);
  if (!(await collector.isEligible(signer.address))) throw new Error("Needs at least US$ 200 of staked KBD");

  const pools = Object.values(d.pools).map((p) => p.pool);
  const tx = await collector.run(pools);
  const rc = await tx.wait();
  for (const log of rc.logs) {
    try {
      const ev = collector.interface.parseLog(log);
      if (ev?.name === "Run") {
        const [, total, callerReward, burned, toVault] = ev.args;
        const f = (x) => Number(ethers.formatEther(x)).toFixed(4);
        console.log(`KBD distributed ${f(total)} → caller ${f(callerReward)} · burned ${f(burned)} · Vault ${f(toVault)}`);
      }
    } catch {}
  }
  console.log(`Pending rewards of ${signer.address}: ${ethers.formatEther(await vault.pendingOf(signer.address))} KBD (tx ${rc.hash})`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
