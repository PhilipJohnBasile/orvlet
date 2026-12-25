// Row 1121: the paged MLX key/value cache is reachable from Load options through Main to the
// engine's control `load`, and status shows it (specs/orvlet-engine-paged-kv-row-1121.md).
import assert from "node:assert/strict";
import test from "node:test";
import {
  hostOrvletEngineRequestSchema,
  orvletEngineStatusSchema,
  type OrvletEngineModel,
  type OrvletEngineStatus,
} from "../packages/shared/src/orvlet-engine.ts";
import {
  orvletEngineLoadOptionsSchema,
  orvletEnginePagedKVCacheProblem,
} from "../packages/shared/src/orvlet-engine-runtime.ts";
import { answerOrvletEngineRequest, createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import type { OrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import {
  DEFAULT_ENGINE_LOAD_CHOICES,
  engineLoadRequest,
  loadedModelDetails,
} from "../packages/ui/src/settings/local-models/engineRuntimeShared.ts";

function model(overrides: Partial<OrvletEngineModel> = {}): OrvletEngineModel {
  return {
    id: "mlx-community/Qwen3-0.6B-4bit",
    name: "Qwen3-0.6B-4bit",
    source: "huggingface",
    format: "mlx",
    path: "/m",
    sizeBytes: 1024 ** 3,
    kind: "chat",
    readiness: "ready",
    contextTokens: 40_960,
    ...overrides,
  };
}

function engineStatus(modelFields: Record<string, unknown> = {}): OrvletEngineStatus {
  return orvletEngineStatusSchema.parse({
    state: "ready",
    model: {
      id: "m",
      name: "m",
      format: "mlx",
      contextTokens: 4096,
      weightsBytes: 1,
      loadedAt: 1,
      loadSeconds: 1,
      supportsTools: true,
      kvBits: 16,
      ...modelFields,
    },
    memory: {
      budgetBytes: 1,
      availableBytes: 1,
      reservedBytes: 0,
      mlxActiveBytes: 0,
      mlxCacheBytes: 0,
      mlxPeakBytes: 0,
      physicalBytes: 1,
    },
    conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
    requestsServed: 0,
    requestsWaiting: 0,
    promptReuse: true,
    retainedPromptTokens: 0,
    lastReusedPromptTokens: 0,
    idleUnloadSeconds: 900,
  });
}

function fakeProcess(answers: Record<string, unknown>) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const process: OrvletEngineProcess = {
    pid: 4242,
    port: 50_002,
    version: "0.1.0",
    capabilities: [],
    async request(method, params) {
      calls.push({ method, params });
      return answers[method];
    },
    onStatus: () => () => {},
    onDownloads: () => () => {},
    onActivity: () => () => {},
    onExit: () => () => {},
    async stop() {},
  };
  return { process, calls };
}

test("Load options send pagedKVCache for an MLX model, alone or with an MLX draft", () => {
  const alone = engineLoadRequest(model(), { ...DEFAULT_ENGINE_LOAD_CHOICES, pagedKVCache: true });
  assert.deepEqual(alone.options, { pagedKVCache: true });
  assert.equal(alone.note, undefined);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse(alone.options).success, true);

  const drafted = engineLoadRequest(model(), {
    ...DEFAULT_ENGINE_LOAD_CHOICES,
    pagedKVCache: true,
    draftModel: "mlx-community/Qwen3-0.6B-small",
  });
  assert.equal(drafted.options.pagedKVCache, true);
  assert.equal(drafted.options.draftModel, "mlx-community/Qwen3-0.6B-small");
  assert.equal(orvletEngineLoadOptionsSchema.safeParse(drafted.options).success, true);

  assert.deepEqual(engineLoadRequest(model(), DEFAULT_ENGINE_LOAD_CHOICES).options, {}, "off by default");
});

test("conflicting choices leave the paged cache out with a note, and the schema refuses them", () => {
  for (const choices of [
    { kvBits: 8 as const },
    { kvCacheMode: "turbo-quant-balanced" as const },
    { mtpDepth: 1 },
    { parallel: 2 },
  ]) {
    const result = engineLoadRequest(model(), { ...DEFAULT_ENGINE_LOAD_CHOICES, pagedKVCache: true, ...choices });
    assert.equal(result.options.pagedKVCache, undefined, JSON.stringify(choices));
    assert.match(result.note ?? "", /paged KV cache|TurboQuant/u, JSON.stringify(choices));
  }
  for (const options of [
    { pagedKVCache: true, kvBits: 8 as const },
    { pagedKVCache: true, kvCacheMode: "turbo-quant-balanced" as const },
    { pagedKVCache: true, mtpDepth: 1 },
    { pagedKVCache: true, parallel: 2 },
    { pagedKVCache: true, contextShift: true },
  ]) {
    assert.equal(orvletEngineLoadOptionsSchema.safeParse(options).success, false, JSON.stringify(options));
    assert.ok(orvletEnginePagedKVCacheProblem(options));
  }
  const gguf = engineLoadRequest(model({ id: "g/x.gguf", format: "gguf" }), {
    ...DEFAULT_ENGINE_LOAD_CHOICES,
    pagedKVCache: true,
  });
  assert.equal(gguf.options.pagedKVCache, undefined);
  assert.match(gguf.note ?? "", /MLX text models/u);
});

test("Main forwards pagedKVCache to the engine load, and status shows the live pages", async () => {
  const fake = fakeProcess({ status: engineStatus(), load: engineStatus({ pagedKVCache: true, kvLivePages: 0 }) });
  const supervisor = createOrvletEngineSupervisor({
    executablePath: process.execPath,
    env: {},
    logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => fake.process,
  });
  const request = hostOrvletEngineRequestSchema.parse({
    type: "orvlet-engine-request",
    requestId: crypto.randomUUID(),
    operation: "load",
    model: "m",
    pagedKVCache: true,
  });
  const loaded = await answerOrvletEngineRequest(supervisor, request);
  assert.equal(loaded.ok, true);
  assert.deepEqual(fake.calls.find((call) => call.method === "load")?.params, { model: "m", pagedKVCache: true });
  await supervisor.dispose();

  const status = engineStatus({ pagedKVCache: true, kvLivePages: 1232 });
  assert.equal(status.model?.pagedKVCache, true);
  assert.equal(status.model?.kvLivePages, 1232);
  assert.ok(loadedModelDetails(status.model!).includes("paged KV cache (1232 pages)"));
  assert.equal(loadedModelDetails(engineStatus().model!).some((detail) => detail.includes("paged")), false);
});
