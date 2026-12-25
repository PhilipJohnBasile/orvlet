// Run with: pnpm exec tsx --test tests/predictive-outcome-history.row1595.test.ts
// Outcome-history prediction (row 1595, specs/predictive-router-and-harness-rows1594-1596.md
// "Outcome-history prediction and policy surface"). Fake providers only; persistence uses a
// temp Personal provider-config file. No network, no Electron.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  NodeModelSelectionConfigRepository,
  NodePersonalProviderConfigRepository,
  decodeProviderConfigFile,
  encodeProviderConfigFile,
} from "../packages/provider-node/src/index.ts";
import { resolvePredictiveFirstTurn } from "../packages/shared/src/predictive-receipt.ts";
import {
  buildCapabilityRegistry,
  capabilityRegistryEntrySchema,
  classifyPredictiveRequest,
  emptyPredictiveOutcomeHistory,
  predictRoute,
  predictiveOutcomeHistorySchema,
  predictiveRoutingSettingSchema,
  recordPredictiveOutcome,
  PREDICTIVE_OUTCOME_HISTORY_MAX_ENTRIES,
  type CapabilityRegistryEntry,
  type PredictiveOutcomeHistory,
} from "../packages/shared/src/predictive-routing.ts";

const taskModel = { providerId: "fixture", modelId: "fixture-model" };
const strongModel = { providerId: "fixture", modelId: "strong-model" };
const REV = "rev-2026-10-01";

function entry(
  overrides: Partial<CapabilityRegistryEntry> & Pick<CapabilityRegistryEntry, "model">,
): CapabilityRegistryEntry {
  return capabilityRegistryEntrySchema.parse({
    revision: REV,
    source: "https://example.com/model-card",
    qualifiedAt: "2026-10-19",
    location: "local",
    contextWindow: 32_768,
    modalities: ["text"],
    supportsTools: true,
    ...overrides,
  });
}

function historyWith(
  model: typeof taskModel,
  revision: string,
  outcomes: Array<{ outcome: "ok" | "failed"; latencyMs?: number }>,
): PredictiveOutcomeHistory {
  let history = emptyPredictiveOutcomeHistory();
  outcomes.forEach((item, index) => {
    history = recordPredictiveOutcome(history, {
      model,
      revision,
      outcome: item.outcome,
      ...(item.latencyMs !== undefined ? { latencyMs: item.latencyMs } : {}),
      at: 1_000 + index,
    });
  });
  return history;
}

test("recording aggregates counts and latency per exact revision, immutably and within bounds", () => {
  const empty = emptyPredictiveOutcomeHistory();
  const history = historyWith(taskModel, REV, [
    { outcome: "ok", latencyMs: 100 },
    { outcome: "failed", latencyMs: 300 },
    { outcome: "ok" },
  ]);
  assert.deepEqual(empty.entries, [], "recording never mutates the input history");
  assert.equal(history.entries.length, 1);
  assert.deepEqual(history.entries[0], {
    model: taskModel,
    revision: REV,
    ok: 2,
    failed: 1,
    latencySamples: 2,
    latencyTotalMs: 400,
    lastAt: 1_002,
  });
  assert.equal(predictiveOutcomeHistorySchema.safeParse(history).success, true);

  // A different revision of the same model is a different entry.
  const two = recordPredictiveOutcome(history, {
    model: taskModel,
    revision: "rev-newer",
    outcome: "ok",
    at: 2_000,
  });
  assert.equal(two.entries.length, 2);

  // The entry cap evicts the least recently recorded revision, deterministically.
  let full = emptyPredictiveOutcomeHistory();
  for (let index = 0; index < PREDICTIVE_OUTCOME_HISTORY_MAX_ENTRIES + 5; index += 1) {
    full = recordPredictiveOutcome(full, {
      model: { providerId: "fixture", modelId: `model-${index}` },
      revision: REV,
      outcome: "ok",
      at: index,
    });
  }
  assert.equal(full.entries.length, PREDICTIVE_OUTCOME_HISTORY_MAX_ENTRIES);
  assert.ok(!full.entries.some((row) => row.model.modelId === "model-0"), "oldest evicted");
  assert.ok(
    full.entries.some(
      (row) => row.model.modelId === `model-${PREDICTIVE_OUTCOME_HISTORY_MAX_ENTRIES + 4}`,
    ),
    "newest kept",
  );
});

const features = classifyPredictiveRequest({ prompt: "fix this bug in the parser" });
const tiedRegistry = buildCapabilityRegistry([
  entry({ model: taskModel, measured: { ttftMs: 200 }, quality: { coding: 0.8 } }),
  entry({ model: strongModel, measured: { ttftMs: 200 }, quality: { coding: 0.8 } }),
]);

function decide(overrides: Partial<Parameters<typeof predictRoute>[0]>) {
  return predictRoute({
    features,
    candidates: [taskModel, strongModel],
    registry: tiedRegistry,
    strategy: "balanced",
    manualModel: taskModel,
    arm: "route",
    promotionConfirmed: true,
    ...overrides,
  });
}

test("history re-ranks only qualified candidates and names itself in the reasons", () => {
  const baseline = decide({});
  assert.deepEqual(baseline.chosenModel, taskModel, "tied scores keep the manual model first");

  const strongHistory = historyWith(
    strongModel,
    REV,
    Array.from({ length: 6 }, () => ({ outcome: "ok" as const, latencyMs: 150 })),
  );
  const decided = decide({ history: strongHistory });
  assert.deepEqual(decided.chosenModel, strongModel, "verified history breaks the tie");
  const strong = decided.ranking.find((row) => row.model.modelId === "strong-model")!;
  assert.ok(
    strong.reasons.some((reason) => reason.includes("history 6 ok / 0 failed")),
    `reasons explain the history effect: ${strong.reasons.join("; ")}`,
  );
  assert.ok(
    strong.reasons.some((reason) => reason.includes("history mean latency 150ms")),
    "observed latency replaces the qualification TTFT once sampled enough",
  );

  // Deterministic: the same inputs always produce the identical decision.
  assert.deepEqual(decide({ history: strongHistory }), decided);

  // A history of failures pushes the other way.
  const failing = historyWith(
    strongModel,
    REV,
    Array.from({ length: 6 }, () => ({ outcome: "failed" as const })),
  );
  assert.deepEqual(decide({ history: failing }).chosenModel, taskModel);
});

test("history cannot unmask a candidate, beat a manual pick, or substitute a model", () => {
  const perfect = historyWith(
    strongModel,
    REV,
    Array.from({ length: 20 }, () => ({ outcome: "ok" as const, latencyMs: 10 })),
  );
  // Strong model masked by a hard constraint (no tool support for a coding request).
  const maskedRegistry = buildCapabilityRegistry([
    entry({ model: taskModel, measured: { ttftMs: 200 }, quality: { coding: 0.8 } }),
    entry({
      model: strongModel,
      supportsTools: false,
      measured: { ttftMs: 200 },
      quality: { coding: 0.8 },
    }),
  ]);
  const maskedDecision = decide({ registry: maskedRegistry, history: perfect });
  assert.deepEqual(maskedDecision.chosenModel, taskModel, "perfect history never unmasks");
  assert.equal(
    maskedDecision.ranking.find((row) => row.model.modelId === "strong-model")?.masked,
    "tools",
  );

  // Manual strategy still returns the user's model unchanged.
  const manual = decide({ strategy: "manual", history: perfect });
  assert.deepEqual(manual.chosenModel, taskModel);
  assert.equal(manual.reason, "Manual choice");

  // History for a model outside the admitted candidates changes nothing.
  const outsider = historyWith(
    { providerId: "elsewhere", modelId: "other" },
    REV,
    Array.from({ length: 20 }, () => ({ outcome: "ok" as const })),
  );
  assert.deepEqual(decide({ history: outsider }).chosenModel, taskModel);
});

test("stale-revision history never applies to a re-qualified entry", () => {
  const staleHistory = historyWith(
    strongModel,
    "rev-old-checkpoint",
    Array.from({ length: 20 }, () => ({ outcome: "ok" as const, latencyMs: 10 })),
  );
  const decided = decide({ history: staleHistory });
  assert.deepEqual(
    decided.chosenModel,
    taskModel,
    "history recorded under a stale revision starts the new revision neutral",
  );
  const strong = decided.ranking.find((row) => row.model.modelId === "strong-model")!;
  assert.ok(!strong.reasons.some((reason) => reason.startsWith("history ")));
});

test("policy fields bound the effect: weight 0 is neutral, exploration is capped", () => {
  const strongHistory = historyWith(
    strongModel,
    REV,
    Array.from({ length: 6 }, () => ({ outcome: "ok" as const, latencyMs: 150 })),
  );
  const neutral = decide({ history: strongHistory, historyWeight: 0 });
  const baseline = decide({});
  const scoreOf = (decision: ReturnType<typeof decide>, modelId: string) =>
    decision.ranking.find((row) => row.model.modelId === modelId)?.score;
  assert.equal(
    scoreOf(neutral, "fixture-model"),
    scoreOf(baseline, "fixture-model"),
    "historyWeight 0 leaves other candidates untouched",
  );

  // Below the sample floor the reliability term is shrunk toward neutral.
  const thin = historyWith(strongModel, REV, [{ outcome: "ok", latencyMs: 150 }]);
  const thinDecision = decide({ history: thin });
  const thinStrong = thinDecision.ranking.find((row) => row.model.modelId === "strong-model")!;
  assert.ok(thinStrong.reasons.some((reason) => reason.includes("shrunk")));

  // Exploration: a bounded deterministic bonus for an under-sampled qualified candidate.
  const explored = decide({ explorationBound: 0.5 });
  const exploredStrong = explored.ranking.find((row) => row.model.modelId === "strong-model")!;
  assert.ok(exploredStrong.reasons.some((reason) => reason.startsWith("exploration +0.5")));
  assert.deepEqual(decide({ explorationBound: 0.5 }), explored, "exploration is deterministic");
  // Out-of-range policy values clamp inside the pure layer.
  const clamped = decide({ explorationBound: 99 });
  assert.equal(
    clamped.ranking.find((row) => row.model.modelId === "strong-model")?.score,
    exploredStrong.score,
  );
  // The setting schema refuses out-of-range policy outright.
  assert.equal(
    predictiveRoutingSettingSchema.safeParse({ enabled: true, explorationBound: 0.6 }).success,
    false,
  );
  assert.equal(
    predictiveRoutingSettingSchema.safeParse({ enabled: true, historyWeight: 3 }).success,
    false,
  );
});

test("first-turn resolution carries history reasons into the receipt; off records nothing", () => {
  const setting = predictiveRoutingSettingSchema.parse({
    enabled: true,
    strategy: "balanced",
    registry: [...tiedRegistry.values()],
  });
  const strongHistory = historyWith(
    strongModel,
    REV,
    Array.from({ length: 6 }, () => ({ outcome: "ok" as const, latencyMs: 150 })),
  );
  const resolved = resolvePredictiveFirstTurn({
    setting,
    prompt: "fix this bug in the parser",
    candidates: [taskModel, strongModel],
    manualModel: taskModel,
    history: strongHistory,
    at: 5_000,
  });
  assert.deepEqual(resolved.model, strongModel);
  const receiptStrong = resolved.receipt?.candidates.find(
    (row) => row.model.modelId === "strong-model",
  );
  assert.ok(
    receiptStrong?.reasons?.some((reason) => reason.includes("history 6 ok / 0 failed")),
    "the stored receipt explains the history-driven pick",
  );

  for (const offSetting of [undefined, predictiveRoutingSettingSchema.parse({ enabled: false })]) {
    const off = resolvePredictiveFirstTurn({
      setting: offSetting,
      prompt: "fix this bug in the parser",
      candidates: [taskModel, strongModel],
      manualModel: taskModel,
      history: strongHistory,
      at: 5_000,
    });
    assert.deepEqual(off.model, taskModel);
    assert.equal(off.receipt, undefined, "setting off: no receipt, history untouched");
  }
});

test("history round-trips through the Personal provider-config document and repository", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-predictive-history-"));
  try {
    const filePath = join(dir, "personal.json");
    await writeFile(
      filePath,
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerConfigRules: { providerRules: [] },
          modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
          predictiveRouting: { enabled: true },
        },
      }),
    );
    const personal = new NodePersonalProviderConfigRepository({
      filePath,
      pollingIntervalMs: false,
    });
    const repository = new NodeModelSelectionConfigRepository({ personalRepository: personal });
    assert.deepEqual(await repository.readPredictiveOutcomeHistory(), {
      version: 1,
      entries: [],
    });

    await repository.recordPredictiveOutcome({
      model: strongModel,
      revision: REV,
      outcome: "ok",
      latencyMs: 120,
      at: 7_000,
    });
    const stored = await repository.recordPredictiveOutcome({
      model: strongModel,
      revision: REV,
      outcome: "failed",
      latencyMs: 240,
      at: 8_000,
    });
    assert.deepEqual(stored.entries, [
      {
        model: strongModel,
        revision: REV,
        ok: 1,
        failed: 1,
        latencySamples: 2,
        latencyTotalMs: 360,
        lastAt: 8_000,
      },
    ]);

    // The bytes on disk carry the history next to the setting, and the codec round-trips them.
    const onDisk = JSON.parse(await readFile(filePath, "utf8"));
    assert.deepEqual(onDisk.config.predictiveOutcomeHistory, stored);
    assert.deepEqual(onDisk.config.predictiveRouting, { enabled: true, strategy: "balanced" });
    const decoded = decodeProviderConfigFile(onDisk);
    assert.deepEqual(decoded.predictiveOutcomeHistory, stored);
    assert.deepEqual(encodeProviderConfigFile(decoded), onDisk);

    // A fresh repository over the same file reads the same history back.
    repository.dispose();
    personal.dispose();
    const personal2 = new NodePersonalProviderConfigRepository({
      filePath,
      pollingIntervalMs: false,
    });
    const repository2 = new NodeModelSelectionConfigRepository({
      personalRepository: personal2,
    });
    assert.deepEqual(await repository2.readPredictiveOutcomeHistory(), stored);
    repository2.dispose();
    personal2.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a Personal file without history still parses and is rewritten without the field", () => {
  const file = {
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules: [] },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    },
  };
  const decoded = decodeProviderConfigFile(file);
  assert.equal(decoded.predictiveOutcomeHistory, undefined);
  assert.deepEqual(encodeProviderConfigFile(decoded), file);
});
