// Run by the LAUNCH WALLET after 02-create-pools. Stakes STAKE_KBD (500,000 KBD) in the Vault —
// every KBD the launch wallet still holds after the pools. No purchase: the stake comes from the reserve.
//
//   npx hardhat run scripts/03-stake.js --network bscTestnet

const { ethers } = require("hardhat");
const C = require("./config");
const { load, save, waitTx, units, retry } = require("./lib");

async function main() {
  const d = load();
  const [signer] = await ethers.getSigners();
  if (signer.address !== (d.launchWallet || process.env.LAUNCH_WALLET)) {
    throw new Error(`Run this script with the launch wallet ${(d.launchWallet || process.env.LAUNCH_WALLET)} (current signer ${signer.address})`);
  }
  const kbd = await ethers.getContractAt("KambiodexToken", d.contracts.kbd);
  const vault = await ethers.getContractAt("KambiodexVault", d.contracts.vault);
  const amount = units(C.STAKE_KBD);
  const already = await retry("staked", () => vault.stakedOf(signer.address));
  if (already >= amount) {
    console.log(`Already staked: ${ethers.formatEther(already)} KBD`);
    return;
  }
  const bal = await retry("KBD balance", () => kbd.balanceOf(signer.address));
  if (bal < amount) throw new Error(`The launch wallet has ${ethers.formatEther(bal)} KBD, needs ${C.STAKE_KBD}`);
  if ((await retry("allowance", () => kbd.allowance(signer.address, d.contracts.vault))) < amount) {
    await waitTx("approve KBD for the Vault", kbd.approve(d.contracts.vault, ethers.MaxUint256));
  }
  await waitTx(`stake ${C.STAKE_KBD.toLocaleString("en-US")} KBD in the Vault`, vault.stake(amount));
  d.stake = { kbd: C.STAKE_KBD, ids: (await retry("ids", () => vault.stakeIdsOf(signer.address))).map(Number) };
  save(d);
  console.log(`Staked by the launch wallet: ${ethers.formatEther(await vault.stakedOf(signer.address))} KBD`);
  console.log(`KBD left in the wallet: ${ethers.formatEther(await kbd.balanceOf(signer.address))}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
