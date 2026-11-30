// How one plan is made: the navigator (first model) drafts it, code fits it to the mandate, and the
// reviewer (second model) must agree before it is sealed. No agreement means the vault holds.

import { createRequire } from "node:module";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";

const cfg = createRequire(import.meta.url)("../config/robinhood.js");

export const MODEL = process.env.AGENT_MODEL || "claude-opus-5-5";
export const REVIEW_MODEL = process.env.REVIEW_MODEL || "claude-sonnet-5-5"; // REVIEW_MODEL=off disables the review
export const REVIEWING = REVIEW_MODEL !== "off";
const BPS = 10_000;
const BRAKE_STEP_BPS = 2_300; // sold per watch while the storm brake is on; the contract allows 2500
const SYMBOLS = cfg.assets.map((a) => a.symbol);

export const usd = (x) => Number(x) / 1e6;

export function marketWeights(v) {
  if (v.nav === 0n) return [...v.assets.map(() => 0), BPS];
  const w = v.assets.map((a) => Number((a.value * BigInt(BPS)) / v.nav));
  return [...w, BPS - w.reduce((s, x) => s + x, 0)];
}

// ----------------------------------------------------------------- mandate checks (mirror of the contract)

export function turnoverBps(target, current) {
  const moved = target.reduce((s, t, i) => s + Math.abs(t - current[i]), 0);
  return moved / 2;
}

export function checkPlan(w, current, limits) {
  const n = w.length - 1;
  if (w.some((x) => !Number.isInteger(x) || x < 0)) return "weights must be whole basis points";
  if (w.reduce((s, x) => s + x, 0) !== BPS) return "weights must add up to 10000";
  for (let i = 0; i < n; i++) {
    if (w[i] > limits.maxWeightBps) return `${SYMBOLS[i]} above the ${limits.maxWeightBps} cap`;
    if (w[i] !== 0 && w[i] < limits.minWeightBps) return `${SYMBOLS[i]} below the ${limits.minWeightBps} minimum`;
  }
  // the contract measures turnover in USDG; keep a 10% margin for price movement before execution
  if (turnoverBps(w, current) > limits.maxTurnoverBps * 0.9) return "turnover above the limit";
  return null;
}

/** Move from the current mix toward Claude's target only as far as the turnover limit allows. */
export function fitToMandate(target, current, limits) {
  const n = target.length - 1;
  const full = turnoverBps(target, current);
  const k = full === 0 ? 1 : Math.min(1, (limits.maxTurnoverBps * 0.85) / full);
  const w = target.map((t, i) => Math.round(current[i] + (t - current[i]) * k));
  for (let i = 0; i < n; i++) {
    w[i] = Math.min(w[i], limits.maxWeightBps);
    if (w[i] > 0 && w[i] < limits.minWeightBps) w[i] = target[i] > current[i] ? limits.minWeightBps : 0;
  }
  w[n] = BPS - w.slice(0, n).reduce((s, x) => s + x, 0);
  return checkPlan(w, current, limits) ? stepToward(target, current, limits) : w;
}

/**
 * Used when an even step breaks a rule, for example when opening several positions at once would
 * need the minimum weight in each. Takes the largest gaps first and leaves the rest for later
 * watches. Cash absorbs the difference, so turnover is the larger of total buys and total sells.
 */
function stepToward(target, current, limits) {
  const n = target.length - 1, { minWeightBps: min, maxWeightBps: max } = limits;
  const budget = Math.floor(limits.maxTurnoverBps * 0.85);
  const w = current.slice();
  const goal = target.slice(0, n).map((t) => (t < min ? 0 : Math.min(t, max)));
  const broken = (i) => w[i] > max || (w[i] > 0 && w[i] < min); // drifted outside the limits: fix first
  const order = goal.map((_, i) => i).sort((a, b) => broken(b) - broken(a) || Math.abs(goal[b] - current[b]) - Math.abs(goal[a] - current[a]));

  let sells = budget;
  for (const i of order) {
    if (goal[i] >= w[i]) continue;
    let to = Math.max(goal[i], w[i] - sells);
    if (to > 0 && to < min) to = w[i] >= min ? min : w[i]; // all the way out, or stop at the minimum
    sells -= w[i] - to;
    w[i] = to;
  }
  let buys = Math.min(budget, BPS - w.slice(0, n).reduce((s, x) => s + x, 0));
  for (const i of order) {
    if (goal[i] <= w[i]) continue;
    const to = Math.min(goal[i], w[i] + buys);
    if (to < min) continue; // not enough room to open it this watch
    buys -= to - w[i];
    w[i] = to;
  }
  w[n] = BPS - w.slice(0, n).reduce((s, x) => s + x, 0);
  return w;
}

// ----------------------------------------------------------------- asking Claude

const PlanSchema = z.object({
  weights: z.array(z.object({ symbol: z.enum(SYMBOLS), bps: z.number().int() })),
  cash_bps: z.number().int(),
  reasoning: z.string(),
});

const SYSTEM = `You set the target mix for Plimsoll, a shared vault of tokenized US stocks and USDG cash on Robinhood Chain.
Each 30-minute watch you return target weights in basis points (10000 = 100%).
The vault contract enforces these rules and rejects any plan that breaks them:
- Only the listed stocks plus cash. Weights are whole basis points and add up to 10000 with cash included.
- Each stock is either 0 or between the minimum and the maximum weight you are given.
- The mix may only move by the turnover limit per watch. Larger targets are scaled down toward the current mix before sealing.
Every trade pays the pool fee (0.3% to 1%) plus slippage, so small changes cost more than they are worth. Holding the current mix is a valid answer.
Your reasoning is published on chain one watch later, next to the outcome. Write it for the vault's holders: two to four plain sentences that name the main reason for the change, under 600 characters.`;

/** The facts both models see, word for word the same. */
function marketText(v, history) {
  const current = marketWeights(v);
  const rows = v.assets.map((a, i) => {
    const past = history.length > 1 ? history[0].p[a.symbol] : null;
    const chg = past ? ((usd(a.spot) / past - 1) * 100).toFixed(2) + "%" : "n/a";
    return `${a.symbol}: price $${usd(a.spot).toFixed(2)}, change over the last ${history.length} watches ${chg}, current weight ${current[i]} bps`;
  });
  return [
    `Watch ${v.epoch}. Vault value $${usd(v.nav).toFixed(2)}. Cash weight ${current[current.length - 1]} bps.`,
    `Limits: min ${v.limits.minWeightBps} bps, max ${v.limits.maxWeightBps} bps per stock, turnover ${v.limits.maxTurnoverBps} bps per watch. Storm brake: ${v.brake ? "ON" : "off"}.`,
    ...rows,
  ].join("\n");
}

function call(claude, { model, system, user, schema, timeout }) {
  return claude.beta.messages.parse({
    model,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default", // if a safety classifier declines, the server retries on a fallback model
    output_config: { effort: "medium", format: betaZodOutputFormat(schema) },
    system,
    messages: [{ role: "user", content: user }],
  }, { timeout, maxRetries: 1 }); // both calls must finish well before the watch ends
}

async function askNavigator(claude, v, history) {
  const msg = await call(claude, {
    model: MODEL, system: SYSTEM, schema: PlanSchema, timeout: 150_000,
    user: marketText(v, history) + "\nReturn the target weights for every listed stock, the cash weight, and your reasoning.",
  });
  if (msg.stop_reason === "refusal") throw new Error("Claude declined to plan this watch: " + (msg.stop_details?.explanation || ""));
  if (!msg.parsed_output) throw new Error("Claude returned no parseable plan (stop_reason " + msg.stop_reason + ")");
  const p = msg.parsed_output;
  const target = SYMBOLS.map((s) => p.weights.find((x) => x.symbol === s)?.bps ?? 0);
  target.push(p.cash_bps);
  return { target, reasoning: p.reasoning.slice(0, 1200), model: msg.model, usage: msg.usage };
}

// ----------------------------------------------------------------- the second model

const Check = z.enum(["pass", "fail"]);
const ReviewSchema = z.object({
  limits: Check,
  costs: Check,
  reason_fits_data: Check,
  verdict: z.enum(["agree", "object"]),
  note: z.string(),
});

const REVIEW_SYSTEM = `You review plans for Plimsoll, a shared vault of tokenized US stocks and USDG cash on Robinhood Chain.
Another model drafted the plan. You see the same market data it saw, its target, the plan that would be sealed, and its reasoning.
Judge three things:
- limits: the sealed plan respects the limits you are given. Each stock is 0 or between the minimum and maximum, weights add up to 10000 basis points, and turnover is within the limit.
- costs: the size of the change is worth its cost. Every trade pays a pool fee of 0.3% to 1% plus slippage. Reversing recent moves or making tiny changes fails; taking up an initial position from cash does not fail merely because it costs something.
- reason_fits_data: every factual claim in the reasoning is supported by the data shown. Claims about news, earnings, or prices that are not in the data fail.
The sealed plan is often a partial step toward the target, because code scales it to the turnover limit. That is expected and is not a fault.
Object when a check fails or you see another material fault. A different preference is not a fault: if the plan is defensible, agree.
If you object, the vault holds its current mix for this watch.
Your note is published on chain for the vault's holders one watch later: one or two plain sentences, under 300 characters.`;

async function askReviewer(claude, v, history, d, sealed) {
  const named = (w) => [...SYMBOLS, "CASH"].map((s, i) => `${s} ${w[i]}`).join(", ");
  const noAnswer = (m) => ({ outcome: "no answer", model: m?.model || REVIEW_MODEL, note: "The reviewer gave no usable answer.", usage: m?.usage });
  let msg;
  try {
    msg = await call(claude, {
      model: REVIEW_MODEL, system: REVIEW_SYSTEM, schema: ReviewSchema, timeout: 120_000,
      user: [
        marketText(v, history),
        `Target from the first model (bps): ${named(d.target)}`,
        `Plan that would be sealed (bps): ${named(sealed)}`,
        `Turnover of that plan: ${turnoverBps(sealed, marketWeights(v)).toFixed(0)} bps.`,
        `Reasoning from the first model:\n<reasoning>\n${d.reasoning}\n</reasoning>`,
      ].join("\n"),
    });
  } catch (e) {
    if (e instanceof Anthropic.APIError) throw e; // network, rate limit, outage: try again next tick
    return noAnswer(); // the reply did not match the schema
  }
  // No usable answer is not agreement.
  if (msg.stop_reason === "refusal" || !msg.parsed_output) return noAnswer(msg);
  const { verdict, note, ...checks } = msg.parsed_output;
  const agreed = verdict === "agree" && Object.values(checks).every((c) => c === "pass");
  return { outcome: agreed ? "agreed" : "objected", model: msg.model, checks, note: clip(note, 300), usage: msg.usage };
}

/** One line, without the stray closing brace models sometimes leave, shortened on whole characters. */
const clip = (s, n) => { const c = [...s.replace(/\s+/g, " ").replace(/[\s}]+$/, "").trim()]; return c.length > n ? c.slice(0, n - 1).join("") + "\u2026" : c.join(""); };

// ----------------------------------------------------------------- the plan

/**
 * One step toward cash under the storm brake: every stock shrinks by the same fraction. After a
 * step that could not execute, sell one stock per watch in turn, so a stuck one cannot block the rest.
 */
export function sellStep(current, turn = null) {
  const n = current.length - 1;
  const held = [...Array(n).keys()].filter((i) => current[i] > 0);
  const sell = new Set(turn === null ? held : held.length ? [held[turn % held.length]] : []);
  const total = [...sell].reduce((s, i) => s + current[i], 0);
  const k = total > BRAKE_STEP_BPS ? BRAKE_STEP_BPS / total : 1;
  const w = current.slice(0, n).map((x, i) => (sell.has(i) ? Math.ceil(x * (1 - k) - 1e-9) : x));
  return [...w, BPS - w.reduce((s, x) => s + x, 0)];
}

/**
 * Returns { weights, reasoning, model, review } or null when nothing valid can be sealed.
 * API failures throw, so the caller retries on the next tick and nothing is sealed meanwhile.
 * `draft` / `onDraft` let the caller keep the first model's answer across those retries.
 */
export async function makePlan({ v, history, draft, onDraft = () => {}, claude, log = () => {} }) {
  const current = marketWeights(v);
  const hold = (reasoning, extra) => {
    const w = fitToMandate(current, current, v.limits);
    return checkPlan(w, current, v.limits) ? null : { weights: w, reasoning, ...extra };
  };

  let d = draft;
  if (v.brake) {
    // selling toward cash is all the contract allows, so there is nothing to ask either model
    const w = sellStep(current, v.stuck ? v.epoch : null);
    return { weights: w, reasoning: "The storm brake is on, so the vault sells toward cash in steps until holders vote to restart.", model: "storm brake", review: null };
  }
  if (!d) {
    d = process.env.AGENT_MOCK_TARGET // local testing only: a fixed target instead of a Claude call
      ? { target: JSON.parse(process.env.AGENT_MOCK_TARGET), reasoning: "Test plan from AGENT_MOCK_TARGET.", model: "mock" }
      : await askNavigator(claude, v, history);
    onDraft(d);
  }

  const w = fitToMandate(d.target, current, v.limits);
  const problem = checkPlan(w, current, v.limits);
  if (problem) {
    log(`plan for watch ${v.epoch} failed the mandate (${problem}); falling back to holding the current mix`);
    return hold(`Holding the current mix. The proposed change failed a mandate check: ${problem}.`, { model: d.model, review: null });
  }
  // the mock and a plan that moves nothing are sealed without a review
  if (!REVIEWING || d.model === "mock" || w.every((x, i) => x === current[i])) return { weights: w, reasoning: d.reasoning, model: d.model, review: null };

  const { usage, ...review } = await askReviewer(claude, v, history, d, w);
  log(`tokens in/out: plan ${d.usage?.input_tokens}/${d.usage?.output_tokens}, review ${usage?.input_tokens}/${usage?.output_tokens}`);
  if (review.outcome === "agreed") return { weights: w, reasoning: `${d.reasoning}\n\nReviewed by ${review.model}: agreed. ${review.note}`, model: d.model, review };
  return hold(`Holding the current mix. The second model (${review.model}) did not agree to the plan. ${review.note}\n\nReasoning of the rejected plan: ${d.reasoning}`, { model: d.model, review });
}
