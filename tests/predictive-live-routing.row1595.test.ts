// Run with: pnpm exec tsx --test tests/predictive-live-routing.row1595.test.ts
// Live first-turn predictive routing (row 1595, specs/predictive-router-and-harness-rows1594-1596.md
// "Live wiring"). Fake providers only; no network.
import assert from "node:assert/strict";
import test from "node:test";
import {
  predictiveDecisionReceiptSchema,
  resolvePredictiveFirstTurn,
} from "../packages/shared/src/predictive-receipt.ts";
import {
  capabilityRegistryEntrySchema,
  predictiveRoutingSettingSchema,
  type CapabilityRegistryEntry,
  type PredictiveRoutingSetting,
} from "../packages/shared/src/predictive-routing.ts";

const taskModel = { providerId: "fixture", modelId: "fixture-model" };
const strongModel = { providerId: "fixture", modelId: "strong-model" };
const PROMPT = "UNIQUE-PROMPT-TEXT fix this bug in the parser";

function entry(
  overrides: Partial<CapabilityRegistryEntry> & Pick<CapabilityRegistryEntry, "model">,
): CapabilityRegistryEntry {
  return capabilityRegistryEntrySchema.parse({
    revision: "rev-2026-10-01",
    source: "https://example.com/model-card",
    qualifiedAt: "2026-10-19",
    location: "local",
    contextWindow: 32_768,
    modalities: ["text"],
    supportsTools: true,
    ...overrides,
  });
}

const qualified: PredictiveRoutingSetting = predictiveRoutingSettingSchema.parse({
  enabled: true,
  strategy: "max_intelligence",
  registry: [
    entry({ model: taskModel, measured: { ttftMs: 100 }, quality: { coding: 0.4 } }),
    entry({ model: strongModel, measured: { ttftMs: 300 }, quality: { coding: 0.95 } }),
  ],
});

const base = {
  prompt: PROMPT,
  candidates: [taskModel, strongModel],
  manualModel: taskModel,
  at: 1_700_000_000_000,
};

test("setting absent or off: identical selection and no receipt", () => {
  for (const setting of [undefined, null, { enabled: false } as PredictiveRoutingSetting]) {
    const resolved = resolvePredictiveFirstTurn({ ...base, setting });
    assert.deepEqual(resolved.model, taskModel);
    assert.equal(resolved.routed, false);
    assert.equal(resolved.receipt, undefined, "off writes no receipt");
  }
});

test("setting on with qualified fakes: the router pick is used and the receipt holds no prompt text", () => {
  const resolved = resolvePredictiveFirstTurn({ ...base, setting: qualified });
  assert.deepEqual(
    resolved.model,
    strongModel,
    "the stronger qualified model wins for coding work",
  );
  assert.equal(resolved.routed, true);
  assert.ok(resolved.receipt);
  assert.deepEqual(resolved.receipt.chosenModel, strongModel);
  assert.equal(resolved.receipt.applied, true);
  assert.equal(resolved.receipt.taskClass, "coding");
  assert.equal(predictiveDecisionReceiptSchema.safeParse(resolved.receipt).success, true);
  assert.ok(
    !JSON.stringify(resolved.receipt).includes("UNIQUE-PROMPT-TEXT"),
    "ids and numbers only",
  );
  assert.ok(!JSON.stringify(resolved.receipt).includes("parser"), "no prompt fragment either");
});

test("a manual pick always wins, and the receipt records the manual choice", () => {
  const resolved = resolvePredictiveFirstTurn({
    ...base,
    setting: qualified,
    manualOverride: true,
  });
  assert.deepEqual(resolved.model, taskModel);
  assert.equal(resolved.routed, false);
  assert.equal(resolved.receipt?.strategy, "manual");
  assert.deepEqual(resolved.receipt?.chosenModel, taskModel);
  const manualStrategy = resolvePredictiveFirstTurn({
    ...base,
    setting: { ...qualified, strategy: "manual" },
  });
  assert.deepEqual(manualStrategy.model, taskModel);
  assert.equal(manualStrategy.routed, false);
});

test("an empty or unqualified registry falls back to today's model", () => {
  const empty = resolvePredictiveFirstTurn({
    ...base,
    setting: predictiveRoutingSettingSchema.parse({ enabled: true }),
  });
  assert.deepEqual(empty.model, taskModel);
  assert.equal(empty.routed, false);
  assert.equal(empty.receipt?.applied, false);
  assert.match(empty.receipt?.reason ?? "", /hard constraints/u);
  assert.ok(empty.receipt?.candidates.every((candidate) => candidate.masked === "not-qualified"));

  const otherOnly = resolvePredictiveFirstTurn({
    ...base,
    setting: predictiveRoutingSettingSchema.parse({
      enabled: true,
      registry: [entry({ model: { providerId: "elsewhere", modelId: "other" } })],
    }),
  });
  assert.deepEqual(
    otherOnly.model,
    taskModel,
    "a qualified model outside the candidates is never substituted",
  );
  assert.equal(otherOnly.routed, false);
});

test("the router winning with the task's own model is not a route", () => {
  const resolved = resolvePredictiveFirstTurn({
    ...base,
    setting: predictiveRoutingSettingSchema.parse({
      enabled: true,
      strategy: "cost_saving",
      registry: qualified.registry,
    }),
    prompt: "say hi",
  });
  assert.equal(resolved.routed, false);
  assert.deepEqual(resolved.model, taskModel);
  assert.ok(resolved.receipt, "a consulted first turn still records its receipt");
});
