// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/modelCompatibilityRanking-row-624.test.tsx
// Ledger row 624: source-qualified compatibility ranking over models on this Mac and the user's
// explicit search results, with task/format/memory/hardware/runtime evidence and truthful unknowns
// (specs/model-library-multi-hub.md, "Compatibility ranking").
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import type {
  OrvletEngineLicense,
  OrvletEngineModel,
  OrvletEngineSearchResult,
  OrvletEngineSupervisorState,
} from "@orvlet/shared";
import {
  rankModelCompatibility,
  describeHardwareEvidence,
  type CompatibilityRankingRequest,
  type RankedCompatibilityEntry,
} from "../src/settings/model-library/compatibilityRankingShared.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";

const GIB = 1024 ** 3;
const permissive: OrvletEngineLicense = { id: "apache-2.0", name: "Apache 2.0", category: "permissive", requiresAcceptance: false, summary: "Permissive" };
const appleSilicon = { platform: "darwin", architecture: "arm64" } as const;

function engineWithBudget(budgetBytes: number): OrvletEngineSupervisorState {
  return { process: "running", generation: 1, status: { memory: { budgetBytes } } } as unknown as OrvletEngineSupervisorState;
}

function local(overrides: Partial<OrvletEngineModel> & Pick<OrvletEngineModel, "id">): OrvletEngineModel {
  return {
    name: overrides.id,
    source: "orvlet",
    format: "mlx",
    path: `/models/${overrides.id}`,
    sizeBytes: GIB,
    kind: "chat",
    readiness: "MLX text model. Files and memory are checked when loading.",
    contextTokens: 32_768,
    capabilities: ["text"],
    layers: 28,
    kvHeads: 8,
    headSize: 128,
    license: permissive,
    ...overrides,
  };
}

function hub(overrides: Partial<OrvletEngineSearchResult> & Pick<OrvletEngineSearchResult, "id">): OrvletEngineSearchResult {
  return {
    source: "huggingface",
    author: "test",
    format: "mlx",
    downloads: 1,
    likes: 0,
    gated: "false",
    license: permissive,
    pipelineTag: "text-generation",
    weightBytes: 2 * GIB,
    parameterCount: 4_000_000_000,
    contextTokens: 32_768,
    tags: [],
    ...overrides,
  };
}

// Models on this Mac (Engine-assessed local metadata).
const localLarge = local({ id: "orvlet/qwen3-14b-4bit", sizeBytes: 8 * GIB, layers: 40 });
const localSmall = local({ id: "lmstudio/small/model.gguf", source: "lmstudio", format: "gguf", sizeBytes: GIB, contextTokens: 8_192, layers: null, kvHeads: null, headSize: null, kvBytesPerToken: 65_536 });
const localNoShape = local({ id: "huggingface-cache/no-shape", source: "huggingface", layers: null, kvHeads: null, headSize: null });
const localEncoder = local({ id: "orvlet/bge-small", kind: "embedding", capabilities: ["embedding"], readiness: "Sentence encoder, served by /v1/embeddings. Pooling and files are verified when it loads." });
const localUnsupported = local({
  id: "library/foreign",
  source: "library",
  format: "safetensors",
  kind: "unsupported",
  capabilities: null,
  readiness: "The native runtime does not yet implement 'foreign'. A matching architecture adapter is required; renaming it would produce incorrect output.",
});
// The user's explicit search results.
const hubFits = hub({ id: "mlx-community/fits-4bit", downloads: 900 });
const modelScopeNoTask = hub({ id: "owner/no-task-gguf", source: "modelscope", format: "gguf", pipelineTag: null, weightBytes: 3 * GIB, parameterCount: 7_000_000_000, downloads: 50 });
const hubNoParameters = hub({ id: "mlx-community/no-parameters", parameterCount: null, downloads: 10 });
const hubTooLarge = hub({ id: "mlx-community/huge", weightBytes: 40 * GIB, parameterCount: 70_000_000_000, downloads: 5_000 });

const request: CompatibilityRankingRequest = {
  task: "text-generation",
  format: "any",
  context: 32_768,
  totalMemoryBytes: 32 * GIB,
  hardware: appleSilicon,
  engine: engineWithBudget(28 * GIB),
};

const checksOf = (entry: RankedCompatibilityEntry | undefined) =>
  Object.fromEntries((entry?.checks ?? []).map((item) => [item.id, item.verdict]));
const byId = (entries: readonly RankedCompatibilityEntry[], id: string) => entries.find((entry) => entry.id === id);

test("the ranking orders local and searched entries by task, format, memory and hardware evidence with source labels", () => {
  const ranked = rankModelCompatibility(
    {
      local: [localUnsupported, localEncoder, localNoShape, localSmall, localLarge],
      search: [hubTooLarge, hubNoParameters, modelScopeNoTask, hubFits],
    },
    request,
  );
  assert.deepEqual(
    ranked.map((entry) => [entry.id, entry.verdict, entry.passed]),
    [
      // Every check known and compatible: only Engine-assessed local entries; larger fitting tier first.
      [localLarge.id, "compatible", 5],
      [localSmall.id, "compatible", 5],
      // Unknown: four checks pass (no KV shape, so memory is unknown).
      [localNoShape.id, "unknown", 4],
      // Unknown: three checks pass. A search result's KV cache is assumed, so its memory fit is
      // unknown and its assumed size does not order it; downloads decide.
      [hubFits.id, "unknown", 3],
      [hubNoParameters.id, "unknown", 3],
      // Unknown: two checks pass (no task, assumed memory).
      [modelScopeNoTask.id, "unknown", 2],
      // Any incompatible check: last, still ordered by passing evidence. The encoder's runtime is
      // unknown until the Engine loads it, so it ties with the unsupported folder and id decides.
      [localUnsupported.id, "incompatible", 3],
      [localEncoder.id, "incompatible", 3],
      [hubTooLarge.id, "incompatible", 2],
    ],
  );
  assert.deepEqual(
    ranked.map((entry) => entry.sourceLabel),
    [
      "On this Mac · Orvlet",
      "On this Mac · LM Studio",
      "On this Mac · Hugging Face cache",
      "Hugging Face search",
      "Hugging Face search",
      "ModelScope search",
      "On this Mac · Library folder",
      "On this Mac · Orvlet",
      "Hugging Face search",
    ],
  );
  assert.deepEqual(checksOf(byId(ranked, localLarge.id)), {
    task: "compatible",
    format: "compatible",
    memory: "compatible",
    hardware: "compatible",
    runtime: "compatible",
  });
  const large = byId(ranked, localLarge.id)!;
  assert.match(large.checks.find((item) => item.id === "memory")!.reason, /^Fits: Weights 8\.0 GB \+ KV cache .* at 32K \+ overhead 3\.0 GB/u);
  assert.match(large.checks.find((item) => item.id === "hardware")!.reason, /within the Orvlet Engine's 28 GB memory budget/u);
  assert.match(large.checks.find((item) => item.id === "runtime")!.reason, /assessed its files: MLX text model/u);
  assert.deepEqual(checksOf(byId(ranked, localEncoder.id)), {
    task: "incompatible",
    format: "compatible",
    memory: "compatible",
    hardware: "compatible",
    runtime: "unknown",
  });
  assert.equal(byId(ranked, localUnsupported.id)!.checks.find((item) => item.id === "runtime")!.reason, localUnsupported.readiness);
  assert.deepEqual(checksOf(byId(ranked, hubTooLarge.id)), {
    task: "compatible",
    format: "compatible",
    memory: "incompatible",
    hardware: "incompatible",
    runtime: "unknown",
  });
});

test("entries lacking evidence are unknown, never compatible", () => {
  const sources = { local: [localLarge, localNoShape], search: [hubFits, modelScopeNoTask, hubNoParameters] };
  const searched = rankModelCompatibility({ search: [hubFits] }, request)[0]!;
  assert.equal(searched.verdict, "unknown", "a search result's runtime support is not assessed until its files are local");
  assert.match(searched.checks.find((item) => item.id === "runtime")!.reason, /^Not assessed yet/u);
  assert.equal(checksOf(byId(rankModelCompatibility(sources, request), modelScopeNoTask.id)).task, "unknown");
  assert.match(
    byId(rankModelCompatibility(sources, request), hubNoParameters.id)!.checks.find((item) => item.id === "memory")!.reason,
    /KV cache for this model at the selected context is unknown/u,
  );

  const noHardware = rankModelCompatibility(sources, { ...request, hardware: undefined });
  assert.ok(noHardware.every((entry) => entry.verdict !== "compatible"), "without platform and processor nothing is compatible");
  assert.ok(noHardware.every((entry) => checksOf(entry).hardware === "unknown"));
  const partialHardware = rankModelCompatibility(sources, { ...request, hardware: { platform: "darwin" } });
  assert.ok(partialHardware.every((entry) => checksOf(entry).hardware === "unknown"));

  const noMemory = rankModelCompatibility(sources, { ...request, totalMemoryBytes: undefined });
  assert.ok(noMemory.every((entry) => entry.verdict !== "compatible"), "without this Mac's memory nothing is compatible");
  assert.ok(noMemory.every((entry) => checksOf(entry).memory === "unknown"));

  const vision = rankModelCompatibility(
    {
      local: [
        local({ id: "vision", capabilities: ["text", "vision"] }),
        local({ id: "text-only", capabilities: ["text"] }),
        local({ id: "not-reported", capabilities: null }),
      ],
      search: [hub({ id: "hub/vlm", pipelineTag: "image-text-to-text" }), hub({ id: "hub/text", pipelineTag: "text-generation" })],
    },
    { ...request, task: "image-text-to-text" },
  );
  assert.equal(checksOf(byId(vision, "vision")).task, "compatible");
  assert.equal(checksOf(byId(vision, "text-only")).task, "incompatible");
  assert.equal(checksOf(byId(vision, "not-reported")).task, "unknown");
  assert.equal(byId(vision, "not-reported")!.verdict, "unknown");
  assert.equal(checksOf(byId(vision, "hub/vlm")).task, "compatible");
  assert.equal(checksOf(byId(vision, "hub/text")).task, "incompatible");

  const tagged = rankModelCompatibility({ search: [hub({ id: "hub/tagged", pipelineTag: null, tags: ["mlx", "Text-Generation"] })] }, request)[0]!;
  assert.equal(checksOf(tagged).task, "compatible");
  assert.equal(tagged.checks[0]!.reason, "The source tags it text-generation.");
  const unknownFormat = rankModelCompatibility({ local: [local({ id: "odd", format: "onnx" })] }, request)[0]!;
  assert.equal(checksOf(unknownFormat).format, "unknown");
});

test("format, task, hardware and Engine availability turn into explained incompatibilities", () => {
  const ggufOnly = rankModelCompatibility({ local: [localLarge, localSmall], search: [hubFits] }, { ...request, format: "gguf" });
  assert.deepEqual(ggufOnly.map((entry) => entry.id), [localSmall.id, localLarge.id, hubFits.id]);
  assert.equal(byId(ggufOnly, localLarge.id)!.checks.find((item) => item.id === "format")!.reason, "MLX, not the selected GGUF.");

  const embeddings = rankModelCompatibility(
    { local: [localLarge, localEncoder], search: [hub({ id: "hub/encoder", pipelineTag: "sentence-similarity" })] },
    { ...request, task: "feature-extraction" },
  );
  assert.deepEqual(embeddings.map((entry) => [entry.id, entry.verdict, entry.passed]), [
    // The Engine verifies an encoder only when it loads it, so neither encoder is Compatible yet.
    [localEncoder.id, "unknown", 4],
    ["hub/encoder", "unknown", 3],
    [localLarge.id, "incompatible", 4],
  ]);

  const intel = rankModelCompatibility({ local: [localSmall] }, { ...request, hardware: { platform: "darwin", architecture: "x64" } })[0]!;
  assert.equal(intel.verdict, "incompatible");
  assert.match(intel.checks.find((item) => item.id === "hardware")!.reason, /Apple silicon Macs; this computer reports darwin on x64/u);

  // An 8 GB Mac: the estimate is a comfortable share of physical memory but above the Engine's budget.
  const constrained = rankModelCompatibility(
    { local: [local({ id: "constrained", sizeBytes: 1.25 * GIB, contextTokens: 4_096 })] },
    { ...request, totalMemoryBytes: 8 * GIB, context: 4_096, engine: engineWithBudget(4 * GIB) },
  )[0]!;
  assert.equal(constrained.fit.level, "fits");
  assert.equal(checksOf(constrained).memory, "compatible");
  assert.equal(checksOf(constrained).hardware, "incompatible");
  assert.match(constrained.checks.find((item) => item.id === "hardware")!.reason, /exceeds the Orvlet Engine's 4\.0 GB memory budget/u);

  const stopped = rankModelCompatibility({ local: [localSmall] }, { ...request, engine: { process: "stopped", generation: 0 } as OrvletEngineSupervisorState })[0]!;
  assert.equal(checksOf(stopped).hardware, "compatible", "architecture evidence stands without an Engine budget reading");
  assert.match(stopped.checks.find((item) => item.id === "hardware")!.reason, /runs MLX and GGUF models on Metal/u);

  const unavailable = rankModelCompatibility(
    { local: [localSmall], search: [hubFits] },
    { ...request, engine: { process: "unavailable", generation: 0, detail: "The Orvlet Engine is not included in this build." } as OrvletEngineSupervisorState },
  );
  assert.ok(unavailable.every((entry) => entry.verdict === "incompatible" && checksOf(entry).runtime === "incompatible"));
  assert.equal(unavailable[0]!.checks.find((item) => item.id === "runtime")!.reason, "The Orvlet Engine is not included in this build.");
});

test("only selected sources are ranked and a search result already in the Library says so", () => {
  const library = [local({ id: "orvlet/mlx-community--fits-4bit", repository: hubFits.id })];
  assert.deepEqual(rankModelCompatibility({}, request), []);
  assert.deepEqual(rankModelCompatibility({ local: library }, request).map((entry) => entry.origin), ["local"]);
  const searchOnly = rankModelCompatibility({ search: [hubFits], library }, request);
  assert.deepEqual(searchOnly.map((entry) => entry.origin), ["search"]);
  assert.equal(searchOnly[0]!.origin === "search" && searchOnly[0]!.onThisMac, true);
  assert.equal(
    describeHardwareEvidence(appleSilicon, 32 * GIB, engineWithBudget(28 * GIB)),
    "This Mac: macOS on Apple silicon (arm64), 32 GB of memory, Orvlet Engine memory budget 28 GB.",
  );
  assert.equal(
    describeHardwareEvidence(undefined, undefined, undefined),
    "This Mac: operating system and processor not reported, memory not read, Orvlet Engine memory budget shown once the Engine is running.",
  );
});

// Real-app finding (2026-10-11): ModelScope's search takes no format filter, yet the Engine labels
// every ModelScope result with the searched format (Qwen/Qwen3-8B came back as "MLX"). The ranking
// treats a ModelScope result's format as evidence only when its id or tags name it.
test("a ModelScope result's format is known only from its id or tags; Hugging Face results keep the filtered format", () => {
  const plain = hub({ id: "Qwen/Qwen3-8B", source: "modelscope", format: "mlx", tags: ["text-generation"] });
  const namedById = hub({ id: "mlx-community/Qwen3-0.6B-MLX-4bit", source: "modelscope", format: "mlx" });
  const namedByTag = hub({ id: "someone/qwen3-quant", source: "modelscope", format: "mlx", tags: ["GGUF", "chat"] });
  const both = hub({ id: "someone/qwen3-mlx-and-gguf", source: "modelscope", format: "mlx" });
  const notAWord = hub({ id: "someone/mlxtools-qwen", source: "modelscope", format: "mlx" });
  const huggingFace = hub({ id: "Qwen/Qwen3-8B", format: "mlx" });
  const ranked = rankModelCompatibility({ search: [plain, namedById, namedByTag, both, notAWord, huggingFace] }, request);
  const entry = (id: string, source: string) => ranked.find((item) => item.id === id && item.origin === "search" && item.result.source === source);

  for (const [id, source] of [["Qwen/Qwen3-8B", "modelscope"], ["someone/qwen3-mlx-and-gguf", "modelscope"], ["someone/mlxtools-qwen", "modelscope"]] as const) {
    const item = entry(id, source);
    assert.equal(item?.format, "Format unknown", id);
    assert.equal(checksOf(item).format, "unknown", id);
    assert.notEqual(item?.verdict, "compatible", id);
    assert.match(item?.checks.find((check) => check.id === "format")?.reason ?? "", /ModelScope does not filter its search by format/u);
  }
  assert.equal(entry("mlx-community/Qwen3-0.6B-MLX-4bit", "modelscope")?.format, "mlx");
  assert.equal(checksOf(entry("mlx-community/Qwen3-0.6B-MLX-4bit", "modelscope")).format, "compatible");
  assert.equal(entry("someone/qwen3-quant", "modelscope")?.format, "gguf");
  assert.equal(entry("Qwen/Qwen3-8B", "huggingface")?.format, "mlx");
  assert.equal(checksOf(entry("Qwen/Qwen3-8B", "huggingface")).format, "compatible");

  // A specific Format choice: unknown stays unknown; a name of the other format is incompatible.
  const mlxOnly = rankModelCompatibility({ search: [plain, namedByTag] }, { ...request, format: "mlx" });
  assert.equal(checksOf(mlxOnly.find((item) => item.id === "Qwen/Qwen3-8B")).format, "unknown");
  assert.equal(checksOf(mlxOnly.find((item) => item.id === "someone/qwen3-quant")).format, "incompatible");
});

// Reviewer defect (High): the Engine lists every sentence-encoder candidate as kind "embedding",
// including candidates whose validation it rejected (ModelDiscovery.assess), and verifies an
// encoder's files only when it loads it. Its runtime support is therefore unknown, never compatible.
test("a Library sentence encoder's runtime is unknown with the Engine's reason, never Compatible", () => {
  const rejected = local({
    id: "orvlet/qwen3-embedding-0.6b-4bit",
    kind: "embedding",
    capabilities: ["embedding"],
    readiness: "Choose a data-only BF16 Qwen3-Embedding checkpoint. Custom-code and quantized decoder embeddings require separate adapters.",
  });
  const ranked = rankModelCompatibility({ local: [rejected, localEncoder, localLarge] }, { ...request, task: "feature-extraction" });
  for (const encoder of [rejected, localEncoder]) {
    const entry = byId(ranked, encoder.id)!;
    assert.equal(entry.verdict, "unknown", `${encoder.id} is not Compatible before the Engine loads it`);
    assert.deepEqual(checksOf(entry), {
      task: "compatible",
      format: "compatible",
      memory: "compatible",
      hardware: "compatible",
      runtime: "unknown",
    });
    const runtime = entry.checks.find((item) => item.id === "runtime")!.reason;
    assert.ok(runtime.includes(encoder.readiness), "the Engine's own readiness text is shown");
    assert.doesNotMatch(runtime, /assessed its files as loadable/u);
  }
  assert.equal(ranked.filter((entry) => entry.verdict === "compatible").length, 0);
  // A chat model the Engine assessed as loadable stays compatible on runtime.
  assert.equal(checksOf(byId(rankModelCompatibility({ local: [localLarge] }, request), localLarge.id)).runtime, "compatible");
});

// Reviewer defect (Medium): a pipeline tag outside the small accepted list was Incompatible.
test("a search result's task tag is Incompatible only for a recognized different task; any other tag is Unknown", () => {
  const gemma = hub({ id: "mlx-community/gemma-3-4b-it-4bit", pipelineTag: "image-text-to-text" });
  const omni = hub({ id: "owner/omni-model", pipelineTag: "any-to-any" });
  const sourceSpecific = hub({ id: "qwen/Qwen3-8B-MLX", source: "modelscope", pipelineTag: "chat" });
  const encoder = hub({ id: "owner/encoder", pipelineTag: "feature-extraction" });
  const textToImage = hub({ id: "owner/flux-mlx", pipelineTag: "text-to-image" });
  const speech = hub({ id: "owner/whisper-mlx", pipelineTag: "automatic-speech-recognition" });
  const textOnly = hub({ id: "owner/text-only", pipelineTag: "text-generation" });
  const tagOnly = hub({ id: "owner/tag-only", pipelineTag: null, tags: ["mlx", "text-to-image"] });
  const search = [gemma, omni, sourceSpecific, encoder, textToImage, speech, textOnly, tagOnly];
  const taskOf = (task: CompatibilityRankingRequest["task"]) => {
    const ranked = rankModelCompatibility({ search }, { ...request, task });
    return Object.fromEntries(search.map((result) => [result.id, checksOf(byId(ranked, result.id)).task]));
  };

  assert.deepEqual(taskOf("text-generation"), {
    [gemma.id]: "unknown",
    [omni.id]: "unknown",
    [sourceSpecific.id]: "unknown",
    [encoder.id]: "incompatible",
    [textToImage.id]: "incompatible",
    [speech.id]: "incompatible",
    [textOnly.id]: "compatible",
    [tagOnly.id]: "unknown",
  });
  assert.deepEqual(taskOf("image-text-to-text"), {
    [gemma.id]: "compatible",
    [omni.id]: "unknown",
    [sourceSpecific.id]: "unknown",
    [encoder.id]: "incompatible",
    [textToImage.id]: "incompatible",
    [speech.id]: "incompatible",
    [textOnly.id]: "incompatible",
    [tagOnly.id]: "unknown",
  });
  assert.deepEqual(taskOf("feature-extraction"), {
    [gemma.id]: "incompatible",
    [omni.id]: "unknown",
    [sourceSpecific.id]: "unknown",
    [encoder.id]: "compatible",
    [textToImage.id]: "incompatible",
    [speech.id]: "unknown",
    [textOnly.id]: "incompatible",
    [tagOnly.id]: "unknown",
  });

  const gemmaText = byId(rankModelCompatibility({ search: [gemma] }, request), gemma.id)!;
  assert.notEqual(gemmaText.verdict, "incompatible", "a vision-chat model is not ranked Incompatible for text generation");
  assert.match(gemmaText.checks[0]!.reason, /image-text-to-text/u);
  assert.match(
    byId(rankModelCompatibility({ search: [sourceSpecific] }, request), sourceSpecific.id)!.checks[0]!.reason,
    /chat, which Orvlet does not map to text generation/u,
  );
  // The same model on this Mac (Engine-assessed chat with vision) and from a search never contradict.
  const onThisMac = local({ id: "mlx-community/gemma-3-4b-it-4bit", capabilities: ["text", "vision"] });
  assert.equal(checksOf(rankModelCompatibility({ local: [onThisMac] }, request)[0]).task, "compatible");
});

// Reviewer defect (Low): Memory was Compatible on assumed weights and an assumed KV cache.
test("a memory estimate with an assumed part is Unknown unless its reported part is already too large", () => {
  const assumedGguf = hub({ id: "x/y-GGUF", format: "gguf", weightBytes: null, quantization: null, parameterCount: 7_000_000_000 });
  const ranked = rankModelCompatibility({ search: [assumedGguf, hubFits, hubTooLarge] }, request);
  const assumed = byId(ranked, assumedGguf.id)!;
  assert.equal(checksOf(assumed).memory, "unknown");
  assert.match(assumed.checks.find((item) => item.id === "memory")!.reason, /Weights about .* \(assumed\) \+ KV cache .* \(assumed\)/u);
  assert.match(assumed.checks.find((item) => item.id === "memory")!.reason, /assumed/u);

  const reportedWeights = byId(ranked, hubFits.id)!;
  assert.equal(checksOf(reportedWeights).memory, "unknown", "reported weights with an assumed KV cache are not evidence of a fit");
  assert.equal(checksOf(reportedWeights).hardware, "compatible", "Apple silicon stands; the budget comparison is not claimed");
  assert.doesNotMatch(reportedWeights.checks.find((item) => item.id === "hardware")!.reason, /within/u);

  const tooLarge = byId(ranked, hubTooLarge.id)!;
  assert.equal(checksOf(tooLarge).memory, "incompatible", "40 GB of reported weights alone exceed a 32 GB Mac");
  assert.match(tooLarge.checks.find((item) => item.id === "memory")!.reason, /reported weights/u);
  assert.equal(checksOf(tooLarge).hardware, "incompatible", "the reported part alone exceeds the 28 GB Engine budget");

  // Assumed estimates do not drive the order: equal evidence falls through to downloads.
  const order = rankModelCompatibility(
    { search: [hub({ id: "small-assumed", weightBytes: GIB, downloads: 1 }), hub({ id: "large-assumed", weightBytes: 12 * GIB, downloads: 2 })] },
    request,
  ).map((entry) => entry.id);
  assert.deepEqual(order, ["large-assumed", "small-assumed"]);
  const reversed = rankModelCompatibility(
    { search: [hub({ id: "small-assumed", weightBytes: GIB, downloads: 2 }), hub({ id: "large-assumed", weightBytes: 12 * GIB, downloads: 1 })] },
    request,
  ).map((entry) => entry.id);
  assert.deepEqual(reversed, ["small-assumed", "large-assumed"], "an assumed size tier does not outrank downloads");
});

test("Browse: the ranking opens on request, ranks without requests, keeps choices across a hub change and opens Details only", async () => {
  const window = testDom.window;
  Object.defineProperties(window.HTMLElement.prototype, {
    hasPointerCapture: { configurable: true, value: () => false },
    setPointerCapture: { configurable: true, value: () => {} },
    releasePointerCapture: { configurable: true, value: () => {} },
    scrollIntoView: { configurable: true, value: () => {} },
  });
  Object.defineProperty(window.HTMLCanvasElement.prototype, "getContext", { configurable: true, value: () => null });
  const oldFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  const searchCalls: Array<Record<string, unknown>> = [];
  const detailsCalls: unknown[][] = [];
  const downloadCalls: unknown[] = [];
  const services = {
    providerSettingsService: {
      // The Library tab's model trio card reads the provider settings view; these tests do not exercise it.
      onDidChange: () => ({ dispose() {} }),
      getView: () => new Promise(() => {}),
      async searchOrvletEngineModels(searchRequest: Record<string, unknown>) {
        searchCalls.push(searchRequest);
        return [hubFits, hubTooLarge];
      },
      async getOrvletEngineModelDetails(...detailsRequest: unknown[]) {
        detailsCalls.push(detailsRequest);
        throw new Error("Details fixture");
      },
      async startOrvletEngineDownload(downloadRequest: unknown) {
        downloadCalls.push(downloadRequest);
        throw new Error("Download fixture");
      },
    },
  };
  const { createRoot } = await import("react-dom/client");
  const { BrowseTab } = await import("../src/settings/model-library/BrowseTab.js");
  const container = window.document.createElement("div");
  window.document.body.appendChild(container);
  const root = createRoot(container);
  const query = <T extends Element = HTMLElement>(selector: string) => window.document.querySelector<T>(selector);
  const entries = () =>
    [...window.document.querySelectorAll<HTMLElement>('[data-testid="model-compatibility-entry"]')].map((item) => [
      item.dataset.entryId,
      item.querySelector<HTMLElement>('[data-testid="model-compatibility-source"]')?.textContent,
      item.dataset.verdict,
    ]);
  const choose = async (trigger: string, label: string) => {
    const element = query<HTMLButtonElement>(`[aria-label="${trigger}"]`);
    assert.ok(element, `${trigger} is rendered`);
    await act(async () => {
      element.dispatchEvent(new window.MouseEvent("pointerdown", { button: 0, bubbles: true }));
      element.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const option = [...window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (candidate) => candidate.textContent?.trim() === label,
    );
    assert.ok(option, `${label} is offered`);
    await act(async () => option.click());
  };
  try {
    await act(async () =>
      root.render(
        createElement(
          PlatformProvider,
          { platform: {} as never },
          createElement(
            ServiceProvider,
            { services: services as never },
            createElement(BrowseTab, {
              models: [localLarge, localEncoder],
              downloads: [],
              memoryTotalBytes: 32 * GIB,
              hardware: appleSilicon,
              engine: engineWithBudget(28 * GIB),
              onDownloadStarted: () => {},
              estimateContext: 32_768,
              onEstimateContextChange: () => {},
            }),
          ),
        ),
      ),
    );
    const toggle = query<HTMLButtonElement>('[data-testid="model-compatibility-toggle"]');
    assert.ok(toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "false", "the ranking is collapsed when Browse opens");
    assert.equal(entries().length, 0);

    await act(async () => toggle.click());
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.deepEqual(entries(), [
      [localLarge.id, "On this Mac · Orvlet", "compatible"],
      [localEncoder.id, "On this Mac · Orvlet", "incompatible"],
    ]);
    const searchSource = query<HTMLButtonElement>('[data-testid="model-compatibility-source-search"]');
    assert.ok(searchSource?.disabled, "search results cannot be ranked before an explicit search");
    assert.match(query('[data-testid="model-compatibility-ranking"]')!.textContent ?? "", /Hugging Face search results \(search first\)/u);
    assert.match(query('[data-testid="model-compatibility-hardware"]')!.textContent ?? "", /macOS on Apple silicon \(arm64\), 32 GB of memory, Orvlet Engine memory budget 28 GB/u);

    await choose("Ranking task", "Embeddings");
    assert.deepEqual(entries().map((entry) => [entry[0], entry[2]]), [
      [localEncoder.id, "unknown"],
      [localLarge.id, "incompatible"],
    ]);
    assert.equal(searchCalls.length + detailsCalls.length + downloadCalls.length + fetches, 0, "opening and re-ranking send no request");

    await choose("Ranking task", "Text generation");
    await act(async () => query<HTMLButtonElement>('[data-testid="model-library-search"]')!.click());
    assert.equal(searchCalls.length, 1, "only the explicit Search action supplies search entries");
    assert.deepEqual(entries(), [
      [localLarge.id, "On this Mac · Orvlet", "compatible"],
      [hubFits.id, "Hugging Face search", "unknown"],
      [localEncoder.id, "On this Mac · Orvlet", "incompatible"],
      [hubTooLarge.id, "Hugging Face search", "incompatible"],
    ]);

    await act(async () => query<HTMLButtonElement>('[data-testid="model-compatibility-source-local"]')!.click());
    assert.deepEqual(entries().map((entry) => entry[0]), [hubFits.id, hubTooLarge.id], "unselecting a source removes only its entries");
    await act(async () => query<HTMLButtonElement>('[data-testid="model-compatibility-source-local"]')!.click());
    await choose("Ranking format", "GGUF");
    assert.ok(entries().every((entry) => entry[2] === "incompatible"), "every listed entry is MLX, not the chosen GGUF");
    assert.equal(detailsCalls.length + downloadCalls.length + fetches, 0, "ranking search results reads no details");
    assert.equal(searchCalls.length, 1);

    const details = [...window.document.querySelectorAll<HTMLButtonElement>('[data-testid="model-compatibility-details"]')];
    assert.equal(details.length, 2, "only search results offer Details; local entries have no action");
    await act(async () => details.find((button) => button.closest('[data-entry-id]')?.getAttribute("data-entry-id") === hubTooLarge.id)!.click());
    assert.deepEqual(detailsCalls, [[hubTooLarge.id, "mlx", "huggingface"]], "Details opens the existing source-preserving flow");
    assert.equal(downloadCalls.length, 0, "an incompatible or unaccepted entry is never downloaded by the ranking");
    await act(async () => window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

    await choose("Model source", "ModelScope");
    assert.match(query('[data-testid="model-compatibility-ranking"]')!.textContent ?? "", /ModelScope search results \(search first\)/u);
    assert.equal(query<HTMLButtonElement>('[data-testid="model-compatibility-format"]')!.textContent, "GGUF", "the hub change keeps the ranking's choices");
    assert.deepEqual(entries().map((entry) => entry[0]), [localLarge.id, localEncoder.id], "local entries remain after the hub change");
    assert.equal(searchCalls.length, 1, "a hub change does not search");
    assert.equal(fetches + downloadCalls.length, 0);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    globalThis.fetch = oldFetch;
  }
});

test("Model library passes the local Host's hardware facts and Engine budget to the ranking without a search", async () => {
  const window = testDom.window;
  const oldFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  const calls: string[] = [];
  const record = <T,>(name: string, value: T) => async () => {
    calls.push(name);
    return value;
  };
  const services = {
    settingService: { get: record("settings.get", {}), update: record("settings.update", undefined) },
    providerSettingsService: {
      // The Library tab's model trio card reads the provider settings view; these tests do not exercise it.
      onDidChange: () => ({ dispose() {} }),
      getView: () => new Promise(() => {}),
      listOrvletEngineModels: record("listOrvletEngineModels", [localLarge, localSmall]),
      getOrvletEngineState: record("getOrvletEngineState", engineWithBudget(12 * GIB)),
      listOrvletEngineDownloads: record("listOrvletEngineDownloads", []),
      getLocalMachineMemory: record("getLocalMachineMemory", { totalBytes: 16 * GIB, logicalCoreCount: 10, platform: "darwin", architecture: "arm64" }),
      listLocalRuntimeApps: record("listLocalRuntimeApps", []),
      searchOrvletEngineModels: record("searchOrvletEngineModels", []),
      getOrvletEngineModelDetails: record("getOrvletEngineModelDetails", undefined),
    },
  };
  const { createRoot } = await import("react-dom/client");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { StoreProvider } = await import("../src/store/StoreProvider.js");
  const { ModelLibrarySection } = await import("../src/settings/model-library/ModelLibrarySection.js");
  const { requestModelLibraryTab } = await import("../src/settings/model-library/modelLibraryTabRequest.js");
  const container = window.document.createElement("div");
  window.document.body.appendChild(container);
  const root = createRoot(container);
  requestModelLibraryTab("browse");
  try {
    await act(async () =>
      root.render(
        createElement(
          PlatformProvider,
          { platform: {} as never },
          createElement(ServiceProvider, { services: services as never }, createElement(StoreProvider, { broadcastService: { onMessage: () => () => {}, send: async () => {} } as never, children: createElement(OrvletIntlProvider, null, createElement(ModelLibrarySection)) })),
        ),
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    const toggle = window.document.querySelector<HTMLButtonElement>('[data-testid="model-compatibility-toggle"]');
    assert.ok(toggle, "Browse shows the compatibility ranking");
    await act(async () => toggle.click());
    assert.equal(
      window.document.querySelector('[data-testid="model-compatibility-hardware"]')?.textContent,
      "This Mac: macOS on Apple silicon (arm64), 16 GB of memory, Orvlet Engine memory budget 12 GB. Memory uses the selected Estimate at context.",
    );
    const ranked = [...window.document.querySelectorAll<HTMLElement>('[data-testid="model-compatibility-entry"]')];
    assert.deepEqual(ranked.map((item) => [item.dataset.entryId, item.dataset.verdict]), [
      // 8 GB of weights + 5 GB of KV cache + 3 GB overhead exceeds both the comfortable share and the 12 GB budget.
      [localSmall.id, "compatible"],
      [localLarge.id, "incompatible"],
    ]);
    assert.match(
      ranked[1]!.querySelector('[data-check="hardware"]')?.textContent ?? "",
      /exceeds the Orvlet Engine's 12 GB memory budget/u,
    );
    assert.deepEqual(
      [...new Set(calls)].sort(),
      ["getLocalMachineMemory", "getOrvletEngineState", "listLocalRuntimeApps", "listOrvletEngineDownloads", "listOrvletEngineModels", "settings.get"],
      "only the page's existing local reads ran; the ranking searched nothing and read no details",
    );
    assert.equal(fetches, 0);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    globalThis.fetch = oldFetch;
  }
});

// Reviewer defect (Medium, follow-on): the panel's Task was separate from Browse's Task filter, so
// after an "Embeddings" or "Image and text" search every result was judged for text generation.
test("Browse: the panel's Task follows Browse's Task filter until the user picks a panel Task, without requests", async () => {
  const window = testDom.window;
  const oldFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  const calls: string[] = [];
  const services = {
    providerSettingsService: {
      // The Library tab's model trio card reads the provider settings view; these tests do not exercise it.
      onDidChange: () => ({ dispose() {} }),
      getView: () => new Promise(() => {}),
      async searchOrvletEngineModels() {
        calls.push("search");
        return [];
      },
      async getOrvletEngineModelDetails() {
        calls.push("details");
        throw new Error("Details fixture");
      },
    },
  };
  const { createRoot } = await import("react-dom/client");
  const { BrowseTab } = await import("../src/settings/model-library/BrowseTab.js");
  const container = window.document.createElement("div");
  window.document.body.appendChild(container);
  const root = createRoot(container);
  const query = <T extends Element = HTMLElement>(selector: string) => window.document.querySelector<T>(selector);
  const panelTask = () => query('[data-testid="model-compatibility-task"]')?.textContent;
  const ranked = () =>
    [...window.document.querySelectorAll<HTMLElement>('[data-testid="model-compatibility-entry"]')].map((item) => [
      item.dataset.entryId,
      item.dataset.verdict,
    ]);
  const choose = async (trigger: string, label: string) => {
    const element = query<HTMLButtonElement>(`[aria-label="${trigger}"]`);
    assert.ok(element, `${trigger} is rendered`);
    await act(async () => {
      element.dispatchEvent(new window.MouseEvent("pointerdown", { button: 0, bubbles: true }));
      element.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const option = [...window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (candidate) => candidate.textContent?.trim() === label,
    );
    assert.ok(option, `${label} is offered`);
    await act(async () => option.click());
  };
  const vision = local({ id: "orvlet/vision-chat", capabilities: ["text", "vision"] });
  try {
    await act(async () =>
      root.render(
        createElement(
          PlatformProvider,
          { platform: {} as never },
          createElement(
            ServiceProvider,
            { services: services as never },
            createElement(BrowseTab, {
              models: [localLarge, localEncoder, vision],
              downloads: [],
              memoryTotalBytes: 32 * GIB,
              hardware: appleSilicon,
              engine: engineWithBudget(28 * GIB),
              onDownloadStarted: () => {},
              estimateContext: 32_768,
              onEstimateContextChange: () => {},
            }),
          ),
        ),
      ),
    );
    await act(async () => query<HTMLButtonElement>('[data-testid="model-compatibility-toggle"]')!.click());
    assert.equal(panelTask(), "Text generation", "Browse's default Task is the panel's default");

    await choose("Task", "Embeddings");
    assert.equal(panelTask(), "Embeddings", "the panel follows Browse's Task filter");
    assert.equal(ranked()[0]![0], localEncoder.id, "the encoder ranks first for Embeddings");

    await choose("Task", "Any task");
    assert.equal(panelTask(), "Text generation", "Any task ranks for text generation");

    await choose("Ranking task", "Image and text");
    assert.equal(panelTask(), "Image and text");
    await choose("Task", "Embeddings");
    assert.equal(panelTask(), "Image and text", "after the user picks a panel Task, the panel keeps it");
    assert.deepEqual(ranked()[0], [vision.id, "compatible"]);
    assert.deepEqual(calls, [], "following the filter searches nothing and reads no details");
    assert.equal(fetches, 0);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    globalThis.fetch = oldFetch;
  }
});

// Reviewer defect (Low, remote windows): the machine facts must be this Mac's, never a remote
// workspace Host's, and the hardware line may say "This Mac" only for this Mac's facts.
test("in a remote-workspace window the ranking reads this Mac's facts through the local Host, not the remote Host", async () => {
  const window = testDom.window;
  const { useRemoteWorkspaceSessionStore } = await import("../src/store/remoteWorkspaceSessionStore.js");
  const remoteCalls: string[] = [];
  const localCalls: string[] = [];
  const recorder = (calls: string[]) => <T,>(name: string, value: T) => async () => {
    calls.push(name);
    return value;
  };
  const host = (calls: string[], facts: Record<string, unknown>) => {
    const record = recorder(calls);
    return {
      settingService: { get: record("settings.get", {}), update: record("settings.update", undefined) },
      providerSettingsService: {
        // The Library tab's model trio card reads the provider settings view; these tests do not exercise it.
        onDidChange: () => ({ dispose() {} }),
        getView: () => new Promise(() => {}),
        listOrvletEngineModels: record("listOrvletEngineModels", [localSmall]),
        getOrvletEngineState: record("getOrvletEngineState", engineWithBudget(12 * GIB)),
        listOrvletEngineDownloads: record("listOrvletEngineDownloads", []),
        getLocalMachineMemory: record("getLocalMachineMemory", facts),
        listLocalRuntimeApps: record("listLocalRuntimeApps", []),
      },
    };
  };
  const localHost = host(localCalls, { totalBytes: 16 * GIB, logicalCoreCount: 10, platform: "darwin", architecture: "arm64" });
  // The remote-workspace accessor the window uses for a remote tab: its provider settings are the remote Host's.
  const remoteWorkspace = { ...localHost, ...host(remoteCalls, { totalBytes: 64 * GIB, logicalCoreCount: 32, platform: "linux", architecture: "x64" }) };
  const previous = useRemoteWorkspaceSessionStore.getState().baseServices;
  useRemoteWorkspaceSessionStore.setState({ baseServices: localHost as never });
  const { createRoot } = await import("react-dom/client");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { StoreProvider } = await import("../src/store/StoreProvider.js");
  const { ModelLibrarySection } = await import("../src/settings/model-library/ModelLibrarySection.js");
  const { requestModelLibraryTab } = await import("../src/settings/model-library/modelLibraryTabRequest.js");
  const container = window.document.createElement("div");
  window.document.body.appendChild(container);
  const root = createRoot(container);
  requestModelLibraryTab("browse");
  try {
    await act(async () =>
      root.render(
        createElement(
          PlatformProvider,
          { platform: {} as never },
          createElement(ServiceProvider, { services: remoteWorkspace as never }, createElement(StoreProvider, { broadcastService: { onMessage: () => () => {}, send: async () => {} } as never, children: createElement(OrvletIntlProvider, null, createElement(ModelLibrarySection)) })),
        ),
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    await act(async () => window.document.querySelector<HTMLButtonElement>('[data-testid="model-compatibility-toggle"]')!.click());
    assert.equal(
      window.document.querySelector('[data-testid="model-compatibility-hardware"]')?.textContent,
      "This Mac: macOS on Apple silicon (arm64), 16 GB of memory, Orvlet Engine memory budget 12 GB. Memory uses the selected Estimate at context.",
    );
    assert.ok(localCalls.includes("getLocalMachineMemory"), "this Mac's facts come from the local Host");
    assert.deepEqual(remoteCalls, [], "the remote Host is never asked for machine facts or the Library");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useRemoteWorkspaceSessionStore.setState({ baseServices: previous });
  }
});
