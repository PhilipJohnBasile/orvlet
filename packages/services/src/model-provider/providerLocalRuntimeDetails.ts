/**
 * What Settings > Local models shows about each answering runtime: its models with their facts,
 * the management actions its driver supports and its parallel slots, plus the Read from server
 * answer for a provider's Parallel requests field. GET requests only; nothing here changes a
 * runtime. See providerLocalRuntimeOperations.ts.
 */
import type { DetectedLocalRuntime } from "./providerLocalRuntimeDetection.js";
import {
  MLX_SERVE_MANAGEMENT,
  NO_MANAGEMENT,
  OLLAMA_MANAGEMENT,
  getJson,
  hasManagement,
  type LocalRuntimeManagement,
} from "./providerLocalRuntimeManagement.js";
import { readLmStudio, readLmStudioParallel } from "./providerLocalRuntimeLmStudio.js";
import { readLlamaCpp } from "./providerLocalRuntimeLlamaCpp.js";
import {
  isLocalNetworkHost,
  isRecord,
  joinPath,
  parseBaseUrl,
  readNumber,
  readString,
  runtimeOrigin,
} from "./providerModelDiscoveryHttp.js";
import type { DiscoveredModel } from "./providerModelDiscoveryTypes.js";

export interface LocalRuntimeModel extends DiscoveredModel {
  /** Size on disk, when the runtime reports it. */
  readonly sizeBytes?: number;
  /** Memory the loaded model occupies (GPU memory when reported, otherwise total). */
  readonly memoryBytes?: number;
  /** When the runtime will unload an idle loaded model (ISO 8601). */
  readonly expiresAt?: string;
  readonly parameterSize?: string;
  readonly quantization?: string;
}

export interface LocalRuntimeStatus extends DetectedLocalRuntime {
  readonly models: readonly LocalRuntimeModel[];
  readonly notes: readonly string[];
  /** Runtime version, when the runtime reports one. */
  readonly version?: string;
  /** Whether Orvlet can manage any models on this runtime (any action in `management`). */
  readonly manageable: boolean;
  /** The actions this runtime's API supports; absent from Hosts of earlier builds (Ollama only). */
  readonly management?: LocalRuntimeManagement;
  /** Requests the runtime serves in parallel, when it reports it. */
  readonly parallelSlots?: number;
}

export interface ParallelSlotsReading {
  /** Requests the server serves in parallel, when it reports it. */
  readonly slots?: number;
  /** Plain-English source or reason, for the settings field. */
  readonly message: string;
  /**
   * Set when the server answered as Ollama, whose API does not report its limits; the desktop
   * field may then offer Start with limits (specs/ollama-server-limits-row-626.md).
   */
  readonly runtime?: "ollama";
}

/* ---------------------------------------------------------------- Ollama details */

export async function enrichOllama(fetchImpl: typeof fetch, status: LocalRuntimeStatus): Promise<LocalRuntimeStatus> {
  const origin = runtimeOrigin(parseBaseUrl(status.baseUrl));
  const [version, tags, running] = await Promise.all([
    getJson(fetchImpl, joinPath(origin, "api/version")),
    getJson(fetchImpl, joinPath(origin, "api/tags")),
    getJson(fetchImpl, joinPath(origin, "api/ps")),
  ]);
  const tagEntries = new Map<string, Record<string, unknown>>();
  if (isRecord(tags) && Array.isArray(tags.models)) {
    for (const entry of tags.models.filter(isRecord)) {
      const name = readString(entry, "name") ?? readString(entry, "model");
      if (name) tagEntries.set(name, entry);
    }
  }
  const psEntries = new Map<string, Record<string, unknown>>();
  if (isRecord(running) && Array.isArray(running.models)) {
    for (const entry of running.models.filter(isRecord)) {
      const name = readString(entry, "name") ?? readString(entry, "model");
      if (name) psEntries.set(name, entry);
    }
  }
  const models = status.models.map((model): LocalRuntimeModel => {
    const tag = tagEntries.get(model.modelId);
    const details = tag && isRecord(tag.details) ? tag.details : undefined;
    const ps = psEntries.get(model.modelId);
    const vram = ps ? readNumber(ps, "size_vram") : undefined;
    const memory = vram !== undefined && vram > 0 ? vram : ps ? readNumber(ps, "size") : undefined;
    return withDefined(
      { ...model, loaded: ps !== undefined || model.loaded === true },
      {
        sizeBytes: tag ? readNumber(tag, "size") : undefined,
        memoryBytes: memory,
        expiresAt: ps ? readString(ps, "expires_at") : undefined,
        parameterSize: details ? readString(details, "parameter_size") : undefined,
        quantization: details ? readString(details, "quantization_level") : undefined,
      },
    );
  });
  const versionText = isRecord(version) ? readString(version, "version") : undefined;
  return { ...status, models, ...(versionText ? { version: versionText } : {}) };
}

/** Reads the runtime's own details and the actions its driver supports. */
export async function enrichRuntime(fetchImpl: typeof fetch, status: LocalRuntimeStatus): Promise<LocalRuntimeStatus> {
  const origin = runtimeOrigin(parseBaseUrl(status.baseUrl));
  switch (status.runtime) {
    case "ollama":
      return { ...(await enrichOllama(fetchImpl, status)), management: OLLAMA_MANAGEMENT };
    case "mlx-serve":
      return { ...(await enrichOllama(fetchImpl, status)), management: MLX_SERVE_MANAGEMENT };
    case "lm-studio": {
      const facts = await readLmStudio(fetchImpl, origin, status.models);
      const models = status.models.map((model) => withDefined({ ...model }, facts.models.get(model.modelId) ?? {}));
      const notes =
        facts.management === NO_MANAGEMENT
          ? [...status.notes, "This LM Studio has no REST v1 API (LM Studio 0.4 or later), so its models are shown read-only."]
          : [...status.notes, "LM Studio's API cannot cancel a download or delete a model; use LM Studio for those."];
      return withDefined({ ...status, models, notes, management: facts.management }, { parallelSlots: facts.parallelSlots });
    }
    case "llama.cpp": {
      const facts = await readLlamaCpp(fetchImpl, origin);
      return withDefined({ ...status, management: facts.management }, { parallelSlots: facts.parallelSlots });
    }
    case "vllm":
    case "openai-compatible":
      return withServerCliNote(status);
    default:
      return status;
  }
}

/**
 * vLLM-lineage and unidentified OpenAI-compatible servers (vLLM, oMLX, Rapid-MLX) list models over HTTP
 * but document no route to pull, remove, alias or list running models; the card names where those
 * live (specs/provider-neutral-models.md, "Local models page").
 */
export const SERVER_CLI_MANAGEMENT_NOTE =
  "This server's API lists its models but cannot pull, remove or rename them. Use the runtime's own command line for that: Rapid-MLX has rapid-mlx ps, ls, pull, rm and alias; vLLM serves the one model it was started with.";

function withServerCliNote(status: LocalRuntimeStatus): LocalRuntimeStatus {
  return status.templateId === "local-openai-compatible" ? { ...status, notes: [...status.notes, SERVER_CLI_MANAGEMENT_NOTE] } : status;
}

export function withManagement(status: LocalRuntimeStatus): LocalRuntimeStatus {
  const management = status.management ?? NO_MANAGEMENT;
  return { ...status, management, manageable: hasManagement(management) };
}

export async function readParallelSlots(fetchImpl: typeof fetch, baseUrl: string): Promise<ParallelSlotsReading> {
  const base = parseBaseUrl(baseUrl);
  if (!isLocalNetworkHost(base.hostname)) {
    return { message: "Only a server on this Mac or the local network can be asked; enter the provider's limit yourself." };
  }
  const origin = runtimeOrigin(base);
  const props = await getJson(fetchImpl, joinPath(origin, "props"));
  if (isRecord(props) && readString(props, "role") === "router") {
    return { message: "A llama.cpp router starts one server per model, each with its own --parallel; enter the value you use." };
  }
  const slots = isRecord(props) ? readNumber(props, "total_slots") : undefined;
  if (slots !== undefined && Number.isInteger(slots) && slots > 0) {
    return { slots, message: `llama.cpp reports ${slots} parallel ${slots === 1 ? "slot" : "slots"}.` };
  }
  const lmStudio = await readLmStudioParallel(fetchImpl, origin);
  if (lmStudio !== undefined) {
    return { slots: lmStudio, message: `LM Studio's loaded model serves ${lmStudio} parallel ${lmStudio === 1 ? "request" : "requests"}.` };
  }
  const version = await getJson(fetchImpl, joinPath(origin, "api/version"));
  if (isRecord(version) && typeof version.version === "string") {
    return {
      runtime: "ollama",
      message:
        "Ollama's API does not report its effective OLLAMA_NUM_PARALLEL, OLLAMA_MAX_LOADED_MODELS, or OLLAMA_MAX_QUEUE values. If you know the parallel limit, enter it manually.",
    };
  }
  return { message: "This server does not report how many requests it serves in parallel." };
}


export function withDefined<T extends object>(base: T, extra: Record<string, unknown>): T {
  const next = { ...base } as Record<string, unknown>;
  for (const [key, value] of Object.entries(extra)) if (value !== undefined) next[key] = value;
  return next as T;
}

