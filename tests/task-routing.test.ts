// Run with: pnpm exec tsx --test tests/task-routing.test.ts
// Pure parts of per-task model routing and review loops (specs/model-routing-and-review-loops.md):
// the setting's limits, the routing decision, the refusal check and the reviewers' answer parsers.
import assert from "node:assert/strict";
import test from "node:test";
import {
  activeTaskRoutingParts,
  isLeadTurnAvailable,
  isRefusalFinish,
  nextLeadTurnsUsed,
  normalizeTaskRouting,
  parseAdvisorReviewAnswer,
  parseSelfCritiqueAnswer,
  parseToolCallReviewAnswer,
  selectTaskRoute,
  taskRoutingSchema,
} from "../packages/shared/src/task-routing.ts";

const lead = { providerId: "strong", modelId: "lead" };
const planner = { providerId: "strong", modelId: "planner" };

test("the setting is strict and bounded", () => {
  assert.ok(taskRoutingSchema.safeParse({ lead: { model: lead, turns: 3 } }).success);
  assert.ok(!taskRoutingSchema.safeParse({ lead: { model: lead, turns: 0 } }).success);
  assert.ok(!taskRoutingSchema.safeParse({ lead: { model: lead, turns: 21 } }).success);
  assert.ok(!taskRoutingSchema.safeParse({ selfCritique: { maxRounds: 4 } }).success);
  assert.ok(!taskRoutingSchema.safeParse({ toolCallReview: { scope: "changes", instructions: "x".repeat(2_001) } }).success);
  assert.ok(!taskRoutingSchema.safeParse({ planner: { model: planner }, extra: true }).success, "unknown parts are refused");
  assert.ok(!taskRoutingSchema.safeParse({ advisorReview: { mode: "approve" } }).success);
});

test("an empty setting is off, and parts keep display order", () => {
  assert.equal(normalizeTaskRouting({}), null);
  assert.equal(normalizeTaskRouting(null), null);
  const routing = normalizeTaskRouting({ selfCritique: { maxRounds: 1 }, lead: { model: lead, turns: 2 } });
  assert.deepEqual(activeTaskRoutingParts(routing), ["lead", "selfCritique"]);
  assert.deepEqual(normalizeTaskRouting({ toolCallReview: { scope: "all", instructions: "" } }), { toolCallReview: { scope: "all" } });
});

test("lead turns, then planner/editor per step, else no routing", () => {
  const routing = { lead: { model: lead, turns: 2 }, planner: { model: planner } };
  assert.deepEqual(selectTaskRoute(routing, { leadTurn: true, stepIndex: 3, planMode: false }), { rule: "lead", model: lead });
  assert.deepEqual(selectTaskRoute(routing, { leadTurn: false, stepIndex: 0, planMode: false }), { rule: "planner", model: planner });
  assert.deepEqual(selectTaskRoute(routing, { leadTurn: false, stepIndex: 1, planMode: false }), { rule: "editor" });
  assert.deepEqual(selectTaskRoute(routing, { leadTurn: false, stepIndex: 4, planMode: true }), { rule: "planner", model: planner });
  assert.deepEqual(selectTaskRoute({ lead: { model: lead, turns: 1 } }, { leadTurn: false, stepIndex: 0, planMode: false }), {});
  assert.deepEqual(selectTaskRoute(null, { leadTurn: true, stepIndex: 0, planMode: true }), {});
});

test("lead turns are counted and survive a save of the same lead", () => {
  const routing = { lead: { model: lead, turns: 2 } };
  assert.equal(isLeadTurnAvailable(routing, 1), true);
  assert.equal(isLeadTurnAvailable(routing, 2), false);
  assert.equal(nextLeadTurnsUsed(routing, { ...routing, selfCritique: { maxRounds: 1 } }, 2), 2);
  assert.equal(nextLeadTurnsUsed(routing, { lead: { model: lead, turns: 3 } }, 2), 0);
  assert.equal(nextLeadTurnsUsed(routing, { lead: { model: planner, turns: 2 } }, 2), 0);
  assert.equal(nextLeadTurnsUsed(routing, null, 2), 0);
});

test("refusals are recognised from the finish reason", () => {
  assert.equal(isRefusalFinish("content-filter", undefined), true);
  assert.equal(isRefusalFinish("stop", "refusal"), true);
  assert.equal(isRefusalFinish("other", "guardrail_intervened"), true);
  assert.equal(isRefusalFinish("stop", "stop"), false);
  assert.equal(isRefusalFinish("length", undefined), false);
});

test("reviewer answers are parsed strictly; prose before the object and code fences are tolerated", () => {
  assert.deepEqual(parseAdvisorReviewAnswer('{"verdict":"ok","notes":""}'), { ok: true, value: { verdict: "ok", notes: "" } });
  assert.deepEqual(parseAdvisorReviewAnswer('Let me think. {"verdict":"block","notes":"No test."}'), {
    ok: true,
    value: { verdict: "block", notes: "No test." },
  });
  assert.equal(parseAdvisorReviewAnswer('{"verdict":"concern","notes":""}').ok, false, "a concern needs notes");
  assert.equal(parseAdvisorReviewAnswer('{"verdict":"approve","notes":"x"}').ok, false);
  assert.equal(parseAdvisorReviewAnswer("Looks fine.").ok, false);
  assert.deepEqual(parseToolCallReviewAnswer('```json\n{"decision":"block","reason":"Outside the request."}\n```'), {
    ok: true,
    value: { decision: "block", reason: "Outside the request." },
  });
  assert.equal(parseToolCallReviewAnswer('{"decision":"allow","reason":""}').ok, false);
  assert.equal(parseToolCallReviewAnswer('{"decision":"allow","reason":"ok","grant":true}').ok, false, "extra keys are refused");
  assert.equal(parseSelfCritiqueAnswer('{"satisfied":false,"violations":[]}').ok, false, "unsatisfied needs violations");
  assert.deepEqual(parseSelfCritiqueAnswer('<think>hm</think>{"satisfied":true,"violations":[]}'), {
    ok: true,
    value: { satisfied: true, violations: [] },
  });
});
