import assert from "node:assert/strict";
import test from "node:test";
import {
  orvletEngineMtpTuneReceiptSchema,
  orvletEngineMtpTuneRequestSchema,
  mtpTuneWithheldReasons,
} from "../packages/shared/src/orvlet-engine-runtime.js";
import { hostOrvletEngineRequestSchema, hostOrvletEngineResultSchema } from "../packages/shared/src/orvlet-engine.js";
import { createOrvletEngineMainBridge } from "../packages/desktop/src/host/orvletEngineMainBridge.js";
import { isMtpDepthReceiptCurrent } from "../packages/ui/src/settings/local-models/mtpDepthAutotune.js";
import { DEFAULT_ENGINE_LOAD_CHOICES, engineLoadRequest } from "../packages/ui/src/settings/local-models/engineRuntimeShared.js";

const counts = { roundCount: 4, draftTokenCount: 20, acceptedDraftTokenCount: 16,
  rejectedDraftTokenCount: 4, targetModelCallCount: 4, draftModelCallCount: 4,
  targetVerifiedTokenCount: 24, emittedTokenCount: 24 };
const sample = { outputTokens: 24, promptTokens: 128, generationTokensPerSecond: 10, durationMs: 2400 };
const receipt = () => ({ object: "orvlet.mtp-depth-autotune", version: "test", createdAt: "2026-10-04T00:00:00Z",
  model: "target", loadedAt: 1, settings: { promptTokens: 128, maxTokens: 128, runs: 2 },
  machine: { chip: "fixture", memoryBytes: 1024, osVersion: "fixture" },
  candidates: [{ depth: null, samples: [{ ...sample }, { ...sample }], medianGenerationTokensPerSecond: 10 },
    { depth: 1, samples: [{ ...sample, verification: counts }, { ...sample, verification: counts }], medianGenerationTokensPerSecond: 10 }],
  bestDepth: null });

test("receipt boundary preserves the real baseline, counts and ordinary-decoding tie winner", () => {
  const parsed = orvletEngineMtpTuneReceiptSchema.parse(receipt());
  assert.equal(parsed.bestDepth, null);
  assert.equal(parsed.candidates[0]!.depth, null);
  assert.equal(parsed.candidates[1]!.samples[0]!.verification!.draftTokenCount, 20);
});
test("receipt boundary rejects missing verifier counts, repeated depths, invented medians and winners", () => {
  const missing = receipt(); delete (missing.candidates[1]!.samples[0] as { verification?: unknown }).verification;
  assert.equal(orvletEngineMtpTuneReceiptSchema.safeParse(missing).success, false);
  const repeated = receipt(); repeated.candidates[1]!.depth = null;
  assert.equal(orvletEngineMtpTuneReceiptSchema.safeParse(repeated).success, false);
  const median = receipt(); median.candidates[1]!.medianGenerationTokensPerSecond = 99;
  assert.equal(orvletEngineMtpTuneReceiptSchema.safeParse(median).success, false);
  const winner = receipt(); (winner as { bestDepth: number | null }).bestDepth = 1;
  assert.equal(orvletEngineMtpTuneReceiptSchema.safeParse(winner).success, false);
});
test("tuning request stays bounded and carries one validated cancellation UUID", () => {
  const value = { model: "target", tuningId: "00000000-0000-4000-8000-000000000001", settings: { runs: 2 } };
  assert.equal(orvletEngineMtpTuneRequestSchema.safeParse(value).success, true);
  assert.equal(orvletEngineMtpTuneRequestSchema.safeParse({ ...value, settings: { runs: 1 } }).success, false);
  assert.equal(orvletEngineMtpTuneRequestSchema.safeParse({ ...value, settings: { promptTokens: 2049 } }).success, false);
  assert.equal(orvletEngineMtpTuneRequestSchema.safeParse({ ...value, tuningId: "other" }).success, false);
});
test("real Host bridge reaches bounded sweep and cancellation without leaking a credential", async () => {
  const requests: ReturnType<typeof hostOrvletEngineRequestSchema.parse>[] = [];
  const bridge = createOrvletEngineMainBridge({ postToMain(message) {
    requests.push(hostOrvletEngineRequestSchema.parse(message));
    queueMicrotask(() => bridge.handleResult(hostOrvletEngineResultSchema.parse({
      type: "orvlet-engine-result", requestId: message.requestId, ok: true,
      ...(message.operation === "tuneMTPDepth" ? {
        state: { process: "running", generation: 7 }, mtpTuning: receipt(),
      } : { mtpTuningCancelled: true }),
    })));
  } });
  const id = "00000000-0000-4000-8000-000000000001";
  const result = await bridge.tuneMTPDepth!({ model: "target", tuningId: id });
  assert.equal(result.state.generation, 7);
  assert.equal(result.receipt.bestDepth, null);
  assert.equal(await bridge.cancelMTPDepth!(id), true);
  assert.deepEqual(requests.map((request) => request.operation), ["tuneMTPDepth", "cancelMTPDepth"]);
  assert.equal(requests[1]!.tuningId, id);
  assert.equal(JSON.stringify(requests).includes("token"), false);
  bridge.dispose();
});
test("load bridge retains native MTP and the rest of the public profile", async () => {
  let sent: ReturnType<typeof hostOrvletEngineRequestSchema.parse> | undefined;
  const bridge = createOrvletEngineMainBridge({ postToMain(message) {
    sent = message;
    queueMicrotask(() => bridge.handleResult(hostOrvletEngineResultSchema.parse({
      type: "orvlet-engine-result", requestId: message.requestId, ok: true,
      state: { process: "running", generation: 1 },
    })));
  } });
  await bridge.load("target", 4096, { mtpDepth: 1, parallel: 1, prefillChunk: 128, flashAttention: "on" });
  assert.equal(sent?.mtpDepth, 1);
  assert.equal(sent?.parallel, 1);
  assert.equal(sent?.prefillChunk, 128);
  bridge.dispose();
});
test("a same-id reload cannot apply an earlier MTP receipt", () => {
  const measured = { model: "target", alias: "fast", loadedAt: 1, engineGeneration: 7 };
  const state = { process: "running", generation: 7, status: { model: { id: "target", alias: "fast", loadedAt: 1 } } } as never;
  assert.equal(isMtpDepthReceiptCurrent(measured, state), true);
  assert.equal(isMtpDepthReceiptCurrent({ ...measured, loadedAt: 2 }, state), false);
  assert.equal(isMtpDepthReceiptCurrent({ ...measured, engineGeneration: 8 }, state), false);
  assert.equal(isMtpDepthReceiptCurrent({ ...measured, alias: undefined }, state), false);
});
test("MTP load selection reaches an eligible MLX request and a GGUF load that carries its own MTP layers", () => {
  const model = { id: "target", format: "mlx", kind: "chat", contextTokens: 4096 } as never;
  const mlx = engineLoadRequest(model, { ...DEFAULT_ENGINE_LOAD_CHOICES, mtpDepth: 1 });
  assert.equal(mlx.options.mtpDepth, 1);
  // GGUF native MTP (specs/orvlet-engine-mtp-speculation.md, "GGUF target-native MTP"): the depth is sent;
  // a GGUF without MTP layers loads with ordinary decoding and its status says why.
  const gguf = engineLoadRequest({ ...(model as object), format: "gguf" } as never,
    { ...DEFAULT_ENGINE_LOAD_CHOICES, mtpDepth: 1 });
  assert.equal(gguf.options.mtpDepth, 1);
  assert.equal(gguf.note, undefined);
  const draft = engineLoadRequest({ ...(model as object), format: "gguf" } as never,
    { ...DEFAULT_ENGINE_LOAD_CHOICES, draftModel: "mlx/small" });
  assert.match(draft.note!, /no MLX draft model/u);
});

const reading = (thermalState = 0, dutyCycle = 1) =>
  ({ powerMode: "performance", dutyCycle, thermalState, lowPowerMode: false, powerSource: "ac" });
const conditioned = (worst: number) => {
  const value = receipt() as Record<string, any>;
  for (const candidate of value.candidates)
    for (const [index, entry] of candidate.samples.entries())
      entry.conditions = { start: reading(), end: reading(index === 1 && candidate.depth === 1 ? worst : 0) };
  value.trialOrder = [[0, 1], [1, 0]];
  value.conditions = { start: reading(), end: reading(worst), worstThermalState: worst, minimumDutyCycle: 1,
    lowPowerModeObserved: false, powerSources: ["ac"], powerModes: ["performance"],
    recommendationWithheld: worst === 2 ? ["thermal-serious"] : [] };
  return value;
};
test("receipt conditions (row 1115) are recomputed from the samples and withhold under thermal pressure", () => {
  assert.equal(orvletEngineMtpTuneReceiptSchema.safeParse(conditioned(1)).success, true);
  const serious = orvletEngineMtpTuneReceiptSchema.parse(conditioned(2));
  assert.deepEqual(mtpTuneWithheldReasons(serious), ["thermal-serious"]);
  const hidden = conditioned(2); hidden.conditions.recommendationWithheld = [];
  assert.equal(orvletEngineMtpTuneReceiptSchema.safeParse(hidden).success, false, "a hidden thermal event is rejected");
  const order = conditioned(1); order.trialOrder = [[0, 1], [0, 0]];
  assert.equal(orvletEngineMtpTuneReceiptSchema.safeParse(order).success, false);
  const missing = conditioned(1); delete missing.candidates[0].samples[0].conditions;
  assert.equal(orvletEngineMtpTuneReceiptSchema.safeParse(missing).success, false);
});
