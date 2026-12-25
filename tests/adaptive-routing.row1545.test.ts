// Run with: pnpm exec tsx --test tests/adaptive-routing.row1545.test.ts
// Pure parts of shadow-first adaptive routing (specs/shadow-adaptive-routing-row1545.md): the
// setting, the validity mask and budgets, the deterministic ranking and the outcome ledger.
import assert from "node:assert/strict";
import test from "node:test";
import {
  adaptiveCandidatesFor,
  adaptiveRoutingRevision,
  adaptiveRoutingSettingProblem,
  adaptiveRoutingSettingSchema,
  adaptiveStatsFromLedger,
  adaptiveStepOutcome,
  appendAdaptiveDecision,
  emptyAdaptiveRoutingLedger,
  maskAdaptiveCandidates,
  rankAdaptiveRoute,
  resolveAdaptiveDecision,
  sealUnresolvedAdaptiveDecisions,
  summarizeAdaptiveRouting,
  taskRoutingSchema,
  type AdaptiveDecisionRecord,
} from "../packages/shared/src/task-routing.ts";

const task = { providerId: "local", modelId: "small" };
const strong = { providerId: "local", modelId: "large" };
const lead = { providerId: "other", modelId: "lead" };

test("the setting is strict, bounded and needs a promotion for route and full", () => {
  assert.deepEqual(adaptiveRoutingSettingSchema.parse({ arm: "shadow" }), { arm: "shadow", maxSwitchesPerTurn: 2 });
  assert.equal(adaptiveRoutingSettingSchema.safeParse({ arm: "shadow", maxSwitchesPerTurn: 5 }).success, false);
  assert.equal(adaptiveRoutingSettingSchema.safeParse({ arm: "explore" }).success, false);
  assert.equal(adaptiveRoutingSettingSchema.safeParse({ arm: "route", promotion: { confirmed: false, at: 1 } }).success, false);
  assert.equal(taskRoutingSchema.safeParse({ planner: { model: strong }, adaptive: { arm: "shadow", extra: 1 } }).success, false);
  const route = adaptiveRoutingSettingSchema.parse({ arm: "route" });
  assert.equal(adaptiveRoutingSettingProblem(route, 2), "promotionRequired");
  assert.equal(adaptiveRoutingSettingProblem({ ...route, promotion: { confirmed: true, at: 1 } }, 2), null);
  assert.equal(adaptiveRoutingSettingProblem(adaptiveRoutingSettingSchema.parse({ arm: "shadow" }), 1), "noCandidates");
});

test("candidates are only the task's admitted models, in fixed order without duplicates", () => {
  const candidates = adaptiveCandidatesFor(task, { lead: { model: lead }, planner: { model: strong }, confidenceHandoff: { model: strong } });
  assert.deepEqual(candidates.map((entry) => [entry.source, entry.model.modelId]), [["editor", "small"], ["lead", "lead"], ["planner", "large"]]);
  assert.equal(adaptiveCandidatesFor(task, { planner: { model: task } }).length, 1, "a routing model equal to the task model adds nothing");
});

test("the mask refuses unavailable, stale, lead-locked and over-budget choices", () => {
  const candidates = adaptiveCandidatesFor(task, { lead: { model: lead }, planner: { model: strong } });
  const base = { candidates, currentModel: task, available: () => true, decidedRevision: "a", currentRevision: "a", switchesUsed: 0, maxSwitches: 2, stepLimitReached: false, leadTurn: false };
  assert.deepEqual(maskAdaptiveCandidates(base).map((entry) => entry.masked), [undefined, undefined, undefined]);
  assert.deepEqual(maskAdaptiveCandidates({ ...base, available: (model) => model.modelId !== "large" }).map((entry) => entry.masked), [undefined, undefined, "unavailable"]);
  assert.deepEqual(maskAdaptiveCandidates({ ...base, currentRevision: "b" }).map((entry) => entry.masked), ["stale", "stale", "stale"]);
  assert.deepEqual(maskAdaptiveCandidates({ ...base, switchesUsed: 2 }).map((entry) => entry.masked), [undefined, "budget", "budget"], "only staying is allowed");
  assert.deepEqual(maskAdaptiveCandidates({ ...base, stepLimitReached: true }).map((entry) => entry.masked), [undefined, "budget", "budget"]);
  assert.deepEqual(maskAdaptiveCandidates({ ...base, leadTurn: true, leadModel: lead, currentModel: lead }).map((entry) => entry.masked), ["lead-locked", undefined, "lead-locked"]);
});

test("ranking is deterministic; the static model wins without evidence; masked candidates are never chosen", () => {
  const candidates = adaptiveCandidatesFor(task, { planner: { model: strong } });
  const input = { arm: "route" as const, candidates, staticModel: strong, currentModel: task, stepIndex: 0, planMode: false };
  const first = rankAdaptiveRoute(input);
  assert.deepEqual(first, rankAdaptiveRoute(input), "same input, same decision");
  assert.deepEqual(first.policyModel, strong);
  assert.equal(first.agreesWithStatic, true);
  const masked = rankAdaptiveRoute({ ...input, candidates: candidates.map((entry) => (entry.model.modelId === "large" ? { ...entry, masked: "unavailable" as const } : entry)) });
  assert.deepEqual(masked.policyModel, task, "the masked static model is not chosen");
  assert.equal(masked.ranking.at(-1)?.masked, "unavailable");
  const none = rankAdaptiveRoute({ ...input, candidates: candidates.map((entry) => ({ ...entry, masked: "stale" as const })) });
  assert.deepEqual(none.policyModel, strong, "nothing valid: the static route applies");
  assert.match(none.reason ?? "", /static route/u);
});

test("verified outcomes move the ranking; full escalates after a failed step and route does not", () => {
  const candidates = adaptiveCandidatesFor(task, { planner: { model: strong } });
  const previousStep = { model: task, toolCalls: 1, failedToolCalls: 1 };
  const input = { candidates, staticModel: task, currentModel: task, stepIndex: 2, planMode: false, previousStep, consecutiveFailures: { [`local\u0000small`]: 1 }, stats: { [`local\u0000small`]: { ok: 0, failed: 1 }, [`local\u0000large`]: { ok: 1, failed: 0 } } };
  assert.deepEqual(rankAdaptiveRoute({ ...input, arm: "route" }).policyModel, task);
  const full = rankAdaptiveRoute({ ...input, arm: "full" });
  assert.deepEqual(full.policyModel, strong);
  assert.ok(full.ranking[0]!.reasons.includes("repair escalation"));
  // Strong evidence against the static model changes a route decision too.
  const evidence = rankAdaptiveRoute({ ...input, arm: "route", previousStep: undefined, consecutiveFailures: {}, stats: { [`local\u0000small`]: { ok: 0, failed: 40 }, [`local\u0000large`]: { ok: 40, failed: 0 } } });
  assert.deepEqual(evidence.policyModel, strong);
});

test("outcomes come only from tool results; the model's own claim never counts", () => {
  assert.equal(adaptiveStepOutcome({ toolCalls: 0, failedToolCalls: 0 }), null, "a final answer has no verified outcome");
  assert.equal(adaptiveStepOutcome({ toolCalls: 2, failedToolCalls: 0 }), "ok");
  assert.equal(adaptiveStepOutcome({ toolCalls: 2, failedToolCalls: 1 }), "failed");
});

test("the ledger resolves outcomes once, seals unresolved records after a restart and counts only resolved ones", () => {
  const record = (step: number, applied: boolean, chosen = task): AdaptiveDecisionRecord => ({ at: step, turn: "t1", step, arm: applied ? "route" : "shadow", revision: "r", staticModel: task, chosenModel: chosen, ranking: [], applied });
  let ledger = emptyAdaptiveRoutingLedger();
  ledger = appendAdaptiveDecision(ledger, record(0, false, strong));
  ledger = appendAdaptiveDecision(ledger, record(1, true, strong));
  ledger = appendAdaptiveDecision(ledger, record(2, false));
  ledger = resolveAdaptiveDecision(ledger, "t1", 0, "ok");
  ledger = resolveAdaptiveDecision(ledger, "t1", 1, "failed");
  assert.equal(resolveAdaptiveDecision(ledger, "t1", 1, "ok").records[1]!.outcome, "failed", "a resolved record is not resolved again");
  assert.deepEqual(adaptiveStatsFromLedger(ledger), { [`local\u0000small`]: { ok: 1, failed: 0 }, [`local\u0000large`]: { ok: 0, failed: 1 } }, "shadow counts the model that ran (static); route counts the chosen one");
  const sealed = sealUnresolvedAdaptiveDecisions(ledger);
  assert.equal(sealed.records[2]!.outcome, "unresolved");
  assert.equal(resolveAdaptiveDecision(sealed, "t1", 2, "ok").records[2]!.outcome, "unresolved", "a sealed record is never resolved later");
  assert.deepEqual(summarizeAdaptiveRouting(sealed), { decisions: 3, agreements: 1, applied: 1, resolved: 2 });
  let full = emptyAdaptiveRoutingLedger();
  for (let index = 0; index < 250; index += 1) full = appendAdaptiveDecision(full, record(index, false));
  assert.equal(full.records.length, 200, "at most 200 records");
  assert.equal(full.records[0]!.step, 50);
});

test("the revision ignores counters and history but follows every setting change", () => {
  const routing = { planner: { model: strong }, adaptive: { arm: "shadow" as const, maxSwitchesPerTurn: 2 } };
  const revision = adaptiveRoutingRevision(routing);
  assert.equal(adaptiveRoutingRevision({ ...routing, leadTurnsUsed: 3, adaptiveSummary: { decisions: 1 } }), revision);
  assert.notEqual(adaptiveRoutingRevision({ ...routing, adaptive: { ...routing.adaptive, maxSwitchesPerTurn: 3 } }), revision);
  assert.notEqual(adaptiveRoutingRevision({ planner: { model: task }, adaptive: routing.adaptive }), revision);
});
