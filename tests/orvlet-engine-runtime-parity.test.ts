// Orvlet Engine runtime parity (specs/orvlet-engine-runtime-parity.md): presets, load options and
// benchmark receipts across the shared schemas, Main's options and request answering, the Host bridge
// and the Local models page's pure helpers.
import assert from "node:assert/strict";
import test from "node:test";
import {
  hostOrvletEngineRequestSchema,
  hostOrvletEngineResultSchema,
  orvletEngineOptionsSchema,
  orvletEngineStatusSchema,
  type HostOrvletEngineRequest,
  type OrvletEngineModel,
  type OrvletEngineStatus,
} from "../packages/shared/src/orvlet-engine.ts";
import type { IPlatformService } from "../packages/shared/src/platform.ts";
import {
  exportOllamaModelfilePreset,
  importOllamaModelfilePreset,
} from "../packages/ui/src/settings/local-models/ollamaModelfileTransfer.ts";
import {
  describeOrvletEngineBenchmark,
  orvletEngineBenchmarkReceiptSchema,
  orvletEnginePresetProblems,
  orvletEnginePresetSchema,
  type OrvletEngineBenchmarkReceipt,
} from "../packages/shared/src/orvlet-engine-runtime.ts";
import {
  appSettingsPatchSchema,
  appSettingsSchema,
} from "../packages/shared/src/validationAppSettings.ts";
import {
  answerOrvletEngineRequest,
  buildOrvletEngineOptions,
  createOrvletEngineSupervisor,
} from "../packages/desktop/src/main/orvletEngine.ts";
import type { OrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { createOrvletEngineMainBridge } from "../packages/desktop/src/host/orvletEngineMainBridge.ts";
import {
  DEFAULT_ENGINE_LOAD_CHOICES,
  describePreset,
  draftCandidates,
  emptyPresetForm,
  engineLoadRequest,
  formToPreset,
  loadedModelDetails,
  presetToForm,
  savePreset,
} from "../packages/ui/src/settings/local-models/engineRuntimeShared.ts";

const GIB = 1024 ** 3;

function receipt(
  overrides: Partial<OrvletEngineBenchmarkReceipt> = {},
): OrvletEngineBenchmarkReceipt {
  return {
    object: "orvlet.benchmark",
    version: "0.1.0",
    createdAt: "2026-09-26T12:00:00Z",
    machine: { chip: "Apple M5 Max", memoryBytes: 128 * GIB, osVersion: "Version 27.0" },
    model: {
      id: "mlx-community/Qwen3-8B-4bit",
      format: "mlx",
      weightsBytes: 4 * GIB,
      contextTokens: 40_960,
      kvBits: 16,
    },
    settings: { promptTokens: 512, maxTokens: 128, runs: 3, temperature: 0, followUp: false },
    runs: [
      {
        promptTokens: 511,
        cachedTokens: 4,
        outputTokens: 128,
        timeToFirstTokenMs: 190,
        promptTokensPerSecond: 2_600,
        generationTokensPerSecond: 88.4,
        durationMs: 1_630,
      },
    ],
    summary: {
      medianTimeToFirstTokenMs: 190.4,
      medianPromptTokensPerSecond: 2_600.2,
      medianGenerationTokensPerSecond: 88.44,
    },
    ...overrides,
  };
}

function model(overrides: Partial<OrvletEngineModel> = {}): OrvletEngineModel {
  return {
    id: "mlx-community/Qwen3-8B-4bit",
    name: "Qwen3-8B-4bit",
    source: "huggingface",
    format: "mlx",
    path: "/m",
    sizeBytes: 4 * GIB,
    kind: "chat",
    readiness: "ready",
    contextTokens: 40_960,
    ...overrides,
  };
}

test("presets validate in the shared schema, and list problems are found before saving", () => {
  assert.equal(
    orvletEnginePresetSchema.safeParse({
      model: "m",
      alias: "fast-coder",
      temperature: 0.2,
      kvBits: 8,
    }).success,
    true,
  );
  for (const invalid of [
    { model: "m", alias: "has space" },
    { model: "m", temperature: 3 },
    { model: "m", kvBits: 2 },
    { model: "m", draftTokens: 9 },
    { model: "m", unknown: 1 },
    { model: "m", stopSequences: [""] },
    { model: "m", stopSequences: Array.from({ length: 17 }, (_, index) => `s${index}`) },
    { model: "m", systemPrompt: "bad\0prompt" },
    { model: "" },
  ]) {
    assert.equal(
      orvletEnginePresetSchema.safeParse(invalid).success,
      false,
      JSON.stringify(invalid),
    );
  }
  assert.deepEqual(
    orvletEnginePresetProblems([
      { model: "a", alias: "x" },
      { model: "b", alias: "x" },
      { model: "a" },
      { model: "a", topP: 0.5 },
      { model: "c", draftTokens: 2 },
      { model: "c", alias: "self", draftModel: "c" },
      { model: "d", alias: "q", draftModel: "e", kvBits: 8 },
    ]),
    [
      'Two presets are named "x".',
      "a has two sets of defaults.",
      "The defaults for c: draft tokens need a draft model.",
      'The preset "self": the draft model must differ from the model.',
      'The preset "q": a draft model needs a 16-bit key/value cache.',
    ],
  );
});

test("settings keep valid presets, drop an invalid stored list, and Main passes presets as an option", () => {
  const presets = [{ model: "m", alias: "fast", temperature: 0.1, keepLoaded: true }];
  assert.deepEqual(
    appSettingsSchema.parse({ orvletEnginePresets: presets }).orvletEnginePresets,
    presets,
  );
  assert.equal(
    appSettingsSchema.parse({ orvletEnginePresets: [{ model: "m", alias: "bad name" }] })
      .orvletEnginePresets,
    undefined,
  );
  assert.equal(appSettingsPatchSchema.safeParse({ orvletEnginePresets: [] }).success, true);
  const options = buildOrvletEngineOptions({ orvletEnginePresets: presets }, "/data", "/home/me");
  assert.deepEqual(options.presets, presets);
  assert.equal(orvletEngineOptionsSchema.safeParse(options).success, true);
  assert.equal(
    "presets" in buildOrvletEngineOptions({ orvletEnginePresets: [] }, "/data", "/home/me"),
    false,
  );
  assert.equal(
    "presets" in
      buildOrvletEngineOptions(
        { orvletEnginePresets: [{ model: "m", kvBits: 3 } as never] },
        "/data",
        "/home/me",
      ),
    false,
    "a list that no longer validates is left out whole",
  );
});

test("the status and Host messages carry presets, drafts, load options and benchmark receipts", () => {
  const status = orvletEngineStatusSchema.parse({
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
      alias: "fast",
      keepLoaded: true,
      idleUnloadSeconds: 0,
      draftModel: "d",
      draftTokens: 3,
      draftAcceptance: 0.61,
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
    presetErrors: ["The preset 'x' names y, which is not on this Mac."],
  });
  assert.equal(status.model?.draftAcceptance, 0.61);
  assert.deepEqual(loadedModelDetails(status.model!), [
    "preset fast",
    "draft d (61% accepted)",
    "kept loaded",
  ]);
  const base = { type: "orvlet-engine-request", requestId: crypto.randomUUID() } as const;
  assert.equal(
    hostOrvletEngineRequestSchema.safeParse({
      ...base,
      operation: "load",
      model: "m",
      kvBits: 8,
      draftModel: "d",
      draftTokens: 4,
    }).success,
    true,
  );
  assert.equal(
    hostOrvletEngineRequestSchema.safeParse({ ...base, operation: "load", model: "m", kvBits: 6 })
      .success,
    false,
  );
  assert.equal(
    hostOrvletEngineRequestSchema.safeParse({
      ...base,
      operation: "benchmark",
      promptTokens: 512,
      runs: 21,
    }).success,
    false,
  );
  assert.equal(
    hostOrvletEngineResultSchema.safeParse({
      type: "orvlet-engine-result",
      requestId: base.requestId,
      ok: true,
      benchmark: receipt(),
    }).success,
    true,
  );
  assert.equal(
    orvletEngineBenchmarkReceiptSchema.safeParse({ ...receipt(), object: "other" }).success,
    false,
  );
  assert.equal(
    describeOrvletEngineBenchmark(receipt({ draftAcceptance: 0.42 })),
    "Prefill 2,600 tok/s · generation 88.4 tok/s · first token 190 ms · draft acceptance 42% (median of 3 runs, 512 prompt tokens)",
  );
});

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

function engineStatus(): OrvletEngineStatus {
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
      kvBits: 8,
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

test("Main forwards load options and benchmarks, and a benchmark never starts the engine", async () => {
  const fake = fakeProcess({ status: engineStatus(), load: engineStatus(), benchmark: receipt() });
  let starts = 0;
  const supervisor = createOrvletEngineSupervisor({
    executablePath: process.execPath,
    env: {},
    logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => {
      starts += 1;
      return fake.process;
    },
  });
  const request = (
    extra: Omit<HostOrvletEngineRequest, "type" | "requestId">,
  ): HostOrvletEngineRequest => ({
    type: "orvlet-engine-request",
    requestId: crypto.randomUUID(),
    ...extra,
  });
  const idle = await answerOrvletEngineRequest(supervisor, request({ operation: "benchmark" }));
  assert.equal(idle.ok, false);
  assert.match(idle.error ?? "", /not running/u);
  assert.equal(starts, 0, "a benchmark does not start the engine");

  const loaded = await answerOrvletEngineRequest(
    supervisor,
    request({
      operation: "load",
      model: "m",
      contextTokens: 4096,
      kvBits: 8,
      draftModel: "d",
      draftTokens: 2,
    }),
  );
  assert.equal(loaded.ok, true);
  assert.deepEqual(fake.calls.find((call) => call.method === "load")?.params, {
    model: "m",
    contextTokens: 4096,
    kvBits: 8,
    draftModel: "d",
    draftTokens: 2,
  });
  const measured = await answerOrvletEngineRequest(
    supervisor,
    request({ operation: "benchmark", promptTokens: 256, runs: 2, followUp: true }),
  );
  assert.equal(measured.ok, true);
  assert.equal(measured.benchmark?.summary.medianGenerationTokensPerSecond, 88.44);
  assert.deepEqual(fake.calls.find((call) => call.method === "benchmark")?.params, {
    promptTokens: 256,
    runs: 2,
    followUp: true,
  });

  const bad = fakeProcess({ status: engineStatus(), benchmark: { object: "orvlet.benchmark" } });
  const second = createOrvletEngineSupervisor({
    executablePath: process.execPath,
    env: {},
    logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => bad.process,
  });
  await second.start();
  const refused = await answerOrvletEngineRequest(second, request({ operation: "benchmark" }));
  assert.equal(refused.ok, false, "a receipt that does not validate is refused");
  await supervisor.dispose();
  await second.dispose();
});

test("the Host bridge sends load options and returns a validated benchmark", async () => {
  const sent: HostOrvletEngineRequest[] = [];
  const bridge = createOrvletEngineMainBridge({ postToMain: (message) => sent.push(message) });
  const state = { process: "running" as const, generation: 1 };
  const loading = bridge.load("m", 8192, { kvBits: 4, draftModel: "d", draftTokens: 5 });
  bridge.handleResult({
    type: "orvlet-engine-result",
    requestId: sent[0]!.requestId,
    ok: true,
    state,
  });
  await loading;
  assert.equal(sent[0]!.kvBits, 4);
  assert.equal(sent[0]!.draftModel, "d");
  assert.equal(sent[0]!.draftTokens, 5);
  assert.equal(sent[0]!.contextTokens, 8192);
  const benchmark = bridge.benchmark({ runs: 2 });
  bridge.handleResult({
    type: "orvlet-engine-result",
    requestId: sent[1]!.requestId,
    ok: true,
    state,
    benchmark: receipt(),
  });
  assert.equal((await benchmark).receipt.model.id, "mlx-community/Qwen3-8B-4bit");
  assert.equal(sent[1]!.operation, "benchmark");
  assert.equal(sent[1]!.runs, 2);
  bridge.dispose();
});

test("Load options: GGUF takes only the context, a draft needs a 16-bit cache, drafts are smaller MLX models", () => {
  const large = model();
  const small = model({ id: "mlx-community/Qwen3-0.6B-4bit", sizeBytes: 0.3 * GIB });
  const gguf = model({ id: "g/x.gguf", format: "gguf", sizeBytes: GIB, contextTokens: 131_072 });
  assert.deepEqual(
    draftCandidates([large, small, gguf], large).map((item) => item.id),
    [small.id],
  );
  assert.deepEqual(engineLoadRequest(large, DEFAULT_ENGINE_LOAD_CHOICES), { options: {} });
  assert.deepEqual(
    engineLoadRequest(large, {
      context: "131072",
      kvBits: 16,
      draftModel: small.id,
      draftTokens: 4,
    }),
    {
      contextTokens: 40_960,
      options: { draftModel: small.id, draftTokens: 4 },
    },
  );
  const quantized = engineLoadRequest(large, {
    context: "auto",
    kvBits: 8,
    draftModel: small.id,
    draftTokens: 3,
  });
  assert.deepEqual(quantized.options, { kvBits: 8 });
  assert.match(quantized.note ?? "", /16-bit cache/u);
  const ggufRequest = engineLoadRequest(gguf, {
    context: "32768",
    kvBits: 4,
    draftModel: small.id,
    draftTokens: 3,
  });
  assert.deepEqual(ggufRequest.options, {});
  assert.equal(ggufRequest.contextTokens, 32_768);
  assert.match(ggufRequest.note ?? "", /GGUF/u);
});

test("Load options: a GGUF model drafts with a smaller GGUF chat model from the list (row 653)", () => {
  const mlxTarget = model();
  const mlxDraft = model({ id: "mlx-community/Qwen3-0.6B-4bit", sizeBytes: 0.3 * GIB });
  const target = model({ id: "library/fx/Qwen3-8B-Q8_0.gguf", format: "gguf", sizeBytes: 8.7 * GIB });
  const draft = model({ id: "lmstudio/Qwen3-0.6B-GGUF/Qwen3-0.6B-Q8_0.gguf", format: "gguf", sizeBytes: 0.8 * GIB });
  const embedding = model({ id: "g/bge.gguf", format: "gguf", kind: "embedding", sizeBytes: 0.1 * GIB });
  const models = [mlxTarget, mlxDraft, target, draft, embedding];
  // Candidates keep the target's format; without a target, both formats are offered.
  assert.deepEqual(draftCandidates(models, target).map((item) => item.id), [draft.id]);
  assert.deepEqual(draftCandidates(models, mlxTarget).map((item) => item.id), [mlxDraft.id]);
  assert.deepEqual(draftCandidates(models).map((item) => item.id), [mlxTarget.id, mlxDraft.id, target.id, draft.id]);
  const choices = { ...DEFAULT_ENGINE_LOAD_CHOICES, draftModel: draft.id, draftTokens: 4 };
  const paired = engineLoadRequest(target, choices, models);
  assert.deepEqual(paired.options, { draftModel: draft.id, draftTokens: 4 });
  assert.equal(paired.note, undefined);
  // One request at a time: the draft wins over parallel requests, as on MLX.
  const parallel = engineLoadRequest(target, { ...choices, parallel: 4 }, models);
  assert.deepEqual(parallel.options, { draftModel: draft.id, draftTokens: 4 });
  assert.match(parallel.note ?? "", /Parallel requests cannot be combined with a GGUF draft/u);
  // Native MTP, self-speculation and context shift keep their choice; the draft is left out.
  for (const conflict of [{ mtpDepth: 1 }, { selfSpeculation: "ngram-simple" as const }, { contextShift: true }]) {
    const request = engineLoadRequest(target, { ...choices, ...conflict }, models);
    assert.equal(request.options.draftModel, undefined);
    assert.match(request.note ?? "", /draft was left out/u);
  }
  // An MLX draft for a GGUF model, and a GGUF draft for an MLX model, are left out with a note.
  const crossed = engineLoadRequest(target, { ...choices, draftModel: mlxDraft.id }, models);
  assert.equal(crossed.options.draftModel, undefined);
  assert.match(crossed.note ?? "", /choose a GGUF draft/u);
  const mlxCrossed = engineLoadRequest(mlxTarget, { ...choices, draftModel: draft.id }, models);
  assert.equal(mlxCrossed.options.draftModel, undefined);
  assert.match(mlxCrossed.note ?? "", /GGUF draft was left out/u);
  // The MLX-only adaptive cut-off is not sent for a GGUF draft.
  const cutoff = engineLoadRequest(target, { ...choices, draftCutoff: "0.4" }, models);
  assert.equal(cutoff.options.draftMinContinueProbability, undefined);
  assert.match(cutoff.note ?? "", /fixed number of tokens/u);
});

test("the presets form round-trips, reports the first problem and refuses duplicate names", () => {
  const form = {
    ...emptyPresetForm("m"),
    alias: "fast",
    temperature: "0.2",
    systemPrompt: "Be concise.",
    stopSequences: '["END", "USER:"]',
    maxTokens: "512",
    context: "32768",
    kvBits: "8",
    keepLoaded: true,
    idleMinutes: "5",
  };
  const parsed = formToPreset(form);
  assert.ok("preset" in parsed);
  assert.deepEqual(parsed.preset, {
    model: "m",
    alias: "fast",
    systemPrompt: "Be concise.",
    stopSequences: ["END", "USER:"],
    temperature: 0.2,
    maxTokens: 512,
    contextTokens: 32_768,
    kvBits: 8,
    keepLoaded: true,
    idleUnloadSeconds: 300,
  });
  assert.deepEqual(formToPreset(presetToForm(parsed.preset)), parsed);
  assert.equal(
    describePreset(parsed.preset),
    "temperature 0.2 · system prompt · 2 stop sequences · max 512 tokens · 32K context · 8-bit KV cache · kept loaded · unloads after 5 min idle",
  );
  assert.deepEqual(formToPreset({ ...form, temperature: "hot" }), {
    error: "Temperature must be a number.",
  });
  assert.match(
    "error" in formToPreset({ ...form, alias: "has space" })
      ? (formToPreset({ ...form, alias: "has space" }) as { error: string }).error
      : "",
    /letters, digits/u,
  );
  assert.deepEqual(formToPreset({ ...form, model: "" }), { error: "Choose a model." });
  assert.ok(
    "error" in formToPreset({ ...form, stopSequences: "{}" }),
    "stop sequences must be a JSON array",
  );
  const saved = savePreset([], parsed.preset, -1);
  assert.ok("presets" in saved);
  assert.deepEqual(savePreset(saved.presets, parsed.preset, -1), {
    error: 'Two presets are named "fast".',
  });
  const edited = savePreset(saved.presets, { ...parsed.preset, temperature: 0.4 }, 0);
  assert.ok(
    "presets" in edited && edited.presets[0]!.temperature === 0.4,
    "editing replaces in place",
  );
  assert.equal(describePreset({ model: "m", idleUnloadSeconds: 0 }), "never unloads when idle");
});

test("Modelfile transfer updates only mapped draft fields and keeps cancellation harmless", async () => {
  const source = `FROM model-b\nPARAMETER top_p 0.8\nPARAMETER stop "END"\nSYSTEM Be concise.\n`;
  const bytes = new TextEncoder().encode(source);
  const files = {
    stat: async ({ path }: { path: string }) => ({
      path,
      size: bytes.byteLength,
      type: "file" as const,
    }),
    readFileRange: async ({ offset, length }: { path: string; offset: number; length: number }) =>
      bytes.subarray(offset, offset + length),
  };
  let selectedPath: string | null = "/fixture/Modelfile";
  let exported = "";
  const platform = {
    selectFile: async () => selectedPath,
    saveFile: async ({ data, suggestedName }: { data: ArrayBuffer; suggestedName: string }) => {
      assert.equal(suggestedName, "not-an-alias.Modelfile");
      exported = new TextDecoder().decode(data);
      return { success: true };
    },
  } as unknown as IPlatformService;
  const original = {
    ...emptyPresetForm("model-a"),
    alias: "fast",
    temperature: "0.2",
    topP: "0.5",
    kvBits: "8",
    keepLoaded: true,
    idleMinutes: "10",
  };

  const imported = await importOllamaModelfilePreset(
    original,
    ["model-a", "model-b"],
    files,
    platform,
  );
  assert.ok("form" in imported);
  if (!("form" in imported)) return;
  assert.equal(imported.form.model, "model-b");
  assert.equal(imported.form.temperature, "");
  assert.equal(imported.form.topP, "0.8");
  assert.equal(imported.form.stopSequences, '["END"]');
  assert.equal(imported.form.systemPrompt, "Be concise.");
  assert.equal(imported.form.alias, "fast");
  assert.equal(imported.form.kvBits, "8");
  assert.equal(imported.form.keepLoaded, true);
  assert.equal(imported.form.idleMinutes, "10");

  const saved = await exportOllamaModelfilePreset(
    { ...imported.form, alias: "not an alias", adapter: "not a valid adapter id" },
    platform,
  );
  assert.deepEqual(saved, { saved: true });
  assert.match(exported, /FROM model-b/u);
  assert.match(exported, /SYSTEM "Be concise\."/u);

  selectedPath = null;
  assert.deepEqual(
    await importOllamaModelfilePreset(original, ["model-a", "model-b"], files, platform),
    { cancelled: true },
  );
});

test("DRY sampling settings round-trip through the presets form and are validated", () => {
  const form = {
    ...emptyPresetForm("m"),
    alias: "no-loops",
    dryMultiplier: "0.8",
    dryBase: "1.75",
    dryAllowedLength: "2",
    dryPenaltyLastN: "-1",
  };
  const parsed = formToPreset(form);
  assert.ok("preset" in parsed);
  assert.deepEqual(parsed.preset, {
    model: "m",
    alias: "no-loops",
    dryMultiplier: 0.8,
    dryBase: 1.75,
    dryAllowedLength: 2,
    dryPenaltyLastN: -1,
  });
  assert.deepEqual(formToPreset(presetToForm(parsed.preset)), parsed);
  assert.equal(describePreset(parsed.preset), "DRY 0.8 base 1.75 after 2 window -1");
  assert.ok("error" in formToPreset({ ...form, dryBase: "0.5" }), "a base below 1 is refused");
  assert.ok(
    "error" in formToPreset({ ...form, dryAllowedLength: "1.5" }),
    "the allowed length is an integer",
  );
  assert.ok("error" in formToPreset({ ...form, dryPenaltyLastN: "-2" }));
});

test("parallel requests (specs/orvlet-engine-serving.md): presets, Main's load, and the batching status", async () => {
  const form = { ...emptyPresetForm("gguf-model"), alias: "shared", parallel: "4" };
  const parsed = formToPreset(form);
  assert.ok("preset" in parsed);
  assert.deepEqual(parsed.preset, { model: "gguf-model", alias: "shared", parallel: 4 });
  assert.deepEqual(formToPreset(presetToForm(parsed.preset)), parsed);
  assert.equal(describePreset(parsed.preset), "4 requests at once");
  assert.ok("error" in formToPreset({ ...form, parallel: "9" }), "at most 8 slots");
  assert.ok("error" in formToPreset({ ...form, parallel: "2.5" }), "slots are whole");
  assert.equal(
    hostOrvletEngineRequestSchema.safeParse({
      type: "orvlet-engine-request",
      requestId: crypto.randomUUID(),
      operation: "load",
      model: "m",
      parallel: 0,
    }).success,
    false,
  );

  const fake = fakeProcess({ status: engineStatus(), load: engineStatus() });
  const supervisor = createOrvletEngineSupervisor({
    executablePath: process.execPath,
    env: {},
    logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => fake.process,
  });
  const loaded = await answerOrvletEngineRequest(supervisor, {
    type: "orvlet-engine-request",
    requestId: crypto.randomUUID(),
    operation: "load",
    model: "m",
    parallel: 4,
  });
  assert.equal(loaded.ok, true);
  assert.deepEqual(fake.calls.find((call) => call.method === "load")?.params, {
    model: "m",
    parallel: 4,
  });
  await supervisor.dispose();

  const status = orvletEngineStatusSchema.parse({
    ...engineStatus(),
    waitingBackground: 1,
    batching: {
      slots: 4,
      running: 2,
      waiting: 0,
      peak: 4,
      steps: 10,
      sharedSteps: 6,
      sharedPromptTokens: 160,
      sharesPrefixes: true,
    },
  });
  assert.equal(status.batching?.running, 2);
  assert.equal(status.waitingBackground, 1);
});

test("flash attention (specs/orvlet-engine-runtime-parity.md): Load options, presets, Main and receipts", async () => {
  const gguf = model({ id: "bartowski/Llama-3.2-1B-Instruct-GGUF", format: "gguf" });
  const mlx = model();
  assert.deepEqual(
    engineLoadRequest(gguf, { ...DEFAULT_ENGINE_LOAD_CHOICES, flashAttention: "off" }).options,
    { flashAttention: "off" },
  );
  assert.deepEqual(
    engineLoadRequest(gguf, DEFAULT_ENGINE_LOAD_CHOICES).options,
    {},
    "automatic is not sent",
  );
  const mlxOff = engineLoadRequest(mlx, { ...DEFAULT_ENGINE_LOAD_CHOICES, flashAttention: "off" });
  assert.deepEqual(mlxOff.options, {}, "MLX always uses its fused kernel");
  assert.match(mlxOff.note ?? "", /fused attention kernel/u);

  const parsed = formToPreset({ ...emptyPresetForm("gguf-model"), flashAttention: "on" });
  assert.ok("preset" in parsed);
  assert.deepEqual(parsed.preset, { model: "gguf-model", flashAttention: "on" });
  assert.deepEqual(formToPreset(presetToForm(parsed.preset)), parsed);
  assert.equal(describePreset(parsed.preset), "flash attention on");
  assert.equal(
    orvletEnginePresetSchema.safeParse({ model: "m", flashAttention: "fast" }).success,
    false,
  );

  const fake = fakeProcess({ status: engineStatus(), load: engineStatus() });
  const supervisor = createOrvletEngineSupervisor({
    executablePath: process.execPath,
    env: {},
    logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => fake.process,
  });
  const loaded = await answerOrvletEngineRequest(supervisor, {
    type: "orvlet-engine-request",
    requestId: crypto.randomUUID(),
    operation: "load",
    model: "m",
    flashAttention: "off",
  });
  assert.equal(loaded.ok, true);
  assert.deepEqual(fake.calls.find((call) => call.method === "load")?.params, {
    model: "m",
    flashAttention: "off",
  });
  await supervisor.dispose();

  const status = orvletEngineStatusSchema.parse({
    ...engineStatus(),
    model: { ...engineStatus().model, flashAttention: "off", parallel: 2 },
  });
  assert.deepEqual(loadedModelDetails(status.model!).slice(0, 3), [
    "8-bit KV cache",
    "flash attention off",
    "2 requests at once",
  ]);
  const measured = receipt({ model: { ...receipt().model, flashAttention: "off" } });
  assert.ok(orvletEngineBenchmarkReceiptSchema.safeParse(measured).success);
  assert.match(describeOrvletEngineBenchmark(measured), /flash attention off/u);

  // The kernel each setting actually ran (specs/metal-flash-attention-toggle.md) is shown, for
  // automatic too, and an unsupported Metal head size names the CPU fallback.
  const resolved = orvletEngineStatusSchema.parse({
    ...engineStatus(),
    model: { ...engineStatus().model, attentionKernel: { kernel: "metal", fusedNodes: 16, headDim: 64 } },
  });
  assert.ok(loadedModelDetails(resolved.model!).includes("Metal flash attention kernel"));
  const cpu = orvletEngineStatusSchema.parse({
    ...engineStatus(),
    model: {
      ...engineStatus().model,
      flashAttention: "on",
      attentionKernel: { kernel: "cpu", fusedNodes: 5, headDim: 8, metalSupported: false },
    },
  });
  assert.ok(loadedModelDetails(cpu.model!).includes("flash attention on CPU (no Metal kernel for head size 8)"));
  // Attention placed on the CPU (no layers on Metal) does not blame a missing Metal kernel, and a
  // receipt from before the Engine asked Metal names no reason.
  const placed = orvletEngineStatusSchema.parse({
    ...engineStatus(),
    model: {
      ...engineStatus().model,
      flashAttention: "on",
      attentionKernel: { kernel: "cpu", fusedNodes: 16, headDim: 64, metalSupported: true },
    },
  });
  assert.ok(loadedModelDetails(placed.model!).includes("flash attention on CPU (attention placed on CPU)"));
  assert.ok(!loadedModelDetails(placed.model!).some((line) => /no Metal kernel/u.test(line)));
  const older = orvletEngineStatusSchema.parse({
    ...engineStatus(),
    model: { ...engineStatus().model, attentionKernel: { kernel: "cpu", fusedNodes: 16, headDim: 64 } },
  });
  assert.ok(loadedModelDetails(older.model!).includes("flash attention on CPU"));
  // Partial Metal support (a chip whose Metal supports only some fused nodes) is never shown as
  // "no Metal kernel" (row 1105 verifier g1); a mixed split names its reason the same way.
  const kernelDetails = (attentionKernel: Record<string, unknown>) =>
    loadedModelDetails(
      orvletEngineStatusSchema.parse({ ...engineStatus(), model: { ...engineStatus().model, flashAttention: "on", attentionKernel } })
        .model!,
    );
  const partialCpu = kernelDetails({ kernel: "cpu", fusedNodes: 16, headDim: 64, metalSupported: false, metalCapableNodes: 8 });
  assert.ok(partialCpu.includes("flash attention on CPU (Metal kernel for only 8 of 16 attention nodes)"));
  assert.ok(!partialCpu.some((line) => /no Metal kernel/u.test(line)));
  assert.ok(
    kernelDetails({ kernel: "cpu", fusedNodes: 5, headDim: 8, metalSupported: false, metalCapableNodes: 0 }).includes(
      "flash attention on CPU (no Metal kernel for head size 8)",
    ),
  );
  assert.ok(
    kernelDetails({ kernel: "cpu", fusedNodes: 16, headDim: 64, metalSupported: true, metalCapableNodes: 16 }).includes(
      "flash attention on CPU (attention placed on CPU)",
    ),
  );
  assert.ok(
    kernelDetails({ kernel: "mixed", fusedNodes: 16, headDim: 64, metalSupported: false, metalCapableNodes: 8 }).includes(
      "flash attention split between Metal and CPU (Metal kernel for only 8 of 16 attention nodes)",
    ),
  );
  assert.ok(
    kernelDetails({ kernel: "mixed", fusedNodes: 16, headDim: 64, metalSupported: true, metalCapableNodes: 16 }).includes(
      "flash attention split between Metal and CPU (attention partly placed on CPU)",
    ),
  );
  assert.ok(
    kernelDetails({ kernel: "mixed", fusedNodes: 16, headDim: 64 }).includes("flash attention split between Metal and CPU"),
  );
  assert.equal(
    orvletEngineStatusSchema.safeParse({
      ...engineStatus(),
      model: { ...engineStatus().model, attentionKernel: { kernel: "cpu", fusedNodes: 16, metalCapableNodes: -1 } },
    }).success,
    false,
  );
  const partialReceipt = receipt({
    model: {
      ...receipt().model,
      flashAttention: "on",
      attentionKernel: { kernel: "cpu", fusedNodes: 16, headDim: 64, metalSupported: false, metalCapableNodes: 8 },
    },
  });
  assert.ok(orvletEngineBenchmarkReceiptSchema.safeParse(partialReceipt).success);
  assert.match(describeOrvletEngineBenchmark(partialReceipt), /Metal kernel for only 8 of 16 attention nodes/u);
  const unfused = orvletEngineStatusSchema.parse({
    ...engineStatus(),
    model: { ...engineStatus().model, attentionKernel: { kernel: "unfused", fusedNodes: 0, headDim: 8 } },
  });
  assert.ok(loadedModelDetails(unfused.model!).includes("unfused attention"));
  assert.equal(orvletEngineStatusSchema.safeParse({
    ...engineStatus(),
    model: { ...engineStatus().model, attentionKernel: { kernel: "fast", fusedNodes: 1 } },
  }).success, false);
  const withKernel = receipt({
    model: { ...receipt().model, flashAttention: "on", attentionKernel: { kernel: "metal", fusedNodes: 16, headDim: 64 } },
    summary: { ...receipt().summary, peakProcessFootprintBytes: 1.5 * 1024 ** 3 },
  });
  assert.ok(orvletEngineBenchmarkReceiptSchema.safeParse(withKernel).success);
  assert.match(describeOrvletEngineBenchmark(withKernel), /flash attention on · Metal flash attention kernel · engine memory 1\.50 GB/u);
});

test("GGUF performance controls and adaptive draft length (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md): Main and receipts", async () => {
  const fake = fakeProcess({ status: engineStatus(), load: engineStatus() });
  const supervisor = createOrvletEngineSupervisor({
    executablePath: process.execPath,
    env: {},
    logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => fake.process,
  });
  const loaded = await answerOrvletEngineRequest(supervisor, {
    type: "orvlet-engine-request",
    requestId: crypto.randomUUID(),
    operation: "load",
    model: "m",
    gpuLayers: 0,
    cpuThreads: 4,
    mmap: "off",
    mlock: true,
    draftModel: "d",
    draftMinContinueProbability: 0.5,
    draftMinTokens: 0,
  });
  assert.equal(loaded.ok, true);
  assert.deepEqual(fake.calls.find((call) => call.method === "load")?.params, {
    model: "m",
    draftModel: "d",
    gpuLayers: 0,
    cpuThreads: 4,
    mmap: "off",
    mlock: true,
    draftMinContinueProbability: 0.5,
    draftMinTokens: 0,
  });
  await supervisor.dispose();
  assert.equal(
    hostOrvletEngineRequestSchema.safeParse({
      type: "orvlet-engine-request",
      requestId: crypto.randomUUID(),
      operation: "load",
      model: "m",
      gpuLayers: -1,
    }).success,
    false,
  );

  const measured = receipt({
    model: { ...receipt().model, gpuLayers: 8, offloadedLayers: 8, cpuThreads: 6, mmap: "off", mlock: true },
  });
  assert.ok(orvletEngineBenchmarkReceiptSchema.safeParse(measured).success);
  assert.match(describeOrvletEngineBenchmark(measured), /8 GPU layers · 6 CPU threads · memory mapping off · memory locked/u);
  const drafted = receipt({
    model: { ...receipt().model, draftModel: "d", draftMinContinueProbability: 0.5, draftMeanTokens: 2.5 },
  });
  assert.match(describeOrvletEngineBenchmark(drafted), /adaptive draft below 50% \(2\.5 tokens per round\)/u);
});

test("stacked adapters (specs/train-and-export.md): presets field, schemas, Main's load and the status line", async () => {
  const parsed = formToPreset({
    ...emptyPresetForm("mlx-community/Qwen3-0.6B-4bit"),
    adapter: "style, tone:-0.5",
  });
  assert.ok("preset" in parsed);
  assert.deepEqual(parsed.preset.adapters, [{ id: "style" }, { id: "tone", weight: -0.5 }]);
  assert.equal(parsed.preset.adapter, undefined);
  assert.deepEqual(formToPreset(presetToForm(parsed.preset)), parsed);
  assert.equal(describePreset(parsed.preset), "adapters style, tone:-0.5");
  const single = formToPreset({ ...emptyPresetForm("m"), adapter: "style" });
  assert.ok("preset" in single);
  assert.equal(single.preset.adapter, "style");
  for (const bad of ["style, style", "a, b, c, d, e", "style:9", "style:x", "Bad, b"]) {
    assert.ok("error" in formToPreset({ ...emptyPresetForm("m"), adapter: bad }), bad);
  }
  assert.deepEqual(
    orvletEnginePresetProblems([{ model: "m", adapter: "a", adapters: [{ id: "b" }] }]).length,
    1,
  );

  const fake = fakeProcess({ status: engineStatus(), load: engineStatus() });
  const supervisor = createOrvletEngineSupervisor({
    executablePath: process.execPath,
    env: {},
    logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => fake.process,
  });
  const adapters = [{ id: "style" }, { id: "tone", weight: -0.5 }];
  const loaded = await answerOrvletEngineRequest(supervisor, {
    type: "orvlet-engine-request",
    requestId: crypto.randomUUID(),
    operation: "load",
    model: "m",
    adapters,
  });
  assert.equal(loaded.ok, true);
  assert.deepEqual(fake.calls.find((call) => call.method === "load")?.params, {
    model: "m",
    adapters,
  });
  await supervisor.dispose();
  assert.equal(
    hostOrvletEngineRequestSchema.safeParse({
      type: "orvlet-engine-request",
      requestId: crypto.randomUUID(),
      operation: "load",
      model: "m",
      adapters: [{ id: "a" }, { id: "a" }],
    }).success,
    false,
  );

  const status = orvletEngineStatusSchema.parse({
    ...engineStatus(),
    model: {
      ...engineStatus().model,
      adapters: [
        { id: "style", weight: 1 },
        { id: "tone", weight: -0.5 },
      ],
    },
  });
  assert.ok(loadedModelDetails(status.model!).includes("adapters style, tone:-0.5"));
});

test("prefill chunk (specs/orvlet-engine-runtime-parity.md): Load options, presets, Main and receipts", async () => {
  const gguf = model({ id: "g/x.gguf", format: "gguf" });
  assert.deepEqual(
    engineLoadRequest(gguf, { ...DEFAULT_ENGINE_LOAD_CHOICES, prefillChunk: "256" }).options,
    { prefillChunk: 256 },
  );
  assert.deepEqual(
    engineLoadRequest(model(), { ...DEFAULT_ENGINE_LOAD_CHOICES, prefillChunk: "1024" }).options,
    { prefillChunk: 1024 },
  );
  assert.deepEqual(
    engineLoadRequest(model(), { ...DEFAULT_ENGINE_LOAD_CHOICES, prefillChunk: "default" }).options,
    {},
  );
  const parsed = formToPreset({ ...emptyPresetForm("m"), prefillChunk: "128" });
  assert.ok("preset" in parsed);
  assert.deepEqual(parsed.preset, { model: "m", prefillChunk: 128 });
  assert.deepEqual(formToPreset(presetToForm(parsed.preset)), parsed);
  assert.equal(describePreset(parsed.preset), "prefill chunk 128");
  assert.ok(
    "error" in formToPreset({ ...emptyPresetForm("m"), prefillChunk: "100" }),
    "steps of 32",
  );
  assert.ok("error" in formToPreset({ ...emptyPresetForm("m"), prefillChunk: "4096" }));
  const fake = fakeProcess({ status: engineStatus(), load: engineStatus() });
  const supervisor = createOrvletEngineSupervisor({
    executablePath: process.execPath,
    env: {},
    logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => fake.process,
  });
  const loaded = await answerOrvletEngineRequest(supervisor, {
    type: "orvlet-engine-request",
    requestId: crypto.randomUUID(),
    operation: "load",
    model: "m",
    prefillChunk: 256,
  });
  assert.equal(loaded.ok, true);
  assert.deepEqual(fake.calls.find((call) => call.method === "load")?.params, {
    model: "m",
    prefillChunk: 256,
  });
  await supervisor.dispose();
  const status = orvletEngineStatusSchema.parse({
    ...engineStatus(),
    model: { ...engineStatus().model, prefillChunk: 256 },
  });
  assert.ok(loadedModelDetails(status.model!).includes("prefill chunk 256"));
  const measured = receipt({ model: { ...receipt().model, prefillChunk: 256 } });
  assert.match(describeOrvletEngineBenchmark(measured), /prefill chunk 256/u);
});

test("context shift (specs/orvlet-engine-context-shift.md): Load options, presets, Main and status", async () => {
  const gguf = model({ id: "g/x.gguf", format: "gguf" });
  assert.deepEqual(
    engineLoadRequest(gguf, { ...DEFAULT_ENGINE_LOAD_CHOICES, contextShift: true }).options,
    { contextShift: true },
  );
  const mlx = engineLoadRequest(model(), { ...DEFAULT_ENGINE_LOAD_CHOICES, contextShift: true });
  assert.deepEqual(mlx.options, {}, "MLX loads without it");
  assert.match(mlx.note ?? "", /GGUF/u);
  const parsed = formToPreset({ ...emptyPresetForm("g"), contextShift: true });
  assert.ok("preset" in parsed);
  assert.deepEqual(parsed.preset, { model: "g", contextShift: true });
  assert.deepEqual(formToPreset(presetToForm(parsed.preset)), parsed);
  assert.equal(describePreset(parsed.preset), "context shift");
  const fake = fakeProcess({ status: engineStatus(), load: engineStatus() });
  const supervisor = createOrvletEngineSupervisor({
    executablePath: process.execPath,
    env: {},
    logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => fake.process,
  });
  const loaded = await answerOrvletEngineRequest(supervisor, {
    type: "orvlet-engine-request",
    requestId: crypto.randomUUID(),
    operation: "load",
    model: "g",
    contextShift: true,
  });
  assert.equal(loaded.ok, true);
  assert.deepEqual(fake.calls.find((call) => call.method === "load")?.params, {
    model: "g",
    contextShift: true,
  });
  await supervisor.dispose();
  const status = orvletEngineStatusSchema.parse({
    ...engineStatus(),
    model: { ...engineStatus().model, contextShift: true },
  });
  assert.ok(loadedModelDetails(status.model!).includes("context shift"));
});

test("compiled graphs (specs/orvlet-engine-compiled-graph-cache-row-1111.md): opt-in load option, presets, Main and status", async () => {
  assert.equal(DEFAULT_ENGINE_LOAD_CHOICES.compiledGraphs, undefined, "off by default");
  assert.deepEqual(engineLoadRequest(model(), DEFAULT_ENGINE_LOAD_CHOICES).options, {});
  assert.deepEqual(engineLoadRequest(model(), { ...DEFAULT_ENGINE_LOAD_CHOICES, compiledGraphs: true }).options, {
    compiledGraphs: true,
  });
  const gguf = engineLoadRequest(model({ id: "g/x.gguf", format: "gguf" }), { ...DEFAULT_ENGINE_LOAD_CHOICES, compiledGraphs: true });
  assert.deepEqual(gguf.options, {}, "GGUF loads without it");
  assert.match(gguf.note ?? "", /MLX/u);
  const parsed = formToPreset({ ...emptyPresetForm("m"), compiledGraphs: true });
  assert.ok("preset" in parsed);
  assert.deepEqual(parsed.preset, { model: "m", compiledGraphs: true });
  assert.deepEqual(formToPreset(presetToForm(parsed.preset)), parsed);
  assert.equal(describePreset(parsed.preset), "compiled graphs");
  const fake = fakeProcess({ status: engineStatus(), load: engineStatus() });
  const supervisor = createOrvletEngineSupervisor({
    executablePath: process.execPath,
    env: {},
    logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => fake.process,
  });
  const loaded = await answerOrvletEngineRequest(supervisor, {
    type: "orvlet-engine-request",
    requestId: crypto.randomUUID(),
    operation: "load",
    model: "m",
    compiledGraphs: true,
  });
  assert.equal(loaded.ok, true);
  assert.deepEqual(fake.calls.find((call) => call.method === "load")?.params, { model: "m", compiledGraphs: true });
  await supervisor.dispose();
  const status = orvletEngineStatusSchema.parse({
    ...engineStatus(),
    model: { ...engineStatus().model, compiledGraphs: true },
  });
  assert.ok(loadedModelDetails(status.model!).includes("compiled graphs"));
});

test("advanced load choices survive strict Host validation, lease dispatch and native load serialization", async () => {
  const fake = fakeProcess({ status: engineStatus(), load: engineStatus() });
  const supervisor = createOrvletEngineSupervisor({
    executablePath: process.execPath, env: {}, logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => fake.process,
  });
  const bridge = createOrvletEngineMainBridge({
    postToMain: (message) => {
      const request = hostOrvletEngineRequestSchema.parse(message);
      void answerOrvletEngineRequest(supervisor, request).then((result) =>
        bridge.handleResult({ type: "orvlet-engine-result", requestId: request.requestId, ...result }));
    },
  });
  try {
    const gguf = {
      powerLimitWatts: 70, moeCacheBytes: 128 * 1024 ** 2,
      kvKeyBits: 8, kvValueBits: 4, kvValueMode: "affine",
      ggufBatchSize: 512, ggufMicroBatchSize: 128, maxImageTokens: 512,
      parallel: 2, kvPoolTokens: 4096,
    } as const;
    const mlx = {
      kvKeyBits: 8, kvValueBits: 3, kvValueMode: "turbo-quant",
      textOnly: true, expertShare: 50, fusedDecode: {},
    } as const;
    await bridge.load("gguf", 2048, gguf);
    await bridge.load("mlx", 2048, mlx);
    await bridge.load("paged", 2048, { pagedKVCache: true, kvHotCacheMB: 128 });
    assert.deepEqual(fake.calls.filter((call) => call.method === "load").map((call) => call.params), [
      { model: "gguf", contextTokens: 2048, ...gguf },
      { model: "mlx", contextTokens: 2048, ...mlx },
      { model: "paged", contextTokens: 2048, pagedKVCache: true, kvHotCacheMB: 128 },
    ]);
  } finally {
    bridge.dispose();
    await supervisor.dispose();
  }
});

test("runtime settings persist explicit defaults and carry the native vision policy shape", () => {
  const defaults = appSettingsSchema.parse({});
  assert.equal(defaults.orvletEngineW4a8Prefill, false);
  assert.equal(defaults.orvletEngineVisionResidency, "autoTightFit");
  const patch = appSettingsPatchSchema.parse({ orvletEngineW4a8Prefill: true, orvletEngineVisionResidency: "onDemand" });
  const native = orvletEngineOptionsSchema.parse(buildOrvletEngineOptions(patch, "/data", "/home/me"));
  assert.equal(native.w4a8Prefill, true);
  assert.equal(native.visionResidencyPolicy?.mode, "onDemand");
  assert.equal(native.visionResidencyPolicy?.idleEvictSeconds, 60);
  assert.equal(appSettingsPatchSchema.safeParse({ orvletEngineVisionResidency: "on-demand" }).success, false);
});

test("prior-turn thinking retains explicit keep, exclude and inherit across preset editing and Host options", () => {
  for (const value of [true, false, undefined]) {
    const preset = { model: "fixture", ...(value === undefined ? {} : { excludeThinkingBlocks: value }) };
    const edited = formToPreset(presetToForm(orvletEnginePresetSchema.parse(preset)));
    assert.deepEqual(edited, { preset });
    const patch = appSettingsPatchSchema.parse({ orvletEnginePresets: [preset] });
    const options = buildOrvletEngineOptions(patch, "/data", "/home/me");
    assert.equal(options.presets?.[0]?.excludeThinkingBlocks, value);
  }
  assert.equal(orvletEnginePresetSchema.safeParse({ model: "fixture", excludeThinkingBlocks: 1 }).success, false);
});
