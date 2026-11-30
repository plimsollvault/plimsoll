// Plimsoll agent: once per 30-minute watch it asks Claude for target weights, checks them against
// the vault's mandate, has a second model review the plan (planner.mjs), seals the plan on chain, executes it after the reveal delay, and publishes
// the reasoning one watch later. The key it holds can only commit, execute and sync prices.
//
//   AGENT_KEY=0x...  VAULT_ADDRESS=0x...  ANTHROPIC_API_KEY=...  node agent/agent.mjs
//   DRY_RUN=1 prints the plan it would seal and sends nothing.

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { ethers } from "ethers";
import Anthropic from "@anthropic-ai/sdk";
import { makePlan, usd, MODEL, REVIEW_MODEL, REVIEWING } from "./planner.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const cfg = require("../config/robinhood.js");
const vaultAbi = require("../artifacts/contracts/PlimsollVault.sol/PlimsollVault.json").abi;

const RPC = process.env.ROBINHOOD_RPC || "https://rpc.nodeflare.app/robinhood/public";
const DRY = process.env.DRY_RUN === "1";
const STATE_DIR = process.env.STATE_DIR || path.join(here, "state");
const TICK_MS = 60_000;
const PLAN_WINDOW_S = 20 * 60; // only seal plans in the first 20 minutes of a watch
const BPS = 10_000;
const SYMBOLS = cfg.assets.map((a) => a.symbol);

if (!process.env.VAULT_ADDRESS) throw new Error("Set VAULT_ADDRESS to the deployed vault.");
if (!DRY && !process.env.AGENT_KEY) throw new Error("Set AGENT_KEY to the agent's private key, or run with DRY_RUN=1.");

const provider = new ethers.JsonRpcProvider(RPC, cfg.chainId, { staticNetwork: true });
const wallet = DRY ? null : new ethers.Wallet(process.env.AGENT_KEY.trim().startsWith("0x") ? process.env.AGENT_KEY.trim() : "0x" + process.env.AGENT_KEY.trim(), provider);
const vault = new ethers.Contract(process.env.VAULT_ADDRESS, vaultAbi, wallet || provider);
const claude = new Anthropic();
const HAS_BRAKE_CHECK = vault.interface.hasFunction("checkBrake"); // v3 vaults
fs.mkdirSync(STATE_DIR, { recursive: true });

const log = (...a) => console.log(new Date().toISOString(), ...a);
const statePath = (e) => path.join(STATE_DIR, `watch-${e}.json`);
const readState = (e) => { try { return JSON.parse(fs.readFileSync(statePath(e), "utf8")); } catch { return null; } };
const writeState = (e, s) => fs.writeFileSync(statePath(e), JSON.stringify(s, null, 2));
const historyPath = path.join(STATE_DIR, "prices.json");

// ----------------------------------------------------------------- reading the vault

async function readVault() {
  const [limitsRaw, n, w, cash, nav, supply, epoch, brake, paused, lastExec] = await Promise.all([
    vault.limits(), vault.assetCount(), vault.weights(), new ethers.Contract(cfg.usdg, ["function balanceOf(address) view returns (uint256)"], provider).balanceOf(vault.target),
    vault.navSpot(), vault.totalSupply(), vault.currentEpoch(), vault.brakeTripped(), vault.tradingPaused(), vault.lastExecutedEpoch(),
  ]);
  const limits = {
    maxWeightBps: Number(limitsRaw[0]), minWeightBps: Number(limitsRaw[1]), maxTurnoverBps: Number(limitsRaw[2]),
    maxSlippageBps: Number(limitsRaw[3]), maxDeviationBps: Number(limitsRaw[4]), brakeDrawdownBps: Number(limitsRaw[5]), brakeWindow: Number(limitsRaw[6]),
  };
  const assets = [];
  for (let i = 0; i < Number(n); i++) {
    const erc = new ethers.Contract(cfg.assets[i].token, ["function balanceOf(address) view returns (uint256)"], provider);
    const [spot, ref, bal] = await Promise.all([vault.spotPrice(i), vault.refPrice(i), erc.balanceOf(vault.target)]);
    const value = (bal * spot) / 10n ** 18n;
    assets.push({ symbol: SYMBOLS[i], spot, ref, bal, value });
  }
  return { limits, assets, targetWeights: w.map(Number), cash, nav, supply, epoch: Number(epoch), brake, paused, lastExec: Number(lastExec) };
}

function recordPrices(v) {
  let h = [];
  try { h = JSON.parse(fs.readFileSync(historyPath, "utf8")); } catch {}
  if (h.length && h[h.length - 1].e === v.epoch) return h; // a retry inside the same watch
  h.push({ e: v.epoch, t: Date.now(), p: Object.fromEntries(v.assets.map((a) => [a.symbol, usd(a.spot)])) });
  h = h.slice(-96); // two days of watches
  fs.writeFileSync(historyPath, JSON.stringify(h));
  return h;
}

// ----------------------------------------------------------------- one watch

// Drafts already paid for this watch, so a failed review call never buys a second draft.
const drafts = new Map();

async function plan(v) {
  for (const e of drafts.keys()) if (e < v.epoch) drafts.delete(e);
  const last = readState(v.epoch - 1);
  v.stuck = v.brake && !!last && !last.executed; // the previous brake step could not execute
  const p = await makePlan({ v, history: recordPrices(v), draft: drafts.get(v.epoch), onDraft: (d) => drafts.set(v.epoch, d), claude, log });
  return p && { ...p, nonce: ethers.hexlify(ethers.randomBytes(32)) };
}

const reasonHash = (r) => ethers.keccak256(ethers.toUtf8Bytes(r));
const commitHashOf = (e, p) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
  ["uint256", "uint16[]", "bytes32", "bytes32"], [e, p.weights, reasonHash(p.reasoning), p.nonce]));

async function send(label, fn) {
  if (DRY) { log(`[dry run] would ${label}`); return; }
  const tx = await fn();
  log(`${label}: ${cfg.explorer}/tx/${tx.hash}`);
  await tx.wait();
}

async function tick() {
  const v = await readVault();
  const now = (await provider.getBlock("latest")).timestamp; // chain time, not the server clock
  const intoWatch = now - v.epoch * 1800;
  if (v.paused) { log("trading is paused by the guardian or the holder vote"); return; }
  // nothing to manage yet: no Claude call, no gas
  if (v.supply === 0n && process.env.PLAN_WHEN_EMPTY !== "1") { agentStatus = "waiting for deposits"; log("vault is empty, waiting for the first deposit"); return; }
  agentStatus = "running";

  // keep reference prices tracking the market (bounded per watch by the contract)
  for (let i = 0; i < v.assets.length; i++) {
    const ref = Number(v.assets[i].ref), spot = Number(v.assets[i].spot);
    if (Math.abs(spot - ref) / ref > v.limits.maxDeviationBps / BPS / 2 && !DRY) {
      await send(`sync ${SYMBOLS[i]} reference price`, () => vault.syncRefPrice(i)).catch((e) => log("sync failed", e.shortMessage || e.message));
    }
  }

  // record the share price once per watch and let the storm brake trip, whether or not a plan follows
  if (HAS_BRAKE_CHECK && !v.brake && Number(await vault.lastNavEpoch()) < v.epoch) {
    await send(`check the storm brake for watch ${v.epoch}`, () => vault.checkBrake())
      .catch((e) => log("brake check failed", e.shortMessage || e.message));
    if (!DRY && (await vault.brakeTripped())) { log("the storm brake has tripped"); return; } // plan for it on the next tick
  }

  // 1. publish last watch's reasoning
  const prev = readState(v.epoch - 1);
  if (prev && prev.executed && !prev.revealed) {
    await send(`reveal reasoning for watch ${v.epoch - 1}`, () => vault.revealReason(v.epoch - 1, prev.reasoning))
      .then(() => { prev.revealed = true; writeState(v.epoch - 1, prev); })
      .catch((e) => log("reveal failed", e.shortMessage || e.message));
  }

  let s = readState(v.epoch);
  const onChainCommit = await vault.commitOf(v.epoch);

  // 2. seal a plan early in the watch
  if (!s && onChainCommit === ethers.ZeroHash && v.lastExec < v.epoch && intoWatch < PLAN_WINDOW_S) {
    const p = await plan(v);
    if (!p) { log(`no valid plan for watch ${v.epoch}`); return; }
    if (p.review) log(`watch ${v.epoch} review by ${p.review.model}: ${p.review.outcome}`, JSON.stringify(p.review.checks || {}), p.review.note);
    s = { epoch: v.epoch, ...p, commit: commitHashOf(v.epoch, p), executed: false, revealed: false };
    log(`watch ${v.epoch} plan`, JSON.stringify(Object.fromEntries([...SYMBOLS, "CASH"].map((k, i) => [k, p.weights[i]]))), "-", p.reasoning);
    if (DRY) return;
    writeState(v.epoch, s); // persist before sending, so a restart can still execute it
    await send(`commit watch ${v.epoch}`, () => vault.commit(s.commit));
    return;
  }

  // 3. execute once the reveal delay has passed
  if (s && !s.executed && onChainCommit === s.commit && v.lastExec < v.epoch) {
    const ct = Number(await vault.commitTime(v.epoch));
    if (now < ct + 245) return;
    try {
      await vault.execute.staticCall(s.weights, reasonHash(s.reasoning), s.nonce);
    } catch (e) {
      log(`execute for watch ${v.epoch} would revert (${e.shortMessage || e.message}); skipping this watch`);
      s.executed = false; s.skipped = true; writeState(v.epoch, s);
      return;
    }
    await send(`execute watch ${v.epoch}`, () => vault.execute(s.weights, reasonHash(s.reasoning), s.nonce));
    s.executed = true; writeState(v.epoch, s);
  }
}

// The indexer reads this file to show the agent's health in the console.
let agentStatus = "starting";
function heartbeat() {
  if (DRY) return;
  try { fs.writeFileSync(path.join(STATE_DIR, "heartbeat.json"), JSON.stringify({ at: Math.floor(Date.now() / 1000), status: agentStatus, review: REVIEWING ? REVIEW_MODEL : null })); } catch {}
}

async function main() {
  log(`Plimsoll agent on chain ${cfg.chainId}, vault ${vault.target}, model ${MODEL}, reviewer ${REVIEWING ? REVIEW_MODEL : "OFF"}${DRY ? " (dry run)" : ""}`);
  if (wallet) log(`agent address ${wallet.address}, gas balance ${ethers.formatEther(await provider.getBalance(wallet.address))} ETH`);
  for (;;) {
    try { await tick(); } catch (e) {
      if (e instanceof Anthropic.RateLimitError) { agentStatus = "Claude rate limited"; log("Claude rate limit, will retry next tick"); }
      else if (e instanceof Anthropic.APIError) { agentStatus = `Claude API error ${e.status}`; log(`Claude API error ${e.status}: ${e.message}`); }
      else { agentStatus = "error: " + (e.shortMessage || e.message).slice(0, 80); log("tick failed:", e.shortMessage || e.message); }
    }
    heartbeat();
    if (process.env.ONCE === "1") break;
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
}

main();
