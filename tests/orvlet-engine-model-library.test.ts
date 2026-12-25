// Model library (specs/orvlet-engine.md, "Model library, Browse and Downloads"): protocol schemas,
// the engine options Main builds, menu bar download lines and the page's pure helpers.
import assert from "node:assert/strict";
import test from "node:test";
import {
  hostOrvletEngineRequestSchema,
  hostOrvletEngineResultSchema,
  orvletEngineLicenseAcceptanceKey,
  orvletEngineOptionsSchema,
  orvletEngineOutputMessageSchema,
  type OrvletEngineDownload,
  type OrvletEngineModel,
  type OrvletEngineSearchResult,
} from "../packages/shared/src/orvlet-engine.ts";
import { buildOrvletEngineOptions } from "../packages/desktop/src/main/orvletEngine.ts";
import { orvletEngineDownloadMenuLines } from "../packages/desktop/src/main/desktopEngineMenu.ts";
import {
  downloadProgressText,
  filterSearchResults,
  libraryActions,
  libraryFitInput,
  libraryHasRepository,
  recommendSearchResults,
} from "../packages/ui/src/settings/model-library/modelLibraryShared.ts";

const GIB = 1024 ** 3;
const permissive = { id: "apache-2.0", category: "permissive" as const, requiresAcceptance: false, summary: "ok" };

function download(overrides: Partial<OrvletEngineDownload> = {}): OrvletEngineDownload {
  return {
    id: "d1", repository: "mlx-community/Tiny-4bit", revision: "a".repeat(40), format: "mlx",
    displayName: "mlx-community/Tiny-4bit", license: permissive, totalBytes: 400 * 1024 ** 2,
    destinationPath: "/m/mlx-community--Tiny-4bit", phase: "downloading", receivedBytes: 100 * 1024 ** 2,
    reusedBytes: 0, createdAt: 1, updatedAt: 1, ...overrides,
  };
}

function model(overrides: Partial<OrvletEngineModel>): OrvletEngineModel {
  return {
    id: "x", name: "x", source: "orvlet", format: "mlx", path: "/m/x", sizeBytes: GIB, kind: "chat", readiness: "",
    ...overrides,
  };
}

test("the engine's downloads event and Model library host messages validate", () => {
  const event = orvletEngineOutputMessageSchema.safeParse({
    type: "event", event: "downloads",
    // The engine also sends files and the staging path; extra fields pass through.
    downloads: [{ ...download(), files: [{ path: "config.json", size: 10, gitOid: "b".repeat(40) }], stagingPath: "/m/.orvlet-downloads/d1" }],
  });
  assert.equal(event.success, true);
  assert.equal(
    hostOrvletEngineRequestSchema.safeParse({
      type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "startDownload",
      source: "modelscope", repository: "owner/name", format: "gguf", variant: "M-Q4_K_M", acceptLicense: "llama3.1",
    }).success,
    true,
  );
  // Row 2131: a pinned revision is a full lowercase 40-hex commit id; anything else is refused.
  const pinned = (revision: string) =>
    hostOrvletEngineRequestSchema.safeParse({
      type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "startDownload",
      source: "huggingface", repository: "RecursiveSI/flint-int4", format: "mlx", revision,
    }).success;
  assert.equal(pinned("3b93f9053b530488405ae9fca51d4900d6ce21f0"), true);
  assert.equal(pinned("main"), false);
  assert.equal(pinned("3b93f905"), false);
  assert.equal(pinned("3B93F9053B530488405AE9FCA51D4900D6CE21F0"), false);
  assert.equal(
    hostOrvletEngineRequestSchema.safeParse({
      type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "searchModels", source: "vendor-catalog",
    }).success,
    false,
    "only explicitly supported hubs cross the Host/Main boundary",
  );
  assert.equal(
    hostOrvletEngineRequestSchema.safeParse({
      type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "searchModels", format: "onnx",
    }).success,
    false,
    "only MLX and GGUF are searched",
  );
  assert.equal(
    hostOrvletEngineResultSchema.safeParse({ type: "orvlet-engine-result", requestId: crypto.randomUUID(), ok: true, downloads: [download()] }).success,
    true,
  );
  assert.equal(orvletEngineLicenseAcceptanceKey({ ...permissive, id: null }), "none");
});

test("Main hands the engine its models folder, download list folder and proxy settings", () => {
  const defaults = buildOrvletEngineOptions({}, "/Users/me/.orvlet", "/Users/me");
  assert.equal(defaults.modelsDirectory, "/Users/me/.orvlet/models");
  assert.equal(defaults.stateDirectory, "/Users/me/.orvlet/engine");
  assert.equal(defaults.automaticPromptCachePersistence, false);
  assert.equal(defaults.network, undefined, "no proxy setting keeps macOS's system proxies");
  const custom = buildOrvletEngineOptions(
    { orvletModelsDirectory: "/Volumes/Models", httpProxy: " http://proxy:3128 ", httpProxyNoProxy: "localhost", httpProxyCaCertPath: "/ca.pem" },
    "/Users/me/.orvlet",
    "/Users/me",
  );
  assert.equal(custom.modelsDirectory, "/Volumes/Models");
  assert.deepEqual(custom.network, { httpProxy: "http://proxy:3128", noProxy: "localhost", caCertificatePath: "/ca.pem" });
  assert.equal(orvletEngineOptionsSchema.safeParse(custom).success, true);
  const persistentCache = buildOrvletEngineOptions({ orvletAutomaticPromptCachePersistence: true }, "/data", "/home");
  assert.equal(orvletEngineOptionsSchema.parse(persistentCache).automaticPromptCachePersistence, true);
  assert.equal(orvletEngineOptionsSchema.safeParse({ ...persistentCache, automaticPromptCachePersistence: "enabled" }).success, false);
  assert.equal(
    buildOrvletEngineOptions({ orvletModelsDirectory: "relative/models" }, "/r", "/h").modelsDirectory,
    "/r/models",
    "a relative folder is not used",
  );
});

test("the menu bar extra shows active downloads only", () => {
  assert.deepEqual(
    orvletEngineDownloadMenuLines([
      download(),
      download({ id: "d2", phase: "queued", displayName: "org/Queued" }),
      download({ id: "d3", phase: "completed" }),
      download({ id: "d4", phase: "paused" }),
    ]),
    ["Downloading Tiny-4bit: 25% of 400 MB", "Queued: Queued"],
  );
  assert.deepEqual(orvletEngineDownloadMenuLines(undefined), []);
});

test("Library rows delete only Orvlet's own models and point to the owning app otherwise", () => {
  assert.equal(libraryActions(model({ source: "orvlet", deletable: true })).canDelete, true);
  assert.equal(libraryActions(model({ source: "orvlet", deletable: false })).canDelete, false);
  for (const source of ["lmstudio", "ollama", "huggingface"]) {
    const actions = libraryActions(model({ source, deletable: true }));
    assert.equal(actions.canDelete, false, `${source} is never deleted by Orvlet`);
    assert.ok(actions.removalHint);
  }
  assert.equal(libraryActions(model({ source: "lmstudio" })).ownerApp?.templateId, "lm-studio");
  assert.equal(libraryActions(model({ source: "ollama", name: "llama3:8b" })).removalHint?.includes("ollama rm llama3:8b"), true);
  assert.equal(libraryActions(model({ kind: "embedding" })).canLoad, false);
});

test("the Library fit counts a GGUF's KV cache for the 32K context the engine serves", () => {
  const input = libraryFitInput(
    model({ format: "gguf", sizeBytes: 4 * GIB, contextTokens: 131_072, kvBytesPerToken: 1000 }),
    64 * GIB,
  );
  assert.equal(input.contextTokens, 32_768);
  assert.equal(input.kvCacheBytesPerToken, 1000);
  const mlx = libraryFitInput(model({ layers: 28, kvHeads: 8, headSize: 128, contextTokens: 40_960 }), 64 * GIB);
  assert.equal(mlx.kvCacheBytesPerToken, 28 * 8 * 256 * 2);
  assert.equal(mlx.contextTokens, 40_960);
});

test("Browse filters by size and fit on this Mac and marks repositories already here", () => {
  const result = (id: string, weightBytes?: number, parameterCount?: number): OrvletEngineSearchResult => ({
    id, author: "o", format: "mlx", downloads: 1, likes: 0, gated: "false", license: permissive, tags: [],
    ...(weightBytes ? { weightBytes } : {}),
    ...(parameterCount ? { parameterCount } : {}),
  });
  const results = [result("o/small", GIB, 1e9), result("o/large", 20 * GIB), result("o/unknown")];
  assert.deepEqual(filterSearchResults(results, { size: "any", fitsOnly: false }, 16 * GIB).map((entry) => entry.id), ["o/small", "o/large", "o/unknown"]);
  assert.deepEqual(filterSearchResults(results, { size: "8", fitsOnly: false }, 16 * GIB).map((entry) => entry.id), ["o/small"]);
  assert.deepEqual(filterSearchResults(results, { size: "any", fitsOnly: true }, 16 * GIB).map((entry) => entry.id), ["o/small"]);
  assert.deepEqual(recommendSearchResults(results, 16 * GIB).map((entry) => entry.id), ["o/small"]);
  const library = [
    model({ id: "orvlet/o--gguf--Q4_K_M/m.gguf", source: "orvlet" }),
    model({ id: "lmstudio/o/lm/file.gguf", source: "lmstudio" }),
    model({ id: "org/cached", source: "huggingface", repository: "org/cached" }),
  ];
  assert.equal(libraryHasRepository(library, "o/gguf"), true);
  assert.equal(libraryHasRepository(library, "o/lm"), true);
  assert.equal(libraryHasRepository(library, "org/cached"), true);
  assert.equal(libraryHasRepository(library, "org/cached", "modelscope"), false, "a Hugging Face cache does not identify the same ModelScope repository");
  assert.equal(
    libraryHasRepository([...library, model({ id: "orvlet/modelscope--org--cached", source: "orvlet" })], "org/cached", "modelscope"),
    true,
  );
  assert.equal(
    libraryHasRepository([...library, model({ id: "orvlet/modelscope--org--gguf/model.gguf", source: "orvlet" })], "org/gguf", "modelscope"),
    true,
    "a ModelScope GGUF file id remains tagged by its repository folder",
  );
  assert.equal(libraryHasRepository(library, "o/other"), false);
});

test("download progress names bytes, percent, rate and reuse", () => {
  assert.equal(
    downloadProgressText(download({ bytesPerSecond: 12 * 1024 ** 2, reusedBytes: 50 * 1024 ** 2 })),
    "100 MB of 400 MB (25%) · 12 MB/s · 50 MB reused from another cache",
  );
  assert.equal(downloadProgressText(download({ phase: "paused", bytesPerSecond: 5 })), "100 MB of 400 MB (25%)");
});

// Row 2131: Main hands a pinned revision to the engine unchanged and adds none when none was asked for.
test("Main passes a download's pinned revision to the engine and none otherwise", async () => {
  const { answerOrvletEngineRequest } = await import("../packages/desktop/src/main/orvletEngineRequests.ts");
  const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  const supervisor = {
    state: () => ({}),
    library: async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      throw new Error(`revision_unavailable: stop here, the engine would answer ${method}`);
    },
  };
  const base = { type: "orvlet-engine-request" as const, requestId: crypto.randomUUID(), operation: "startDownload" as const, source: "huggingface" as const, repository: "RecursiveSI/flint-int4", format: "mlx" as const };
  const pin = "3b93f9053b530488405ae9fca51d4900d6ce21f0";
  await answerOrvletEngineRequest(supervisor as never, { ...base, revision: pin }).catch(() => undefined);
  await answerOrvletEngineRequest(supervisor as never, base).catch(() => undefined);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.params?.revision, pin);
  assert.equal("revision" in (calls[1]?.params ?? {}), false);
});


test("Main forwards companion acceptance and expected revision unchanged", async () => {
  const { answerOrvletEngineRequest } = await import("../packages/desktop/src/main/orvletEngineRequests.ts");
  let sent: Record<string, unknown> | undefined;
  const supervisor = {state:()=>({}),library:async (_method:string,params:Record<string,unknown>)=>{sent=params;throw new Error("fixture stop before native effect");}};
  const expectedRevision="a".repeat(40),acceptCompanionLicense="b".repeat(64);
  const request=hostOrvletEngineRequestSchema.parse({type:"orvlet-engine-request",requestId:crypto.randomUUID(),operation:"startDownload",source:"huggingface",repository:"owner/model",format:"mlx",expectedRevision,acceptCompanionLicense});
  await answerOrvletEngineRequest(supervisor as never,request).catch(()=>undefined);
  assert.equal(sent?.expectedRevision,expectedRevision);
  assert.equal(sent?.acceptCompanionLicense,acceptCompanionLicense);
  assert.equal(hostOrvletEngineRequestSchema.safeParse({...request,acceptCompanionLicense:"unbound license name"}).success,false);
});


test("Host bridge retains companion acceptance and expected revision through its real request schema", async () => {
  const { createOrvletEngineMainBridge } = await import("../packages/desktop/src/host/orvletEngineMainBridge.ts");
  const expectedRevision="a".repeat(40),acceptCompanionLicense="b".repeat(64);
  let sent: Record<string, unknown> | undefined;
  const bridge=createOrvletEngineMainBridge({postToMain:message=>{sent=message;queueMicrotask(()=>bridge.handleResult({type:"orvlet-engine-result",requestId:message.requestId,ok:false,error:"fixture stop before Main effect"}));}});
  try {
    await assert.rejects(bridge.startDownload({source:"huggingface",repository:"owner/model",format:"mlx",expectedRevision,acceptCompanionLicense}),/fixture stop/u);
    assert.equal(sent?.expectedRevision,expectedRevision);
    assert.equal(sent?.acceptCompanionLicense,acceptCompanionLicense);
  } finally {bridge.dispose();}
});
