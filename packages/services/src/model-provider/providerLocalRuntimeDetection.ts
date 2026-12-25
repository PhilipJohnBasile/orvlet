/**
 * Finds model runtimes already serving on this Mac.
 *
 * Runs only when the user asks ("Detect local runtimes"); it never runs at startup or in the
 * background. Each candidate is one loopback port probed with a short timeout, so a scan with
 * nothing running finishes in well under a second and sends nothing off the machine.
 */
import { createSameOriginRedirectFetch } from "@orvlet/provider";
import { discoverProviderModels } from "./providerModelDiscovery.js";
import { readNonianServeHealth } from "./providerModelDiscoveryRuntimeFacts.js";
import { readIncoSplashStatus } from "@orvlet/shared/local-runtime-inspection";
import type {
  DiscoveredRuntimeKind,
  ProviderModelDiscoveryApiType,
  ProviderModelDiscoveryResult,
} from "./providerModelDiscoveryTypes.js";

export interface LocalRuntimeCandidate {
  /** Template the detected runtime maps to, when the catalog has one. */
  readonly templateId: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly apiType: ProviderModelDiscoveryApiType;
  /** Suppress an otherwise generic answer; only a runtime identified by its API is reported. */
  readonly requiresIdentification?: boolean;
}

/** Default ports of the runtimes Orvlet has templates for, in the order results are shown. */
export const LOCAL_RUNTIME_CANDIDATES: readonly LocalRuntimeCandidate[] = [
  { templateId: "apple-foundation-models", name: "Apple Foundation Models", baseUrl: "http://127.0.0.1:18090/v1", apiType: "openai-chat-completions" },
  { templateId: "ollama", name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", apiType: "openai-chat-completions" },
  { templateId: "lm-studio", name: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1", apiType: "openai-chat-completions" },
  { templateId: "llama-cpp", name: "llama.cpp, MLX LM server, Strata or TensorFold", baseUrl: "http://127.0.0.1:8080/v1", apiType: "openai-chat-completions" },
  { templateId: "local-openai-compatible", name: "vLLM, oMLX, MTPLX, Rapid-MLX, vMLX or Inco Splash", baseUrl: "http://127.0.0.1:8000/v1", apiType: "openai-chat-completions" },
  // Rapid-MLX without --port takes the first free port in 8000-8009. These fallback ports are
  // reported only when the answer identifies the runtime; a port alone still names nothing.
  ...Array.from({ length: 9 }, (_, index) => {
    const port = 8001 + index;
    return {
      templateId: "local-openai-compatible",
      name: `Local server on port ${port}`,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiType: "openai-chat-completions" as const,
      requiresIdentification: true,
    };
  }),
  // Osaurus and Atomic Chat both default to 1337; the answer tells them apart.
  { templateId: "osaurus", name: "Osaurus or Atomic Chat", baseUrl: "http://127.0.0.1:1337/v1", apiType: "openai-chat-completions" },
  { templateId: "mlx-serve", name: "mlx-serve", baseUrl: "http://127.0.0.1:11234/v1", apiType: "openai-chat-completions" },
  // Magnitude's documented OpenAI base keeps /inference in the path; /health on the same
  // origin names the service ("magnitude-acn", measured on 0.2.11).
  { templateId: "magnitude", name: "Magnitude", baseUrl: "http://127.0.0.1:10100/inference/v1", apiType: "openai-chat-completions" },
  // Llama's macOS app serves its llama.cpp server on its own port; discovery still reports
  // the llama.cpp facts, and this candidate presents the answer under the app's name.
  { templateId: "llama-app", name: "Llama", baseUrl: "http://127.0.0.1:9931/v1", apiType: "openai-chat-completions" },
  // rec (Recursive Flint) serves on 11500 behind a bearer token it prints with `rec auth token`; the
  // keyless probe normally ends as "running, needs a key" and Orvlet never reads that token itself
  // (specs/flint-model-library.md, "rec server").
  { templateId: "rec", name: "rec (Recursive Flint)", baseUrl: "http://127.0.0.1:11500/v1", apiType: "openai-chat-completions" },
  // Unsloth Studio's backend needs a key by default (keyless API access is an Unsloth setting),
  // so the keyless probe normally ends as "running, needs a key".
  { templateId: "unsloth", name: "Unsloth", baseUrl: "http://127.0.0.1:8888/v1", apiType: "openai-chat-completions" },
  // Kapitsa started with --private serves its Anthropic Messages API on loopback 8000 and always
  // needs the key it was started with. A generic server on 8000 is not reported: the answer must
  // name Kapitsa (its /health and /cluster answers; specs/kapitsa-local-provider-row-2150.md).
  { templateId: "kapitsa", name: "Kapitsa", baseUrl: "http://127.0.0.1:8000", apiType: "anthropic-messages", requiresIdentification: true },
  // Local Wisp stack (specs/wisp-local-runtime-integration.md): every candidate requires a positive
  // signature match so unrelated servers on these ports are never reported.
  { templateId: "wisp-gateway", name: "Wisp Gateway", baseUrl: "http://127.0.0.1:8090/v1", apiType: "openai-chat-completions", requiresIdentification: true },
  { templateId: "wisp-fim", name: "Wisp FIM", baseUrl: "http://127.0.0.1:8092/v1", apiType: "openai-chat-completions", requiresIdentification: true },
  { templateId: "wisp-fim", name: "Wisp FIM (Ripple)", baseUrl: "http://127.0.0.1:8240/v1", apiType: "openai-chat-completions", requiresIdentification: true },
  { templateId: "kapitsa-openai", name: "Kapitsa (OpenAI)", baseUrl: "http://127.0.0.1:8238/v1", apiType: "openai-chat-completions", requiresIdentification: true },
  { templateId: "kapitsa-openai", name: "Kapitsa (Fast)", baseUrl: "http://127.0.0.1:8291/v1", apiType: "openai-chat-completions", requiresIdentification: true },
  { templateId: "kapitsa-openai", name: "Kapitsa (Deep)", baseUrl: "http://127.0.0.1:8292/v1", apiType: "openai-chat-completions", requiresIdentification: true },
];

/** Environment switch for isolated test runs: no default runtime port is probed. */
export const LOCAL_RUNTIME_DETECTION_ENV = "ORVLET_LOCAL_RUNTIME_DETECTION";

/**
 * The default-port candidates, or none when `ORVLET_LOCAL_RUNTIME_DETECTION` is `off`, `0`,
 * `false` or `no` (specs/provider-neutral-models.md, "Test override").
 */
export function defaultLocalRuntimeCandidates(env: NodeJS.ProcessEnv = process.env): readonly LocalRuntimeCandidate[] {
  const value = env[LOCAL_RUNTIME_DETECTION_ENV]?.trim().toLowerCase();
  return value === "off" || value === "0" || value === "false" || value === "no" ? [] : LOCAL_RUNTIME_CANDIDATES;
}

const RUNTIME_NAMES: Partial<Record<DiscoveredRuntimeKind, { templateId: string; name: string }>> = {
  ollama: { templateId: "ollama", name: "Ollama" },
  "lm-studio": { templateId: "lm-studio", name: "LM Studio" },
  "llama.cpp": { templateId: "llama-cpp", name: "llama.cpp" },
  vllm: { templateId: "local-openai-compatible", name: "vLLM" },
  "mlx-serve": { templateId: "mlx-serve", name: "mlx-serve" },
  omlx: { templateId: "omlx", name: "oMLX" },
  magnitude: { templateId: "magnitude", name: "Magnitude" },
  mtplx: { templateId: "mtplx", name: "MTPLX" },
  "inco-splash": { templateId: "inco-splash", name: "Inco Splash" },
  osaurus: { templateId: "osaurus", name: "Osaurus" },
  tensorfold: { templateId: "tensorfold", name: "TensorFold" },
  "rapid-mlx": { templateId: "rapid-mlx", name: "Rapid-MLX" },
  vmlx: { templateId: "vmlx", name: "vMLX" },
  "atomic-chat": { templateId: "atomic-chat", name: "Atomic Chat" },
  unsloth: { templateId: "unsloth", name: "Unsloth" },
  kapitsa: { templateId: "kapitsa", name: "Kapitsa" },
  nonian: { templateId: "nonian-product", name: "Nonian 1.0" },
  "wisp-gateway": { templateId: "wisp-gateway", name: "Wisp Gateway" },
  "wisp-fim": { templateId: "wisp-fim", name: "Wisp FIM" },
};

/**
 * Runtimes that share a default port with another and do not name themselves in `owned_by` are
 * recognized by an endpoint only they serve (GET only, same loopback port): MTPLX by
 * `/v1/mtplx/app/capabilities` (an object with `features`), Inco Splash by `/status` (its
 * speculative-decoding status: early builds' flat `target_model`, Splash 1.3's `schema_version` with
 * `instance.model`), Atomic Chat by `/muse-code/models`, Magnitude by `/health` answering
 * `service: "magnitude-acn"`, Kapitsa by `/health` answering `{"status":"ok"}` together with its
 * keyless `/cluster` record. oMLX and Rapid-MLX also have distinctive public `/health` shapes,
 * which matter when their model listing requires a key. Splash 1.3 also names itself in `owned_by`.
 * Unsloth has its own port and names itself in `owned_by`, but its listing needs a key by default;
 * its unauthenticated `/api/health` answers `service: "Unsloth UI Backend"`.
 */
async function identifyBySignature(
  baseUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<DiscoveredRuntimeKind | undefined> {
  if (callerSignal?.aborted) return undefined;
  let origin: string;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    return undefined;
  }
  // Reject off-origin redirects (matching providerModelDiscoveryHttp.ts) and honor caller cancellation.
  const safeFetch = createSameOriginRedirectFetch(fetchImpl);
  const probeSignal = (): AbortSignal =>
    callerSignal
      ? AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
  const get = async (path: string): Promise<unknown> => {
    if (callerSignal?.aborted) return undefined;
    try {
      const response = await safeFetch(`${origin}${path}`, {
        headers: { accept: "application/json" },
        signal: probeSignal(),
      });
      return response.ok ? await response.json() : undefined;
    } catch {
      return undefined;
    }
  };
  const getHealth = async (): Promise<unknown> => {
    if (callerSignal?.aborted) return undefined;
    try {
      const response = await safeFetch(`${origin}/health`, {
        headers: { accept: "application/json" },
        signal: probeSignal(),
      });
      // oMLX answers 503 while its pinned models preload; the body still names its shape.
      return response.status === 200 || response.status === 503 ? await response.json() : undefined;
    } catch {
      return undefined;
    }
  };
  // Kapitsa names itself keylessly in two answers: /health is the fixed {"status":"ok"} and
  // /cluster returns its cluster record (numeric proto, the Mac's chip name, budget_gb, tok_s).
  // It sends no identifying Server header (0.2.26 source; specs/kapitsa-local-provider-row-2150.md).
  const isKapitsaCluster = (value: unknown): boolean =>
    isObject(value) &&
    typeof value.proto === "number" &&
    typeof value.chip === "string" &&
    typeof value.budget_gb === "number" &&
    typeof value.tok_s === "number";
  const [mtplx, splash, atomic, health, apiHealth, cluster] = await Promise.all([
    get("/v1/mtplx/app/capabilities"),
    get("/status"),
    get("/muse-code/models"),
    getHealth(),
    get("/api/health"),
    get("/cluster"),
  ]);
  if (callerSignal?.aborted) return undefined;
  const kapitsa = isKapitsaCluster(cluster) && isObject(health) && health.status === "ok";
  if (isObject(health) && health.service === "magnitude-acn") return "magnitude";
  if (isObject(apiHealth) && apiHealth.service === "Unsloth UI Backend") return "unsloth";
  if (readNonianServeHealth(health)) return "nonian";
  if (isWispGatewayHealth(health)) return "wisp-gateway";
  if (isWispFimHealth(health)) return "wisp-fim";
  if (kapitsa) return "kapitsa";
  if (isOmlxHealth(health)) return "omlx";
  if (isRapidMlxHealth(health)) return "rapid-mlx";
  if (isObject(mtplx) && isObject(mtplx.features)) return "mtplx";
  if (readIncoSplashStatus(splash)) return "inco-splash";
  if (isObject(atomic) && Array.isArray(atomic.data)) return "atomic-chat";
  return undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOmlxHealth(value: unknown): boolean {
  if (
    !isObject(value) ||
    (value.status !== "healthy" && value.status !== "loading") ||
    !("default_model" in value) ||
    !("mcp" in value) ||
    !("engine_pool" in value)
  ) {
    return false;
  }
  const pool = value.engine_pool;
  return pool === null || (isObject(pool) && "final_ceiling" in pool && "current_model_memory" in pool);
}

function isRapidMlxHealth(value: unknown): boolean {
  return (
    isObject(value) &&
    value.status === "healthy" &&
    typeof value.model_loaded === "boolean" &&
    "model_name" in value &&
    typeof value.model_type === "string" &&
    typeof value.engine_type === "string"
  );
}

function isWispGatewayHealth(value: unknown): boolean {
  return (
    isObject(value) &&
    value.status === "ok" &&
    isObject(value.tiers) &&
    ("fim" in value.tiers || "fast_35b" in value.tiers || "nonian_scale" in value.tiers || "main_scale" in value.tiers)
  );
}

function isWispFimHealth(value: unknown): boolean {
  return (
    isObject(value) &&
    value.status === "ok" &&
    typeof value.model === "string" &&
    typeof value.architecture === "string" &&
    /^(?:qwen2_eagle3|wisp)/iu.test(value.architecture)
  );
}

function resolveCandidatePresentation(
  candidate: LocalRuntimeCandidate,
  kind: DiscoveredRuntimeKind,
): { templateId: string; name: string } | null | undefined {
  const identified = RUNTIME_NAMES[kind];
  if (candidate.templateId === "kapitsa") return identified?.templateId === "kapitsa" ? identified : null;
  if (candidate.templateId === "kapitsa-openai") {
    return kind === "kapitsa" ? { templateId: "kapitsa-openai", name: candidate.name } : null;
  }
  if (candidate.templateId === "wisp-gateway") return kind === "wisp-gateway" ? identified : null;
  if (candidate.templateId === "wisp-fim") {
    return kind === "wisp-fim" ? { templateId: "wisp-fim", name: candidate.name } : null;
  }
  if (candidate.templateId === "llama-app" && (kind === "llama.cpp" || kind === "openai-compatible")) {
    return { templateId: "llama-app", name: "Llama" };
  }
  return identified;
}

export interface DetectedLocalRuntime extends LocalRuntimeCandidate {
  readonly runtime: DiscoveredRuntimeKind;
  readonly modelIds: readonly string[];
  /** Set when the port answered but refused to list models without a key. */
  readonly requiresApiKey?: boolean;
}

export interface ProbedLocalRuntime {
  readonly runtime: DetectedLocalRuntime;
  /** The full discovery answer; absent when the port answered but required an API key. */
  readonly result?: ProviderModelDiscoveryResult;
}

export interface LocalRuntimeProbeOptions {
  readonly candidates?: readonly LocalRuntimeCandidate[];
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Probes each candidate once and keeps the full model facts for callers that show them. */
export async function probeLocalRuntimes(options: LocalRuntimeProbeOptions = {}): Promise<ProbedLocalRuntime[]> {
  const candidates = options.candidates ?? defaultLocalRuntimeCandidates();
  const results = await Promise.all(
    candidates.map(async (candidate): Promise<ProbedLocalRuntime | undefined> => {
      if (options.signal?.aborted) return undefined;
      const { requiresIdentification, ...candidateFacts } = candidate;
      try {
        const result = await discoverProviderModels({
          apiType: candidate.apiType,
          baseUrl: candidate.baseUrl,
          timeoutMs: options.timeoutMs ?? 1_500,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (options.signal?.aborted) return undefined;
        // The port tells us where to look; the answer tells us what is actually there
        // (llama.cpp, MLX LM, Strata and TensorFold share 8080; vLLM, oMLX, MTPLX, Rapid-MLX,
        // vMLX and Inco Splash share 8000; Osaurus and Atomic Chat share 1337).
        const kind =
          result.runtime === "openai-compatible" && candidate.templateId !== "apple-foundation-models"
            ? ((await identifyBySignature(
                candidate.baseUrl,
                options.fetchImpl ?? globalThis.fetch,
                options.timeoutMs ?? 1_500,
                options.signal,
              )) ?? result.runtime)
            : result.runtime;
        if (options.signal?.aborted) return undefined;
        if (requiresIdentification && (kind === "openai-compatible" || kind === "anthropic-compatible")) return undefined;
        const presentation = resolveCandidatePresentation(candidate, kind);
        if (presentation === null) return undefined;
        return {
          runtime: {
            ...candidateFacts,
            ...(presentation && candidate.templateId !== "apple-foundation-models" ? presentation : {}),
            runtime: kind,
            modelIds: result.models.filter((model) => model.kind === "chat").map((model) => model.modelId),
          },
          result: kind === result.runtime ? result : { ...result, runtime: kind },
        };
      } catch (error) {
        if (options.signal?.aborted) return undefined;
        if (error instanceof Error && "code" in error && error.code === "unauthorized") {
          const kind =
            candidate.templateId === "apple-foundation-models"
              ? undefined
              : await identifyBySignature(
                  candidate.baseUrl,
                  options.fetchImpl ?? globalThis.fetch,
                  options.timeoutMs ?? 1_500,
                  options.signal,
                );
          if (options.signal?.aborted) return undefined;
          if (requiresIdentification && !kind) return undefined;
          const presentation = kind ? resolveCandidatePresentation(candidate, kind) : undefined;
          if (presentation === null) return undefined;
          return {
            runtime: {
              ...candidateFacts,
              ...presentation,
              runtime: kind ?? "openai-compatible",
              modelIds: [],
              requiresApiKey: true,
            },
          };
        }
        return undefined;
      }
    }),
  );
  return results.filter((result): result is ProbedLocalRuntime => result !== undefined);
}

export async function detectLocalRuntimes(options: LocalRuntimeProbeOptions = {}): Promise<DetectedLocalRuntime[]> {
  return (await probeLocalRuntimes(options)).map((probe) => probe.runtime);
}
