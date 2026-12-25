// Row 2739: deterministic-first routing, model only for ambiguous, budget, kill switch.
import assert from "node:assert/strict";
import test from "node:test";
import { routeRequest, type RouterConfig } from "../src/intent-router.js";

let modelCalls = 0;
const base = (over: Partial<RouterConfig> = {}): RouterConfig => ({
  intents: [{ name: "limit", match: (t) => /limit/.test(t), answer: () => "3%" }],
  isAmbiguous: (t) => t.includes("vibe"),
  deterministicFallback: () => "fallback",
  model: async () => (modelCalls += 1, "model says"),
  budgetMs: 30,
  ...over,
});

test("recognised intent never calls the model", async () => {
  modelCalls = 0;
  assert.deepEqual(await routeRequest("what is the limit", base()), { path: "deterministic", intent: "limit", answer: "3%" });
  assert.equal(modelCalls, 0);
});
test("ambiguous uses model; timeout, failure and kill switch fall back", async () => {
  modelCalls = 0;
  assert.equal((await routeRequest("a vibe", base())).path, "model");
  const slow = await routeRequest("a vibe", base({ model: () => new Promise((r) => setTimeout(() => r("late"), 500)) }));
  assert.equal(slow.path, "fallback");
  assert.match(slow.reason!, /budget/);
  assert.match((await routeRequest("a vibe", base({ model: async () => { throw new Error("down"); } }))).reason!, /unavailable/);
  const before = modelCalls;
  assert.match((await routeRequest("a vibe", base({ modelEnabled: false }))).reason!, /kill switch/);
  assert.equal(modelCalls, before);
  assert.equal((await routeRequest("plain", base())).path, "fallback");
});
