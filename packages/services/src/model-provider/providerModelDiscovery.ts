/**
 * Model discovery for a user-configured provider endpoint.
 *
 * Every request here is an explicit user action (a "Fetch models" or "Detect local runtimes"
 * click); nothing in this module runs at startup or on a timer. It lists the models an endpoint
 * actually serves and, where the endpoint reports them, the facts the agent needs to use a model
 * well: context window, output limit, image input and tool calling.
 *
 * Standard OpenAI (`GET {base}/models`) and Anthropic (`GET {base}/models`) listings are read for
 * every provider. Local runtimes report more than the standard listing, so loopback and private
 * network endpoints are additionally asked through their native APIs:
 *
 * - Ollama: `/api/version`, `/api/show` (context length, capabilities, `num_ctx`), `/api/ps`
 * - LM Studio: `/api/v0/models` (type, state, max and loaded context length, capabilities)
 * - llama.cpp `llama-server`: `/props` (serving `n_ctx`, modalities) and `meta.n_ctx_train`
 * - vLLM: `max_model_len` on its `/v1/models` entries
 * - MTPLX, Osaurus, mlx-serve, oMLX and Inco Splash (1.3 and later): `owned_by` `mtplx`, `osaurus`,
 *   `mlx-serve`, `omlx` and `splash`; mlx-serve also answers Ollama's native API, so an Ollama-shaped
 *   answer is checked for it. oMLX's conversion pseudo-model is omitted; its exposed profiles remain.
 * - Unsloth Studio: `owned_by: "unsloth-studio"`; resident entries report the serving window as
 *   `context_length` and every entry reports whether it is `loaded` (the listing also names
 *   downloaded models that are not in memory).
 *
 * Credentials are passed in by the caller for the single request and never logged or returned.
 */

import {
  resolveFoundationModelsAuthHeaders,
  resolveFoundationModelsBaseUrl,
} from "@orvlet/shared/foundation-models-endpoint";
import {
  ProviderModelDiscoveryError,
  type DiscoveredModel,
  type DiscoveredRuntimeKind,
  type ProviderModelDiscoveryApiType,
  type ProviderModelDiscoveryInput,
  type ProviderModelDiscoveryResult,
} from "./providerModelDiscoveryTypes.js";
import { ollamaKvCacheBytesPerToken, ollamaRemoteNote, ollamaServerDefaultContext, readOllamaModelShape, readOllamaProvenance } from "./providerModelDiscoveryOllama.js";
import {
  hasExplicitNonKapitsaOwner,
  isKapitsaEntry,
  isKapitsaHealthCluster,
  readNonianServeHealth,
  withRuntimeFacts,
  type NonianServeHealth,
} from "./providerModelDiscoveryRuntimeFacts.js";
import { enrichFromLlamaCppProps, llamaCppRouterLaunch } from "./providerModelDiscoveryLlamaCpp.js";
import {
  compact,
  createHttp,
  firstPositive,
  isLocalNetworkHost,
  isPresent,
  isRecord,
  joinPath,
  looksLikeEmbeddingModel,
  mapWithConcurrency,
  parseBaseUrl,
  readBoolean,
  readNumber,
  readString,
  readStringArray,
  runtimeOrigin,
  sortModels,
  type Http,
} from "./providerModelDiscoveryHttp.js";

export * from "./providerModelDiscoveryTypes.js";
export { isLocalNetworkHost } from "./providerModelDiscoveryHttp.js";

const LOCAL_TIMEOUT_MS = 4_000;
const REMOTE_TIMEOUT_MS = 15_000;
const OLLAMA_SHOW_CONCURRENCY = 4;
const OLLAMA_SHOW_LIMIT = 64;

export async function discoverProviderModels(
  input: ProviderModelDiscoveryInput,
): Promise<ProviderModelDiscoveryResult> {
  // The well-known Apple Foundation Models endpoint is this instance's own bridge
  // (specs/foundation-models-supervision.md, "Port and endpoint").
  const fmAuthHeaders = resolveFoundationModelsAuthHeaders(input.baseUrl);
  const base = parseBaseUrl(resolveFoundationModelsBaseUrl(input.baseUrl));
  const local = isLocalNetworkHost(base.hostname);
  const http = createHttp(
    fmAuthHeaders ? { ...input, headers: { ...fmAuthHeaders, ...input.headers } } : input,
    local ? LOCAL_TIMEOUT_MS : REMOTE_TIMEOUT_MS,
  );
  const origin = runtimeOrigin(base);

  if (local) {
    // Native APIs first: they carry the serving context window that the OpenAI listing omits.
    const ollama = await discoverOllama(http, origin);
    if (ollama) return ollama;
    const lmStudio = await discoverLmStudio(http, origin);
    if (lmStudio) return lmStudio;
  }

  const listing = await readStandardListing(http, base, input.apiType);
  const ownerRuntime = identifyByOwner(listing);
  const explicitNonKapitsa = hasExplicitNonKapitsaOwner(listing);
  let runtime: DiscoveredRuntimeKind =
    input.apiType === "anthropic-messages"
      ? !explicitNonKapitsa && (ownerRuntime === "kapitsa" || listing.some(isKapitsaEntry))
        ? "kapitsa"
        : "anthropic-compatible"
      : ownerRuntime !== "openai-compatible"
        ? ownerRuntime
        : !explicitNonKapitsa && listing.some(isKapitsaEntry)
          ? "kapitsa"
          : "openai-compatible";
  let nonianHealth: NonianServeHealth | undefined;
  if (
    local &&
    (runtime === "nonian" ||
      (!explicitNonKapitsa && (runtime === "openai-compatible" || runtime === "anthropic-compatible")))
  ) {
    const [health, cluster] = await Promise.all([
      http.tryGetJson(joinPath(origin, "health")),
      runtime === "nonian" ? Promise.resolve(undefined) : http.tryGetJson(joinPath(origin, "cluster")),
    ]);
    nonianHealth = readNonianServeHealth(health);
    if (nonianHealth) {
      runtime = "nonian";
    } else if (!explicitNonKapitsa && isKapitsaHealthCluster(health, cluster)) {
      runtime = "kapitsa";
    }
  }
  const models = withRuntimeFacts(listing.map(parseStandardEntry).filter(isPresent), runtime, nonianHealth);

  // A runtime that names itself in `owned_by` (Unsloth Studio proxies llama-server's /props at its root) keeps its own
  // listing: /props describes the one resident model, not every listed entry (row 2335, live Studio 2026-11-10).
  if (local && runtime === "openai-compatible") {
    const llamaCpp = await enrichFromLlamaCppProps(http, origin, models);
    if (llamaCpp) return llamaCpp;
  }
  return { runtime, models: sortModels(models), notes: [] };
}

/** Runtimes that name themselves in the `owned_by` field of their OpenAI model listing. */
const OWNED_BY_RUNTIMES: Readonly<Record<string, DiscoveredRuntimeKind>> = {
  vllm: "vllm", mtplx: "mtplx", osaurus: "osaurus",
  "mlx-serve": "mlx-serve", omlx: "omlx", splash: "inco-splash", magnitude: "magnitude",
  tensorfold: "tensorfold", "rapid-mlx": "rapid-mlx", "vmlx-engine": "vmlx",
  "unsloth-studio": "unsloth", kapitsa: "kapitsa", rook: "nonian", nonian: "nonian", "wisp-local": "wisp-gateway", wisp: "wisp-fim",
};

function identifyByOwner(listing: readonly Record<string, unknown>[]): DiscoveredRuntimeKind {
  for (const entry of listing) {
    const owner = readString(entry, "owned_by");
    const runtime = owner ? OWNED_BY_RUNTIMES[owner] : undefined;
    if (runtime) return runtime;
  }
  return "openai-compatible";
}

/* ---------------------------------------------------------------- standard listing */

async function readStandardListing(
  http: Http,
  base: URL,
  apiType: ProviderModelDiscoveryApiType,
): Promise<Record<string, unknown>[]> {
  const candidates = [joinPath(base, "models")];
  // Some compatible endpoints are configured without their version segment (for example an
  // Anthropic-compatible base such as `https://openrouter.ai/api`); their listing lives under /v1.
  if (!/\/v\d+(?:beta)?\/?$/.test(base.pathname)) candidates.push(joinPath(base, "v1/models"));
  let lastError: ProviderModelDiscoveryError | undefined;
  for (const url of candidates) {
    try {
      const body = await http.getJson(url, apiType === "anthropic-messages" ? "anthropic" : "bearer");
      const entries = extractEntries(body);
      if (entries) return entries;
      lastError = new ProviderModelDiscoveryError(
        "The endpoint answered, but not with a model list.",
        "unexpected-response",
      );
    } catch (error) {
      if (!(error instanceof ProviderModelDiscoveryError) || error.code !== "not-found") throw error;
      lastError = error;
    }
  }
  throw (
    lastError ??
    new ProviderModelDiscoveryError("The endpoint does not list its models.", "not-found")
  );
}

function extractEntries(body: unknown): Record<string, unknown>[] | undefined {
  const list = Array.isArray(body)
    ? body
    : isRecord(body)
      ? Array.isArray(body.data)
        ? body.data
        : Array.isArray(body.models)
          ? body.models
          : undefined
      : undefined;
  return list?.filter(isRecord);
}

function parseStandardEntry(entry: Record<string, unknown>): DiscoveredModel | undefined {
  const modelId = readString(entry, "id") ?? readString(entry, "name") ?? readString(entry, "model");
  if (!modelId) return undefined;
  if (modelId === "MarkItDown" && readString(entry, "owned_by") === "omlx") return undefined; // converter, not a model
  const meta = isRecord(entry.meta) ? entry.meta : undefined;
  const topProvider = isRecord(entry.top_provider) ? entry.top_provider : undefined;
  const architecture = isRecord(entry.architecture) ? entry.architecture : undefined;
  const capabilities = entry.capabilities;
  const supportedParameters = readStringArray(entry, "supported_parameters");
  // Hugging Face's router lists each upstream provider that serves the model.
  const upstream = Array.isArray(entry.providers)
    ? entry.providers.filter(isRecord).filter((provider) => readString(provider, "status") !== "error")
    : [];
  const upstreamContext = upstream.map((provider) => readNumber(provider, "context_length")).filter(isPresent);
  const inputModalities = architecture ? readStringArray(architecture, "input_modalities") : undefined;
  // A llama.cpp router lists each model with the arguments its instance is started with; an
  // unloaded model has no `meta`, so its `--ctx-size` is the only report of the serving window.
  const launch = llamaCppRouterLaunch(entry);
  const launchContext = launch?.contextSize;
  const contextWindow = firstPositive(
    readNumber(entry, "context_length"),
    readNumber(entry, "context_window"),
    readNumber(entry, "max_context_length"),
    readNumber(entry, "max_model_len"),
    readNumber(entry, "max_input_tokens"),
    readNumber(entry, "contextSize"),
    topProvider && readNumber(topProvider, "context_length"),
    meta && readNumber(meta, "n_ctx"),
    launchContext,
    meta && readNumber(meta, "n_ctx_train"),
    upstreamContext.length ? Math.max(...upstreamContext) : undefined,
  );
  // Kapitsa reports how much of that window one conversation can actually hold on this Mac
  // (context_fit, an integer token count); the usable serving window is the smaller of the two
  // (specs/kapitsa-local-provider-row-2150.md). No other listing sends this field.
  const contextFit = readNumber(entry, "context_fit");
  const fittingContextWindow =
    contextWindow !== undefined && contextFit !== undefined && Number.isInteger(contextFit) && contextFit > 0
      ? Math.min(contextWindow, contextFit)
      : contextWindow;
  const maxOutputTokens = firstPositive(
    readNumber(entry, "max_completion_tokens"),
    readNumber(entry, "max_output_tokens"),
    readNumber(entry, "max_tokens"),
    topProvider && readNumber(topProvider, "max_completion_tokens"),
  );
  const supportsImage =
    inputModalities?.includes("image") ??
    (isRecord(capabilities) ? readBoolean(capabilities, "vision") : undefined) ??
    (Array.isArray(capabilities) ? capabilities.includes("vision") || undefined : undefined);
  const supportsToolCall =
    // The Orvlet Engine says per model, true or false, whether its chat template renders tools.
    readBoolean(entry, "supports_tools") ??
    (supportedParameters ? supportedParameters.includes("tools") : undefined) ??
    (isRecord(capabilities)
      ? (readBoolean(capabilities, "function_calling") ?? readBoolean(capabilities, "toolCalling"))
      : undefined) ??
    (Array.isArray(capabilities)
      ? capabilities.includes("tools") || capabilities.includes("tool_use") || undefined
      : undefined) ??
    (upstream.length ? upstream.some((provider) => readBoolean(provider, "supports_tools") === true) : undefined);
  const supportsReasoning =
    (supportedParameters
      ? supportedParameters.includes("reasoning") || supportedParameters.includes("include_reasoning")
      : undefined) ??
    (isRecord(capabilities) ? readBoolean(capabilities, "reasoning") : undefined) ??
    // Array form, as the Orvlet Engine's own listing sends it: `["chat", "reasoning", …]`.
    // Ollama-shaped listings name the same fact "thinking".
    (Array.isArray(capabilities)
      ? capabilities.includes("reasoning") || capabilities.includes("thinking") || undefined
      : undefined) ??
    // Rapid-MLX names the parser it uses to split reasoning from the answer.
    (readString(entry, "reasoning_parser") || readStringArray(entry, "supported_reasoning_levels")?.length
      ? true
      : undefined);
  const servingContext = firstPositive(meta ? readNumber(meta, "n_ctx") : undefined, launchContext);
  const trainedContext = meta ? readNumber(meta, "n_ctx_train") : undefined;
  const llamaCppSource = readString(entry, "source");
  // Unsloth reports residency as a plain `loaded` flag on every entry, loaded or only downloaded.
  // Kapitsa reports the resident model as `active`.
  const loaded = launch?.loaded ?? readBoolean(entry, "loaded") ?? readBoolean(entry, "active");
  const tier = readString(entry, "tier");
  const kind: DiscoveredModel["kind"] = looksLikeEmbeddingModel(modelId, readString(entry, "type"))
    ? "embedding"
    : tier?.toLowerCase() === "fim"
      ? "completion"
      : "chat";
  return compact<DiscoveredModel>({
    modelId,
    ...(loaded !== undefined ? { loaded } : {}),
    llamaCppSource:
      llamaCppSource === "preset" || llamaCppSource === "models_dir" || llamaCppSource === "cache"
        ? llamaCppSource
        : undefined,
    deletable: readBoolean(entry, "can_remove"),
    maxContextWindow:
      servingContext !== undefined && trainedContext !== undefined && trainedContext !== servingContext
        ? trainedContext
        : undefined,
    displayName: readString(entry, "display_name") ?? readString(entry, "name"),
    contextWindow: fittingContextWindow,
    maxOutputTokens,
    supportsImage,
    supportsToolCall: kind === "completion" ? (supportsToolCall === false ? false : undefined) : supportsToolCall,
    supportsReasoning: kind === "completion" ? (supportsReasoning === false ? false : undefined) : supportsReasoning,
    tier,
    kind,
  });
}

/* ---------------------------------------------------------------- Ollama */

function positiveInteger(value: number | undefined): number | undefined {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : undefined;
}

async function discoverOllama(http: Http, origin: URL): Promise<ProviderModelDiscoveryResult | undefined> {
  const version = await http.tryGetJson(joinPath(origin, "api/version"));
  if (!isRecord(version) || typeof version.version !== "string") return undefined;
  const runtimeVersion = version.version;
  // Kapitsa 0.2.40 also answers Ollama's /api/version and /api/tags; it names itself in /health + /cluster
  // (specs/kapitsa-local-provider-row-2150.md), so its own listing (with context_length) stays in charge.
  const [kapitsaHealth, kapitsaCluster] = await Promise.all([
    http.tryGetJson(joinPath(origin, "health")),
    http.tryGetJson(joinPath(origin, "cluster")),
  ]);
  if (isKapitsaHealthCluster(kapitsaHealth, kapitsaCluster)) return undefined;
  const tags = await http.getJson(joinPath(origin, "api/tags"), "bearer");
  const entries = isRecord(tags) && Array.isArray(tags.models) ? tags.models.filter(isRecord) : [];
  const running = await http.tryGetJson(joinPath(origin, "api/ps"));
  const loadedContext = new Map<string, number | undefined>();
  // Memory a model needs on this Mac: what it uses when loaded (`/api/ps`), else its size on disk.
  const memoryBytes = new Map<string, number | undefined>();
  const diskBytes = new Map<string, number | undefined>();
  const runningModels = isRecord(running) && Array.isArray(running.models) ? running.models.filter(isRecord) : [];
  const provenance = readOllamaProvenance(entries, runningModels);
  for (const entry of entries) {
    const name = readString(entry, "name") ?? readString(entry, "model");
    if (name) memoryBytes.set(name, positiveInteger(readNumber(entry, "size")));
    if (name) diskBytes.set(name, positiveInteger(readNumber(entry, "size")));
  }
  for (const model of runningModels) {
    const name = readString(model, "name") ?? readString(model, "model");
    if (name) loadedContext.set(name, readNumber(model, "context_length"));
    const loadedBytes = positiveInteger(readNumber(model, "size"));
    if (name && loadedBytes !== undefined) memoryBytes.set(name, loadedBytes);
  }
  // Ollama 0.34+ lists each model's capabilities in `/api/tags` too; they stand in when `/api/show`
  // fails or is skipped for a model.
  const listedCapabilities = new Map<string, readonly string[]>();
  for (const entry of entries) {
    const name = readString(entry, "name") ?? readString(entry, "model");
    const listed = readStringArray(entry, "capabilities");
    if (name && listed) listedCapabilities.set(name, listed);
  }
  const names = entries
    .map((entry) => readString(entry, "name") ?? readString(entry, "model"))
    .filter(isPresent);
  const shown = await mapWithConcurrency(names.slice(0, OLLAMA_SHOW_LIMIT), OLLAMA_SHOW_CONCURRENCY, (name) =>
    http.tryPostJson(joinPath(origin, "api/show"), { model: name }),
  );
  const shapes = names.map((_name, index) => readOllamaModelShape(shown[index]));
  const serverDefaultContext = ollamaServerDefaultContext(names, shapes, loadedContext);
  const models = names.map((name, index): DiscoveredModel => {
    const { show, info, trained, numCtx } = shapes[index]!;
    const capabilities =
      (isRecord(show) ? readStringArray(show, "capabilities") : undefined) ?? listedCapabilities.get(name);
    const kvPerToken = info ? ollamaKvCacheBytesPerToken(info) : undefined;
    const serving = firstPositive(loadedContext.get(name), numCtx);
    return compact<DiscoveredModel>({
      modelId: name,
      contextWindow: serving ?? trained,
      maxContextWindow: serving !== undefined && trained !== undefined && trained !== serving ? trained : undefined,
      supportsImage: capabilities ? capabilities.includes("vision") : undefined,
      supportsToolCall: capabilities ? capabilities.includes("tools") : undefined,
      supportsReasoning: capabilities ? capabilities.includes("thinking") : undefined,
      loaded: loadedContext.has(name),
      modelMemoryBytes: memoryBytes.get(name),
      vramBytes: provenance.vramBytes.get(name),
      remoteModel: provenance.remote.get(name)?.model,
      remoteHost: provenance.remote.get(name)?.host,
      sizeBytes: diskBytes.get(name),
      kvCacheBytesPerToken: kvPerToken,
      // Unloaded and without num_ctx: Ollama serves it with its default, not the trained maximum.
      defaultServingContext:
        serving === undefined
          ? {
              runtime: "ollama" as const,
              ...(serverDefaultContext !== undefined ? { tokens: serverDefaultContext } : {}),
              runtimeVersion,
            }
          : undefined,
      kind:
        capabilities && capabilities.includes("embedding") && !capabilities.includes("completion")
          ? "embedding"
          : looksLikeEmbeddingModel(name)
            ? "embedding"
            : "chat",
    });
  });
  const notes: string[] = [];
  const remoteNote = ollamaRemoteNote(models);
  if (remoteNote) notes.push(remoteNote);
  if (names.length > OLLAMA_SHOW_LIMIT) {
    notes.push(`Details were read for the first ${OLLAMA_SHOW_LIMIT} of ${names.length} models.`);
  }
  if (models.some((model) => model.kind === "chat" && model.loaded === false && model.maxContextWindow === undefined)) {
    notes.push(
      "Ollama serves each request with its configured context length (OLLAMA_CONTEXT_LENGTH or a model's num_ctx), which can be smaller than the model's maximum shown here. Long agent sessions need a context length of at least 32K.",
    );
  }
  // mlx-serve (port 11234) and vMLX (port 8000, /api/version since 1.6.82) speak Ollama's API
  // too; a runtime that names itself in `owned_by` on /v1/models wins over the Ollama shape.
  const runtime: DiscoveredRuntimeKind = (await ownerNamedRuntime(http, origin)) ?? "ollama";
  // mlx-serve's and vMLX's defaults are not Ollama's; their models carry no Ollama default context.
  const listed =
    runtime === "ollama" ? models : models.map(({ defaultServingContext: _ignored, ...model }) => model);
  return { runtime, models: sortModels(listed), notes: runtime === "ollama" ? notes : [] };
}

async function ownerNamedRuntime(http: Http, origin: URL): Promise<DiscoveredRuntimeKind | undefined> {
  const listing = extractEntries(await http.tryGetJson(joinPath(origin, "v1/models")));
  if (!listing) return undefined;
  const runtime = identifyByOwner(listing);
  // A generic listing leaves the Ollama-shaped answer in charge of the origin.
  return runtime === "openai-compatible" ? undefined : runtime;
}

/* ---------------------------------------------------------------- LM Studio */

async function discoverLmStudio(http: Http, origin: URL): Promise<ProviderModelDiscoveryResult | undefined> {
  const body = await http.tryGetJson(joinPath(origin, "api/v0/models"));
  const entries = extractEntries(body);
  if (!entries || !entries.every((entry) => typeof entry.id === "string" && "type" in entry)) {
    return undefined;
  }
  const models = entries.map((entry): DiscoveredModel => {
    const modelId = String(entry.id);
    const type = readString(entry, "type");
    const loadedContext = readNumber(entry, "loaded_context_length");
    const maxContext = readNumber(entry, "max_context_length");
    const capabilities = readStringArray(entry, "capabilities");
    return compact<DiscoveredModel>({
      modelId,
      contextWindow: firstPositive(loadedContext, maxContext),
      maxContextWindow: loadedContext !== undefined && maxContext !== undefined && maxContext !== loadedContext ? maxContext : undefined,
      supportsImage: type === "vlm" ? true : type === "llm" ? false : undefined,
      supportsToolCall: capabilities ? capabilities.includes("tool_use") : undefined,
      // The same capabilities array, read for reasoning exactly as Ollama's is: either
      // spelling counts, and an array without either is an explicit no, as for tools
      // above (no array at all stays unknown).
      supportsReasoning: capabilities
        ? capabilities.includes("reasoning") || capabilities.includes("thinking")
        : undefined,
      loaded: readString(entry, "state") === "loaded",
      kind: type === "embeddings" || looksLikeEmbeddingModel(modelId) ? "embedding" : "chat",
    });
  });
  return {
    runtime: "lm-studio",
    models: sortModels(models),
    notes: models.some((model) => model.kind === "chat" && !model.loaded)
      ? ["LM Studio loads a model with its own context length setting; the value shown for an unloaded model is its maximum."]
      : [],
  };
}

