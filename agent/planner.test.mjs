// Unit tests for planning and second-model review. No network, no API key: Claude is a stub.
//   npm run test:agent

import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import { createRequire } from "node:module";
import { makePlan, sellStep, fitToMandate, checkPlan, marketWeights, MODEL, REVIEW_MODEL } from "./planner.mjs";

const L = { maxWeightBps: 2500, minWeightBps: 500, maxTurnoverBps: 800, maxSlippageBps: 100, maxDeviationBps: 500, brakeDrawdownBps: 2000, brakeWindow: 8 };
const symbols = createRequire(import.meta.url)("../config/robinhood.js").assets.map((a) => a.symbol);

/** A vault worth $1,000 holding the given stock weights. */
function vaultAt(weights, brake = false) {
  const nav = 1_000_000_000n;
  return {
    limits: L, nav, brake, epoch: 1000, cash: 0n,
    assets: symbols.map((symbol, i) => ({ symbol, spot: 100_000_000n, ref: 100_000_000n, value: (nav * BigInt(weights[i] || 0)) / 10000n })),
  };
}
const CASH = symbols.map(() => 0);
const drafted = (w, reasoning = "Prices rose.") => ({
  stop_reason: "end_turn", model: MODEL, usage: {},
  parsed_output: { weights: symbols.map((symbol, i) => ({ symbol, bps: w[i] || 0 })), cash_bps: 10000 - w.reduce((a, b) => a + b, 0), reasoning },
});
const reviewed = (o = {}) => ({
  stop_reason: "end_turn", model: REVIEW_MODEL, usage: {},
  parsed_output: { limits: "pass", costs: "pass", reason_fits_data: "pass", verdict: "agree", note: "Looks sound.", ...o },
});
/** A stub client that answers each model from a queue and records the requests. */
function stub(byModel) {
  const calls = [];
  return { calls, beta: { messages: { parse: async (req, opt) => {
    calls.push({ req, opt });
    const next = byModel[req.model].shift();
    if (next instanceof Error) throw next;
    return next;
  } } } };
}
const run = (claude, v, extra = {}) => makePlan({ v, history: [], claude, ...extra });
const sum = (w) => w.reduce((a, b) => a + b, 0);

test("agreement seals the plan and says who reviewed it", async () => {
  const c = stub({ [MODEL]: [drafted([600])], [REVIEW_MODEL]: [reviewed()] });
  const p = await run(c, vaultAt(CASH));
  assert.deepEqual(p.weights.slice(0, 2), [600, 0]);
  assert.equal(p.review.outcome, "agreed");
  assert.equal(p.reasoning, `Prices rose.\n\nReviewed by ${REVIEW_MODEL}: agreed. Looks sound.`);
  assert.notEqual(MODEL, REVIEW_MODEL);
});

test("an objection holds the current mix and publishes both sides", async () => {
  const v = vaultAt([1000]);
  const c = stub({ [MODEL]: [drafted([1600])], [REVIEW_MODEL]: [reviewed({ verdict: "object", reason_fits_data: "fail", note: "No such price move." })] });
  const p = await run(c, v);
  assert.deepEqual(p.weights, marketWeights(v));
  assert.equal(p.review.outcome, "objected");
  assert.match(p.reasoning, /^Holding the current mix\. .*No such price move\.\n\nReasoning of the rejected plan: Prices rose\.$/s);
});

for (const check of ["limits", "costs", "reason_fits_data"]) {
  test(`"agree" with a failed ${check} check still holds`, async () => {
    const c = stub({ [MODEL]: [drafted([600])], [REVIEW_MODEL]: [reviewed({ [check]: "fail" })] });
    const p = await run(c, vaultAt(CASH));
    assert.equal(p.weights.at(-1), 10000);
    assert.equal(p.review.outcome, "objected");
  });
}

test("an objection with passing checks holds", async () => {
  const c = stub({ [MODEL]: [drafted([600])], [REVIEW_MODEL]: [reviewed({ verdict: "object" })] });
  assert.equal((await run(c, vaultAt(CASH))).weights.at(-1), 10000);
});

test("refused or unparseable reviews hold", async () => {
  for (const bad of [{ ...reviewed(), stop_reason: "refusal" }, { ...reviewed(), parsed_output: null, stop_reason: "max_tokens" }, new Anthropic.AnthropicError("bad JSON")]) {
    const p = await run(stub({ [MODEL]: [drafted([600])], [REVIEW_MODEL]: [bad] }), vaultAt(CASH));
    assert.equal(p.weights.at(-1), 10000);
    assert.equal(p.review.outcome, "no answer");
  }
});

test("a failed review call seals nothing and the retry reuses the draft", async () => {
  const c = stub({ [MODEL]: [drafted([600])], [REVIEW_MODEL]: [new Anthropic.APIConnectionError({ message: "overloaded" }), reviewed()] });
  let draft;
  const extra = () => ({ draft, onDraft: (d) => { draft = d; } });
  await assert.rejects(run(c, vaultAt(CASH), extra()), /overloaded/);
  const p = await run(c, vaultAt(CASH), extra());
  assert.equal(p.review.outcome, "agreed");
  assert.equal(c.calls.filter((x) => x.req.model === MODEL).length, 1);
});

test("both models get the same market facts and the reviewer gets the plan", async () => {
  const c = stub({ [MODEL]: [drafted([600])], [REVIEW_MODEL]: [reviewed()] });
  await run(c, vaultAt(CASH));
  const [nav, rev] = c.calls.map((x) => x.req.messages[0].content);
  const facts = nav.split("\nReturn the target")[0];
  assert.ok(rev.startsWith(facts));
  assert.match(rev, /Plan that would be sealed \(bps\): .*CASH 9400/);
  assert.ok(c.calls.every((x) => x.opt.timeout <= 150_000 && x.opt.maxRetries === 1));
});

test("holding, the storm brake and mandate failures skip the review", async () => {
  const holdCall = stub({ [MODEL]: [drafted([])] });
  assert.equal((await run(holdCall, vaultAt(CASH))).review, null);
  const brake = stub({});
  assert.equal((await run(brake, vaultAt([500], true))).weights.at(-1), 10000);
  assert.equal(brake.calls.length, 0);
});

test("with the brake on: 60% in stocks reaches cash in three steps and no model is asked", async () => {
  const c = stub({});
  let w = [1500, 1500, 1500, 1500], steps = 0;
  while (sum(w) > 0) {
    const p = await run(c, vaultAt(w, true));
    assert.equal(sum(p.weights), 10000);
    assert.ok(p.weights.slice(0, 8).every((x, i) => x <= (w[i] || 0)));
    assert.ok(sum(w) - sum(p.weights.slice(0, 8)) <= 2300);
    w = p.weights.slice(0, 8); steps++;
  }
  assert.equal(steps, 3);
  assert.equal(c.calls.length, 0);
});

test("after a failed step it sells one stock per watch, each in turn", () => {
  const cur = [1500, 0, 1500, 0, 0, 0, 0, 2400, 4600];
  const sold = [0, 1, 2].map((t) => sellStep(cur, t).slice(0, 8).map((x, i) => (x < cur[i] ? i : -1)).filter((i) => i >= 0));
  assert.deepEqual(sold, [[0], [2], [7]]);
  assert.equal(sellStep(cur, 2)[7], 100);
  assert.deepEqual(sellStep([...CASH, 10000], 5), [...CASH, 10000]);
});

test("a stray closing brace is dropped from the published note", async () => {
  const c = stub({ [MODEL]: [drafted([600])], [REVIEW_MODEL]: [reviewed({ note: "Looks sound.}" })] });
  assert.equal((await run(c, vaultAt(CASH))).review.note, "Looks sound.");
});

test("long reviewer notes are shortened to 300 characters on one line", async () => {
  const c = stub({ [MODEL]: [drafted([600])], [REVIEW_MODEL]: [reviewed({ note: "a\nb " + "😀".repeat(900) })] });
  const p = await run(c, vaultAt(CASH));
  assert.equal([...p.review.note].length, 300);
  assert.ok(p.review.note.isWellFormed() && !p.review.note.includes("\n"));
});

test("several new positions open one at a time instead of never", () => {
  const cur = [...CASH, 10000];
  for (const t of [[1000, 1000], [1000, 1000, 1000, 1000], [600, 900]]) {
    const target = [...CASH, 0].map((_, i) => t[i] || 0); target[8] = 10000 - sum(t);
    let w = cur;
    for (let i = 0; i < 40; i++) { const next = fitToMandate(target, w, L); assert.equal(checkPlan(next, w, L, false), null); w = next; }
    assert.deepEqual(w, target, `reaches ${t}`);
  }
});

test("random targets and drifted mixes: every fitted plan is valid or a hold", () => {
  let x = 7; const rnd = (n) => (x = (x * 1103515245 + 12345) % 2147483648) % n;
  const mix = (legal) => {
    const w = CASH.slice(); let left = 10000;
    for (let i = 0; i < w.length; i++) { const t = rnd(3) ? 0 : legal ? 500 + rnd(2001) : rnd(2600); if (t <= left) { w[i] = t; left -= t; } }
    return [...w, left];
  };
  let moved = 0, bad = 0;
  for (let k = 0; k < 20000; k++) {
    const cur = mix(true), target = mix(true), w = fitToMandate(target, cur, L);
    if (checkPlan(w, cur, L, false)) bad++;
    else if (w.some((v, i) => v !== cur[i])) moved++;
  }
  assert.equal(bad, 0);
  assert.ok(moved > 19000, `moved ${moved}`);
});
