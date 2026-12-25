// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/predictive-routing.test.ts
// Live predictive routing admission (row 1595): the runtime side with a fake catalog, model
// builder and session store. The pure decision cases live in tests/predictive-live-routing.*.
import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@orvlet/contracts";
import {
  capabilityRegistryEntrySchema,
  emptyPredictiveOutcomeHistory,
  predictiveRoutingSettingSchema,
  recordPredictiveOutcome,
  type PredictiveOutcomeRecord,
  type PredictiveRoutingSetting,
} from "@orvlet/shared/predictive-routing";
import {
  admitPredictiveFirstTurn,
  predictiveReceiptExplanation,
  readPredictiveReceipt,
  recordPredictiveFirstTurnOutcome,
} from "../src/runtime/predictive-routing.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import type { RegularTurnLoopState } from "../src/runtime/methods/turn-loop-state.ts";

const taskModel = { providerId: "fixture", modelId: "fixture-model" };
const strongModel = { providerId: "fixture", modelId: "strong-model" };
const PROMPT = "UNIQUE-PROMPT-TEXT fix this bug";

function entry(model: typeof taskModel, coding: number) {
  return capabilityRegistryEntrySchema.parse({
    model,
    revision: "rev-2026-10-01",
    source: "https://example.com/model-card",
    qualifiedAt: "2026-10-19",
    location: "local",
    contextWindow: 32_768,
    modalities: ["text"],
    supportsTools: true,
    measured: { ttftMs: 200 },
    quality: { coding },
  });
}

const onSetting: PredictiveRoutingSetting = predictiveRoutingSettingSchema.parse({
  enabled: true,
  strategy: "max_intelligence",
  registry: [entry(taskModel, 0.4), entry(strongModel, 0.95)],
});

function fakeModel(model: typeof taskModel): Model {
  return model as unknown as Model;
}

function setup(setting: PredictiveRoutingSetting | undefined) {
  const entries = new Map<string, unknown>();
  const saves: string[] = [];
  const store = {
    sessionEntries: async ({ type }: { type: string }) =>
      entries.has(type) ? [{ data: entries.get(type) }] : [],
    saveSessionEntry: async (entryRecord: { type: string; data: unknown }) => {
      saves.push(entryRecord.type);
      entries.set(entryRecord.type, entryRecord.data);
    },
  };
  const runtime = {
    config: { predictiveRouting: setting },
    turnNumber: 0,
    sessionId: "session-1",
    sessionStore: store,
    modelCatalogPort: {
      listModels: () => [
        { ...taskModel, reasoningLevels: ["none"], current: true },
        { ...strongModel, reasoningLevels: ["none"], current: false },
      ],
    },
    logger: undefined,
  } as unknown as AgentRuntimeInternal;
  const state = {
    input: PROMPT,
    model: fakeModel(taskModel),
    routingBaseModel: fakeModel(taskModel),
    events: [],
  } as unknown as RegularTurnLoopState;
  const switched: Array<typeof taskModel> = [];
  const explanations: Array<string[] | undefined> = [];
  const deps = {
    buildModel: async (_rt: AgentRuntimeInternal, _st: RegularTurnLoopState, model: typeof taskModel) =>
      fakeModel(model),
    switchModel: async (
      _rt: AgentRuntimeInternal,
      st: RegularTurnLoopState,
      next: Model,
      explanation?: string[],
    ) => {
      switched.push({ providerId: String(next.providerId), modelId: String(next.modelId) });
      explanations.push(explanation);
      st.model = next;
    },
    now: () => 42,
  };
  return { runtime, state, store, saves, switched, explanations, deps };
}

test("off: no receipt is written and the model is untouched", async () => {
  for (const setting of [undefined, { enabled: false } as PredictiveRoutingSetting]) {
    const f = setup(setting);
    await admitPredictiveFirstTurn(f.runtime, f.state, f.deps);
    assert.deepEqual(f.saves, []);
    assert.deepEqual(f.switched, []);
    assert.equal(String(f.state.model.modelId), "fixture-model");
  }
});

test("on: the first turn routes to the router pick and the receipt is stored first", async () => {
  const f = setup(onSetting);
  await admitPredictiveFirstTurn(f.runtime, f.state, f.deps);
  assert.deepEqual(f.saves, ["runtime/predictive_routing"]);
  assert.deepEqual(f.switched, [strongModel]);
  assert.equal(String(f.state.model.modelId), "strong-model");
  assert.equal(String(f.state.routingBaseModel?.modelId), "strong-model");
  const receipt = await readPredictiveReceipt(
    f.store as never,
    "session-1" as never,
  );
  assert.ok(receipt);
  assert.deepEqual(receipt.chosenModel, strongModel);
  assert.equal(receipt.applied, true);
  assert.equal(receipt.at, 42);
  assert.ok(!JSON.stringify(receipt).includes("UNIQUE-PROMPT-TEXT"));
});

test("a stored receipt and later turns never re-route", async () => {
  const f = setup(onSetting);
  await admitPredictiveFirstTurn(f.runtime, f.state, f.deps);
  // A retry of the same first turn in a fresh loop state (crash/continue) sees the receipt.
  const retryState = {
    input: PROMPT,
    model: fakeModel(taskModel),
    routingBaseModel: fakeModel(taskModel),
    events: [],
  } as unknown as RegularTurnLoopState;
  await admitPredictiveFirstTurn(f.runtime, retryState, f.deps);
  assert.equal(String(retryState.model.modelId), "fixture-model", "the stored receipt blocks a second consult");
  assert.equal(f.switched.length, 1);
  // A follow-up turn (turnNumber advanced, no receipt in a fresh store) is never routed either.
  const later = setup(onSetting);
  (later.runtime as { turnNumber: number }).turnNumber = 3;
  await admitPredictiveFirstTurn(later.runtime, later.state, later.deps);
  assert.deepEqual(later.saves, []);
  assert.deepEqual(later.switched, []);
});

test("a manual pick wins in the runtime: receipt records it, model stays", async () => {
  const f = setup(onSetting);
  (f.state as { manualModelPick?: boolean }).manualModelPick = true;
  await admitPredictiveFirstTurn(f.runtime, f.state, f.deps);
  assert.deepEqual(f.switched, []);
  assert.equal(String(f.state.model.modelId), "fixture-model");
  const receipt = await readPredictiveReceipt(f.store as never, "session-1" as never);
  assert.equal(receipt?.strategy, "manual");
  assert.deepEqual(receipt?.chosenModel, taskModel);
});

test("outcome history: the first turn's outcome is recorded for the chosen qualified revision", async () => {
  const f = setup(onSetting);
  const recorded: PredictiveOutcomeRecord[] = [];
  (f.runtime.config as { predictiveOutcomeRecorder?: unknown }).predictiveOutcomeRecorder =
    async (record: PredictiveOutcomeRecord) => {
      recorded.push(record);
    };
  await admitPredictiveFirstTurn(f.runtime, f.state, f.deps);
  await recordPredictiveFirstTurnOutcome(f.runtime, { outcome: "ok", latencyMs: 900, at: 99 });
  assert.deepEqual(recorded, [
    { model: strongModel, revision: "rev-2026-10-01", outcome: "ok", latencyMs: 900, at: 99 },
  ]);
  // A later turn never re-records the same receipt.
  (f.runtime as { turnNumber: number }).turnNumber = 1;
  await recordPredictiveFirstTurnOutcome(f.runtime, { outcome: "ok", latencyMs: 10, at: 100 });
  assert.equal(recorded.length, 1);
});

test("outcome history: setting off records nothing and stored history informs admission", async () => {
  const off = setup(undefined);
  const offRecorded: PredictiveOutcomeRecord[] = [];
  (off.runtime.config as { predictiveOutcomeRecorder?: unknown }).predictiveOutcomeRecorder =
    async (record: PredictiveOutcomeRecord) => {
      offRecorded.push(record);
    };
  await recordPredictiveFirstTurnOutcome(off.runtime, { outcome: "ok", at: 1 });
  assert.deepEqual(offRecorded, []);

  // Equal-quality registry: only history can break the tie toward the strong model.
  const tiedSetting: PredictiveRoutingSetting = predictiveRoutingSettingSchema.parse({
    enabled: true,
    strategy: "balanced",
    registry: [entry(taskModel, 0.8), entry(strongModel, 0.8)],
  });
  const f = setup(tiedSetting);
  let history = emptyPredictiveOutcomeHistory();
  for (let index = 0; index < 6; index += 1) {
    history = recordPredictiveOutcome(history, {
      model: strongModel,
      revision: "rev-2026-10-01",
      outcome: "ok",
      latencyMs: 150,
      at: index,
    });
  }
  (f.runtime.config as { predictiveOutcomeHistory?: unknown }).predictiveOutcomeHistory = history;
  await admitPredictiveFirstTurn(f.runtime, f.state, f.deps);
  assert.deepEqual(f.switched, [strongModel], "stored history re-ranks the qualified tie");
  const receipt = await readPredictiveReceipt(f.store as never, "session-1" as never);
  assert.ok(
    receipt?.candidates
      .find((row) => row.model.modelId === "strong-model")
      ?.reasons?.some((reason) => reason.includes("history 6 ok / 0 failed")),
    "the persisted receipt explains the history-driven pick",
  );
  // The timeline marker carries a display copy of that receipt (spec "Receipt in the task timeline").
  const explanation = f.explanations[0];
  assert.ok(explanation);
  assert.deepEqual(explanation, predictiveReceiptExplanation(receipt!));
  assert.match(explanation[0]!, /^Strategy balanced; coding task/u);
  assert.match(explanation[1]!, /^1\. fixture\/strong-model \(chosen\): score .*history 6 ok \/ 0 failed/u);
  assert.match(explanation[2]!, /^2\. fixture\/fixture-model: score /u);
  assert.ok(explanation.length <= 9 && explanation.every((line) => line.length <= 300));
  assert.ok(!explanation.join("\n").includes("UNIQUE-PROMPT-TEXT"), "no prompt text in the display copy");
});

test("an unbuildable winner leaves the turn on the task model", async () => {
  const f = setup(onSetting);
  await admitPredictiveFirstTurn(f.runtime, f.state, {
    ...f.deps,
    buildModel: async () => undefined,
  });
  assert.deepEqual(f.switched, []);
  assert.equal(String(f.state.model.modelId), "fixture-model");
  assert.deepEqual(f.saves, ["runtime/predictive_routing"], "the consult is still receipted");
});

// ── Row 1717: escalation classifier (specs/escalation-classifier.md) ──

function classifierPort(options: { promoted: boolean; escalate: boolean } | null) {
  const records: Array<Record<string, unknown>> = [];
  const artifactHash = "a".repeat(64);
  // A one-feature model: bias alone decides (weights zero), so the prediction is fixed.
  const artifact = {
    version: 1 as const,
    registrationHash: "b".repeat(64),
    featuresVersion: 1 as const,
    featureNames: [],
    weights: Array.from({ length: 14 }, () => 0),
    bias: options?.escalate ? 5 : -5,
    means: Array.from({ length: 14 }, () => 0),
    stds: Array.from({ length: 14 }, () => 1),
    trainedAt: 1,
    trainedOn: { examples: 20, positives: 10, decisionIds: [] },
  };
  return {
    records,
    port: {
      load: async () => (options ? { artifact, artifactHash, promoted: options.promoted, threshold: 0.5 } : undefined),
      record: async (record: Record<string, unknown>) => {
        records.push(record);
      },
    },
  };
}

test("row 1717: every consulted first turn is logged with numbers only; an unpromoted classifier only records (shadow)", async () => {
  const f = setup(onSetting);
  const classifier = classifierPort({ promoted: false, escalate: false });
  (f.runtime.config as Record<string, unknown>).escalationClassifier = classifier.port;
  await admitPredictiveFirstTurn(f.runtime, f.state, f.deps);
  assert.deepEqual(f.switched, [strongModel], "the router's decision applies unchanged");
  assert.equal(classifier.records.length, 1);
  const record = classifier.records[0]!;
  assert.equal(record.id, "session-1");
  assert.equal(record.routerEscalated, true);
  assert.deepEqual((record.shadow as { escalate: boolean }).escalate, false);
  assert.equal(record.applied, undefined);
  assert.ok(!JSON.stringify(record).includes("UNIQUE-PROMPT-TEXT"), "no prompt text is logged");
});

test("row 1717: a promoted classifier keeps the task's model when it predicts no escalation, and a manual pick still wins", async () => {
  const f = setup(onSetting);
  const classifier = classifierPort({ promoted: true, escalate: false });
  (f.runtime.config as Record<string, unknown>).escalationClassifier = classifier.port;
  await admitPredictiveFirstTurn(f.runtime, f.state, f.deps);
  assert.deepEqual(f.switched, [], "the escalation was vetoed");
  const receipt = await readPredictiveReceipt(f.store as never, "session-1" as never);
  assert.deepEqual(receipt?.chosenModel, taskModel);
  assert.match(receipt?.reason ?? "", /Escalation classifier \(promoted\)/u);
  assert.deepEqual((classifier.records[0]!.applied as { changed: boolean }).changed, true);

  const manual = setup(onSetting);
  (manual.state as unknown as { manualModelPick: boolean }).manualModelPick = true;
  const second = classifierPort({ promoted: true, escalate: true });
  (manual.runtime.config as Record<string, unknown>).escalationClassifier = second.port;
  await admitPredictiveFirstTurn(manual.runtime, manual.state, manual.deps);
  assert.deepEqual(manual.switched, []);
  assert.equal(second.records[0]!.manualOverride, true);
  assert.equal((second.records[0]!.applied as { changed: boolean }).changed, false);
});

test("row 1717: a promoted classifier escalates to the router's best other candidate when the router stayed", async () => {
  const stay: PredictiveRoutingSetting = predictiveRoutingSettingSchema.parse({
    enabled: true,
    strategy: "cost_saving",
    registry: [entry(taskModel, 0.9), entry(strongModel, 0.95)],
  });
  const f = setup(stay);
  const plain = setup(stay);
  await admitPredictiveFirstTurn(plain.runtime, plain.state, plain.deps);
  if (plain.switched.length > 0) return assert.fail("the fixture router should keep the task model under cost_saving");
  const classifier = classifierPort({ promoted: true, escalate: true });
  (f.runtime.config as Record<string, unknown>).escalationClassifier = classifier.port;
  await admitPredictiveFirstTurn(f.runtime, f.state, f.deps);
  assert.deepEqual(f.switched, [strongModel]);
  assert.equal(classifier.records[0]!.routerEscalated, false);
});
