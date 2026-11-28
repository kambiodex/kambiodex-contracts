const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const file = () => path.join(__dirname, "..", "deployments", `${network.name}.json`);

function load() {
  if (!fs.existsSync(file())) throw new Error(`No deployment for ${network.name}: run 01-deploy first`);
  return JSON.parse(fs.readFileSync(file()));
}

function save(data) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(data, null, 2) + "\n");
}

async function waitTx(label, txPromise) {
  const tx = await txPromise;
  const rc = await tx.wait(["hardhat", "localhost", "bscFork"].includes(network.name) ? 1 : 2);
  console.log(`  ✓ ${label} (${rc.hash}, gas ${rc.gasUsed})`);
  return rc;
}

/// 18-decimal amount from a JS number, without float noise beyond 12 decimals
const units = (n) => ethers.parseUnits(Number(n).toFixed(12), 18);

/// tick for a price expressed as token1 per token0 (same decimals)
const priceToTick = (p) => Math.log(p) / Math.log(1.0001);

const Q96 = 2n ** 96n;
/// sqrtPriceX96 for a price token1 per token0, with 1e-12 relative precision
function sqrtPriceX96(p) {
  const scaled = BigInt(Math.round(Math.sqrt(p) * 1e12));
  return (scaled * Q96) / 10n ** 12n;
}

/// Public RPCs are load-balanced: right after a transaction some nodes may still be a block behind.
/// Retries a read until it works (and, if given, until `ok(result)` is true).
async function retry(label, fn, ok = () => true, tries = 20) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fn();
      if (ok(r)) return r;
      last = new Error(`${label}: not ready yet`);
    } catch (e) {
      last = e;
    }
    await new Promise((res) => setTimeout(res, 3000));
  }
  throw last;
}

/// Waits until contract code exists at `address` on the node we are talking to
async function waitCode(address) {
  await retry(`code at ${address}`, () => ethers.provider.getCode(address), (c) => c && c !== "0x");
}

module.exports = { load, save, waitTx, units, priceToTick, sqrtPriceX96, retry, waitCode };
