// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskRoutingDialog.test.ts
// specs/model-routing-and-review-loops.md "The setting": the Routing and review dialog's form maps
// to exactly the TaskRouting the agent validates, an all-off form turns routing off, and the
// timeline notices read the runtime's markers.
import assert from "node:assert/strict";
import test from "node:test";
import { taskRoutingSchema } from "@orvlet/shared/task-routing";
import { formFromRouting, routingFromForm, taskRoutingPartCount } from "../src/v4/composer/taskRoutingForm.js";
import { advisorChoiceValue } from "../src/v4/composer/V4ComposerAdvisorPicker.js";
import { taskRoutingMarkerLabel } from "../src/v4/taskRoutingMarkers.js";

const lead = { providerId: "strong", modelId: "big-model" };
const planner = { providerId: "local", modelId: "planner/v2" };

test("an empty form is off", () => {
  assert.equal(routingFromForm(formFromRouting(undefined)), null);
  assert.equal(taskRoutingPartCount(undefined), 0);
});

test("every part of the form maps to the setting and back", () => {
  const form = {
    ...formFromRouting(undefined),
    lead: advisorChoiceValue(lead),
    leadTurns: 3,
    planner: advisorChoiceValue(planner),
    advisorReview: "block" as const,
    toolReview: "changes" as const,
    toolReviewInstructions: "  Never touch migrations.  ",
    selfCritique: "2" as const,
  };
  const routing = routingFromForm(form);
  assert.deepEqual(routing, {
    lead: { model: lead, turns: 3 },
    planner: { model: planner },
    advisorReview: { mode: "block" },
    toolCallReview: { scope: "changes", instructions: "Never touch migrations." },
    selfCritique: { maxRounds: 2 },
  });
  assert.ok(taskRoutingSchema.safeParse(routing).success, "the command payload passes the protocol schema");
  assert.equal(taskRoutingPartCount(routing), 5);
  const back = formFromRouting({ ...routing!, leadTurnsUsed: 1 });
  assert.equal(back.planner, advisorChoiceValue(planner), "a model id with a slash survives the round trip");
  assert.equal(back.toolReviewInstructions, "Never touch migrations.");
});

test("the confidence parts map to the setting and back; thresholds are clamped (specs/confidence-aware-handoff.md)", () => {
  const form = {
    ...formFromRouting(undefined),
    pruning: "2" as const,
    pruningThreshold: 0.35,
    handoff: advisorChoiceValue(lead),
    handoffThreshold: 1.7,
  };
  const routing = routingFromForm(form);
  assert.deepEqual(routing, {
    confidencePruning: { threshold: 0.35, maxRetries: 2 },
    confidenceHandoff: { model: lead, threshold: 0.99 },
  });
  assert.ok(taskRoutingSchema.safeParse(routing).success);
  assert.equal(taskRoutingPartCount(routing), 2);
  const back = formFromRouting({ ...routing!, leadTurnsUsed: 0, confidenceReceipts: [] });
  assert.deepEqual([back.pruning, back.pruningThreshold, back.handoff, back.handoffThreshold], ["2", 0.35, advisorChoiceValue(lead), 0.99]);
  assert.equal(routingFromForm({ ...form, handoff: "off", pruning: "off" }), null);
});

test("lead turns are clamped to 1–20", () => {
  const form = { ...formFromRouting(undefined), lead: advisorChoiceValue(lead) };
  assert.equal(routingFromForm({ ...form, leadTurns: 0 })?.lead?.turns, 1);
  assert.equal(routingFromForm({ ...form, leadTurns: 99 })?.lead?.turns, 20);
  assert.equal(routingFromForm({ ...form, leadTurns: Number.NaN })?.lead?.turns, 1);
});

test("notices name the model, the rule and the review outcome", () => {
  const intl = {
    formatMessage: ({ id }: { id: string }, values: Record<string, string> = {}) =>
      `${id}(${Object.entries(values).map(([key, value]) => `${key}=${value}`).join(",")})`,
  };
  const modelLabel = (provider: string, model: string) => `${provider}/${model}`;
  assert.equal(
    taskRoutingMarkerLabel(
      { type: "modelRouted", fromProvider: "a", fromModel: "x", toProvider: "b", toModel: "y", rule: "planner" },
      { intl, modelLabel, modelSelectionView: null },
    ),
    "chat.modelRouted.planner(model=b/y,from=a/x)",
  );
  assert.equal(
    taskRoutingMarkerLabel({ type: "modelRefused", provider: "a", model: "x" }, { intl, modelLabel, modelSelectionView: null }),
    "chat.modelRefused.notice(model=a/x)",
    "without a retry handler the notice is plain text",
  );
  assert.equal(
    taskRoutingMarkerLabel(
      { type: "reviewLoop", kind: "tool_call", outcome: "blocked", summary: "Outside the request.", toolName: "Write" },
      { intl, modelLabel, modelSelectionView: null },
    ),
    "chat.reviewLoop.tool_call.blocked(summary=Outside the request.,round=1,tool=Write)",
  );
  assert.match(
    String(
      taskRoutingMarkerLabel(
        { type: "reviewLoop", kind: "advisor", outcome: "ok", summary: "", costUsd: 0.004 },
        { intl, modelLabel, modelSelectionView: null },
      ),
    ),
    /^chat\.reviewLoop\.advisor\.ok\(.*\) · \$0\.004/u,
  );
});

test("adaptive routing stays in shadow until the user promotes it (specs/shadow-adaptive-routing-row1545.md)", () => {
  const base = { ...formFromRouting(undefined), planner: advisorChoiceValue(planner) };
  assert.deepEqual(routingFromForm({ ...base, adaptive: "shadow" }, 5)?.adaptive, { arm: "shadow", maxSwitchesPerTurn: 2 });
  assert.deepEqual(routingFromForm({ ...base, adaptive: "full", adaptivePromotion: false }, 5)?.adaptive, { arm: "shadow", maxSwitchesPerTurn: 2 }, "an unpromoted Full is sent as shadow");
  const promoted = routingFromForm({ ...base, adaptive: "route", adaptivePromotion: true }, 5);
  assert.deepEqual(promoted?.adaptive, { arm: "route", maxSwitchesPerTurn: 2, promotion: { confirmed: true, at: 5 } });
  assert.ok(taskRoutingSchema.safeParse(promoted).success);
  const back = formFromRouting({ ...promoted!, leadTurnsUsed: 0 });
  assert.equal(back.adaptive, "route");
  assert.equal(back.adaptivePromotion, true);
  assert.equal(routingFromForm(back, 99)?.adaptive?.promotion?.at, 5, "the promotion time is kept across saves");
  assert.equal(routingFromForm({ ...base, adaptive: "off" }, 5)?.adaptive, undefined);
});
