/**
 * Host operations behind Settings > Local models.
 *
 * Every function here runs because the user clicked something: Refresh, Pull, Load, Unload,
 * Delete, a larger-context copy or Read from server. Nothing runs at startup or on a timer, and
 * nothing retries on its own. Requests go only to base URLs on this Mac or the local network.
 * Each runtime is managed through a driver that declares what its API supports
 * (providerLocalRuntimeManagement.ts): Ollama's native API (pull, load/unload with `keep_alive`,
 * delete, `/api/create` copies), mlx-serve's Ollama-compatible pull, LM Studio's REST v1
 * (providerLocalRuntimeLmStudio.ts) and a llama.cpp router (providerLocalRuntimeLlamaCpp.ts).
 */
import { randomUUID } from "node:crypto";
import { arch, cpus, homedir, platform, totalmem } from "node:os";
import { Emitter, type Event } from "@orvlet/rpc";
import { orvletEnginePresetSchema, type OrvletEnginePreset } from "@orvlet/shared/orvlet-engine-runtime";
import type { ConcurrencyKneeReceipt, ConcurrencyKneeRunRequest } from "@orvlet/shared/concurrency-knee";
import type { LmStudioLoadOptions } from "@orvlet/shared/lmStudioSpeculativeLoad";
import { runConcurrencyKneeBenchmark } from "../bench/concurrencyKneeRunner.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { readFreeDiskBytes } from "./providerLocalDiskFacts.js";
import {
  defaultLocalRuntimeCandidates,
  probeLocalRuntimes,
  type LocalRuntimeCandidate,
} from "./providerLocalRuntimeDetection.js";
import { isLocalNetworkHost, isRecord, joinPath, parseBaseUrl, readString, runtimeOrigin } from "./providerModelDiscoveryHttp.js";
import type { DiscoveredRuntimeKind } from "./providerModelDiscoveryTypes.js";
import {
  MANAGEMENT_LOAD_TIMEOUT_MS,
  MANAGEMENT_TIMEOUT_MS,
  NO_MANAGEMENT,
  sendJson,
} from "./providerLocalRuntimeManagement.js";
import { loadLmStudioModel, runLmStudioDownload, unloadLmStudioModel } from "./providerLocalRuntimeLmStudio.js";
import {
  deleteLlamaCppModel,
  loadLlamaCppModel,
  runLlamaCppDownload,
  unloadLlamaCppModel,
} from "./providerLocalRuntimeLlamaCpp.js";
import {
  enrichRuntime,
  readParallelSlots,
  withManagement,
  type LocalRuntimeStatus,
  type ParallelSlotsReading,
} from "./providerLocalRuntimeDetails.js";
import {
  findLocalRuntimeApps,
  openLocalRuntimeApp,
  type LocalRuntimeApp,
  type LocalRuntimeAppDependencies,
} from "./providerLocalRuntimeApps.js";
import {
  describe,
  ensureOk,
  runPull,
  type LocalModelPullState,
} from "./providerLocalModelPull.js";

export type { LocalRuntimeManagement } from "./providerLocalRuntimeManagement.js";
export type { LocalRuntimeModel, LocalRuntimeStatus, ParallelSlotsReading } from "./providerLocalRuntimeDetails.js";
export {
  PullProgressTracker,
  readNdjson,
  type LocalModelPullState,
  type PullProgressSnapshot,
} from "./providerLocalModelPull.js";

export interface LocalModelTarget {
  readonly baseUrl: string;
  readonly model: string;
  /** The runtime at `baseUrl` (from its status); absent means Ollama. */
  readonly runtime?: DiscoveredRuntimeKind;
  /** Optional LM Studio load configuration, supplied only by the user through Configure load. */
  readonly lmStudioLoadOptions?: LmStudioLoadOptions;
}

export type OllamaModelfileDefinition = Pick<
  OrvletEnginePreset,
  | "model"
  | "temperature"
  | "topP"
  | "topK"
  | "minP"
  | "repetitionPenalty"
  | "seed"
  | "contextTokens"
  | "maxTokens"
  | "stopSequences"
  | "systemPrompt"
>;

export interface LocalRuntimeOperations {
  /**
   * Probes the default local runtime ports plus any extra local base URLs (for example those of
   * saved providers) and lists each answering runtime with its models.
   */
  listLocalRuntimes(extraBaseUrls?: readonly string[]): Promise<readonly LocalRuntimeStatus[]>;
  /** Starts a pull and returns at once; progress arrives on `onDidChangeLocalModelPull`. */
  pullLocalModel(target: LocalModelTarget): Promise<LocalModelPullState>;
  cancelLocalModelPull(pullId: string): Promise<void>;
  /** Pulls still running or recently finished, so a reopened page can show them. */
  listLocalModelPulls(): Promise<readonly LocalModelPullState[]>;
  deleteLocalModel(target: LocalModelTarget): Promise<void>;
  /** Loads a model into memory; `keepAlive` is an Ollama duration such as "30m" or "-1" (until unloaded). */
  loadLocalModel(target: LocalModelTarget & { readonly keepAlive?: string }): Promise<void>;
  unloadLocalModel(target: LocalModelTarget): Promise<void>;
  /**
   * Creates an Ollama copy of a model with its own `num_ctx` (`POST /api/create`); returns the
   * new model's name.
   */
  createLocalModelContextCopy(target: LocalModelTarget & { readonly contextTokens: number }): Promise<{ model: string }>;
  /** Creates an Ollama model from the supported editable Modelfile fields and an installed base model. */
  createLocalModelFromModelfile(
    target: LocalModelTarget & { readonly outputModel: string; readonly definition: OllamaModelfileDefinition },
  ): Promise<{ model: string }>;
  /**
   * This Mac's physical memory, logical cores, operating system platform and processor
   * architecture, read locally for the "Fits this Mac" badge, quantization advice and the Model
   * library's compatibility ranking (specs/model-library-multi-hub.md), plus the free bytes on the
   * volume that holds the home folder (ledger row 2301).
   */
  getLocalMachineMemory(): Promise<{ totalBytes: number; logicalCoreCount?: number; platform?: string; architecture?: string; chipName?: string; freeDiskBytes?: number }>;
  /** Asks a local server once how many requests it serves in parallel (GET only). */
  readProviderParallelSlots(baseUrl: string): Promise<ParallelSlotsReading>;
  /** Runtime apps installed on this Mac (for "Open <app>"); empty elsewhere. */
  listLocalRuntimeApps(): Promise<readonly LocalRuntimeApp[]>;
  /** Opens the installed app of a runtime template; rejects when it is not installed. */
  openLocalRuntimeApp(templateId: string): Promise<void>;
  /** On-demand multi-stream concurrency & latency-knee sweep against a user-selected local/LAN endpoint (row 3283). */
  runConcurrencyKneeBenchmark?(request: ConcurrencyKneeRunRequest): Promise<ConcurrencyKneeReceipt>;
  readonly onDidChangeLocalModelPull: Event<LocalModelPullState>;
}

export interface LocalRuntimeOperationDependencies {
  readonly fetchImpl?: typeof fetch;
  readonly candidates?: readonly LocalRuntimeCandidate[];
  /** Minimum interval between progress events for one pull. */
  readonly progressIntervalMs?: number;
  readonly apps?: LocalRuntimeAppDependencies;
}

const log = createServiceLogger("local-runtime-operations");
const REQUEST_TIMEOUT_MS = MANAGEMENT_TIMEOUT_MS;
const LOAD_TIMEOUT_MS = MANAGEMENT_LOAD_TIMEOUT_MS;
const CREATE_TIMEOUT_MS = 5 * 60_000;
const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,254}$/;
/** LM Studio keys and llama.cpp router ids may be URLs or paths; whitespace and control characters are refused. */
const OTHER_MODEL_NAME_PATTERN = /^[\p{L}\p{N}\p{P}\p{S}]{1,1024}$/u;
const KEEP_ALIVE_PATTERN = /^(?:-1|0|\d+(?:\.\d+)?(?:ms|s|m|h)?)$/;
const FINISHED_PULLS_KEPT = 8;

export function createLocalRuntimeOperations(
  dependencies: LocalRuntimeOperationDependencies = {},
): LocalRuntimeOperations {
  const fetchImpl = dependencies.fetchImpl ?? globalThis.fetch;
  const progressIntervalMs = dependencies.progressIntervalMs ?? 200;
  const emitter = new Emitter<LocalModelPullState>();
  const pulls = new Map<string, { state: LocalModelPullState; controller: AbortController }>();

  const publish = (state: LocalModelPullState, controller: AbortController) => {
    pulls.set(state.pullId, { state, controller });
    emitter.fire(state);
    if (state.state !== "running") pruneFinishedPulls(pulls);
  };

  return {
    onDidChangeLocalModelPull: emitter.event,

    async listLocalRuntimes(extraBaseUrls = []) {
      const known = new Set(
        (dependencies.candidates ?? defaultLocalRuntimeCandidates()).map((candidate) => normalizeBaseUrl(candidate.baseUrl)),
      );
      const extras: LocalRuntimeCandidate[] = [];
      for (const baseUrl of extraBaseUrls) {
        const normalized = safeLocalBaseUrl(baseUrl);
        if (!normalized || known.has(normalized)) continue;
        known.add(normalized);
        extras.push({
          templateId: "local-openai-compatible",
          name: "Local server",
          baseUrl: normalized,
          apiType: "openai-chat-completions",
        });
      }
      const probed = await probeLocalRuntimes({
        candidates: [...(dependencies.candidates ?? defaultLocalRuntimeCandidates()), ...extras],
        fetchImpl,
      });
      return Promise.all(
        probed.map(async ({ runtime, result }): Promise<LocalRuntimeStatus> => {
          const base: LocalRuntimeStatus = {
            ...runtime,
            models: result?.models ?? [],
            notes: result?.notes ?? [],
            manageable: false,
            management: NO_MANAGEMENT,
          };
          try {
            return withManagement(await enrichRuntime(fetchImpl, base));
          } catch (error) {
            log.warn(undefined, "Reading local runtime details failed", { runtime: runtime.runtime, error: describe(error) });
            return base;
          }
        }),
      );
    },

    async pullLocalModel(target) {
      const { origin, model, runtime } = validateTarget(target);
      const running = [...pulls.values()].find(
        (pull) => pull.state.state === "running" && pull.state.model === model && pull.state.baseUrl === target.baseUrl,
      );
      if (running) return running.state;
      const controller = new AbortController();
      const initial: LocalModelPullState = {
        pullId: randomUUID(),
        baseUrl: target.baseUrl,
        model,
        state: "running",
        status: "Starting download",
        // LM Studio's REST API cannot stop a download.
        ...(runtime === "lm-studio" ? { cancellable: false } : {}),
      };
      const report = (state: LocalModelPullState) => publish(state, controller);
      publish(initial, controller);
      if (runtime === "lm-studio") void runLmStudioDownload(fetchImpl, origin, initial, controller, report);
      else if (runtime === "llama.cpp") void runLlamaCppDownload(fetchImpl, origin, initial, controller, report);
      else void runPull(fetchImpl, origin, initial, controller, progressIntervalMs, report);
      return initial;
    },

    async cancelLocalModelPull(pullId) {
      const pull = pulls.get(pullId);
      if (pull?.state.state === "running" && pull.state.cancellable !== false) pull.controller.abort();
    },

    async listLocalModelPulls() {
      return [...pulls.values()].map((pull) => pull.state);
    },

    async deleteLocalModel(target) {
      const { origin, model, runtime } = validateTarget(target);
      if (runtime === "llama.cpp") return deleteLlamaCppModel(fetchImpl, origin, model);
      requireRuntime(runtime, ["ollama"], "delete models");
      const response = await send(fetchImpl, joinPath(origin, "api/delete"), "DELETE", { model }, REQUEST_TIMEOUT_MS);
      if (response.status === 404) throw new Error(`Ollama has no model named ${model}.`);
      await ensureOk(response, `delete ${model}`);
    },

    async loadLocalModel(target) {
      const { origin, model, runtime } = validateTarget(target);
      if (runtime === "lm-studio") {
        return loadLmStudioModel(fetchImpl, origin, model, target.lmStudioLoadOptions);
      }
      if (runtime === "llama.cpp") return loadLlamaCppModel(fetchImpl, origin, model);
      requireRuntime(runtime, ["ollama"], "load models");
      const keepAlive = target.keepAlive?.trim();
      if (keepAlive !== undefined && !KEEP_ALIVE_PATTERN.test(keepAlive)) {
        throw new Error("Keep-alive must be a duration such as 5m, 1h or -1.");
      }
      const response = await send(
        fetchImpl,
        joinPath(origin, "api/generate"),
        "POST",
        { model, stream: false, ...(keepAlive !== undefined ? { keep_alive: keepAliveValue(keepAlive) } : {}) },
        LOAD_TIMEOUT_MS,
      );
      await ensureOk(response, `load ${model}`);
    },

    async createLocalModelContextCopy(target) {
      const { origin, model, runtime } = validateTarget(target);
      requireRuntime(runtime, ["ollama"], "create a copy with a larger context");
      const contextTokens = target.contextTokens;
      if (!Number.isInteger(contextTokens) || contextTokens < 2_048 || contextTokens > 1_048_576) {
        throw new Error("Choose a context length between 2K and 1M tokens.");
      }
      const copy = contextCopyName(model, contextTokens);
      const response = await sendJson(
        fetchImpl,
        joinPath(origin, "api/create"),
        "POST",
        { model: copy, from: model, parameters: { num_ctx: contextTokens }, stream: false },
        CREATE_TIMEOUT_MS,
      );
      await ensureOk(response, `create ${copy}`);
      return { model: copy };
    },

    async createLocalModelFromModelfile(target) {
      const { origin, model, runtime } = validateTarget(target);
      requireRuntime(runtime, ["ollama"], "create a custom model from a Modelfile");
      const outputModel = target.outputModel.trim();
      if (!MODEL_NAME_PATTERN.test(outputModel)) {
        throw new Error("Enter a valid new Ollama model name, such as qwen3:8b-helper.");
      }
      if (!isRecord(target.definition)) throw new Error("The Modelfile fields are invalid.");
      const supportedFields = new Set([
        "model", "temperature", "topP", "topK", "minP", "repetitionPenalty", "seed",
        "contextTokens", "maxTokens", "stopSequences", "systemPrompt",
      ]);
      if (Object.keys(target.definition).some((field) => !supportedFields.has(field))) {
        throw new Error("The Modelfile contains a field Ollama does not support here.");
      }
      if (target.definition.model !== model) throw new Error("FROM must match the installed base model.");
      const parsed = orvletEnginePresetSchema.safeParse(target.definition);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new Error(`Invalid Modelfile field ${issue?.path.join(".") || "value"}: ${issue?.message || "invalid value"}.`);
      }
      const requestBytes = new TextEncoder().encode(JSON.stringify({ outputModel, definition: parsed.data })).byteLength;
      if (requestBytes > 64 * 1024) throw new Error("The Modelfile is larger than 64 KiB.");

      const tagsUrl = joinPath(origin, "api/tags");
      let tagsResponse: Response;
      try {
        tagsResponse = await fetchImpl(tagsUrl, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        throw new Error(`Could not read Ollama's model list: ${describe(error)}`);
      }
      if (!tagsResponse.ok) await ensureOk(tagsResponse, "read Ollama's model list");
      const tags: unknown = await tagsResponse.json().catch(() => undefined);
      if (!isRecord(tags) || !Array.isArray(tags.models)) {
        throw new Error("Ollama returned an invalid model list; the new model was not created.");
      }
      const names = tags.models
        .filter(isRecord)
        .map((entry) => readString(entry, "name") ?? readString(entry, "model"))
        .filter((name): name is string => Boolean(name));
      const canonicalName = (name: string) => {
        const colon = name.lastIndexOf(":");
        return colon > name.lastIndexOf("/") ? name : `${name}:latest`;
      };
      const knownNames = new Set(names.map(canonicalName));
      if (!knownNames.has(canonicalName(model))) {
        throw new Error(`Ollama no longer lists the base model ${model}; refresh and try again.`);
      }
      if (knownNames.has(canonicalName(outputModel))) {
        throw new Error(`Ollama already has a model named ${outputModel}; choose a new name to preserve it.`);
      }

      const definition = parsed.data;
      const parameters = {
        ...(definition.temperature !== undefined ? { temperature: definition.temperature } : {}),
        ...(definition.topP !== undefined ? { top_p: definition.topP } : {}),
        ...(definition.topK !== undefined ? { top_k: definition.topK } : {}),
        ...(definition.minP !== undefined ? { min_p: definition.minP } : {}),
        ...(definition.repetitionPenalty !== undefined ? { repeat_penalty: definition.repetitionPenalty } : {}),
        ...(definition.seed !== undefined ? { seed: definition.seed } : {}),
        ...(definition.contextTokens !== undefined ? { num_ctx: definition.contextTokens } : {}),
        ...(definition.maxTokens !== undefined ? { num_predict: definition.maxTokens } : {}),
        ...(definition.stopSequences?.length ? { stop: [...definition.stopSequences] } : {}),
      };
      const response = await sendJson(
        fetchImpl,
        joinPath(origin, "api/create"),
        "POST",
        {
          model: outputModel,
          from: model,
          ...(definition.systemPrompt ? { system: definition.systemPrompt } : {}),
          ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
          stream: false,
        },
        CREATE_TIMEOUT_MS,
      );
      if (!response.ok) await ensureOk(response, `create ${outputModel}`);
      const result: unknown = await response.json().catch(() => undefined);
      const createError = isRecord(result) ? readString(result, "error") : undefined;
      if (createError) throw new Error(`Ollama could not create ${outputModel}: ${createError}`);
      if (!isRecord(result) || readString(result, "status") !== "success") {
        throw new Error(`Ollama did not report successful creation of ${outputModel}.`);
      }
      return { model: outputModel };
    },

    async getLocalMachineMemory() {
      const freeDiskBytes = await readFreeDiskBytes(homedir());
      return { totalBytes: totalmem(), logicalCoreCount: cpus().length || undefined, platform: platform(), architecture: arch(), ...(cpus()[0]?.model ? { chipName: cpus()[0]!.model } : {}), ...(freeDiskBytes !== undefined ? { freeDiskBytes } : {}) };
    },

    readProviderParallelSlots: (baseUrl) => readParallelSlots(fetchImpl, baseUrl),
    listLocalRuntimeApps: () => findLocalRuntimeApps(dependencies.apps),
    openLocalRuntimeApp: (templateId) => openLocalRuntimeApp(templateId, dependencies.apps),
    runConcurrencyKneeBenchmark: (request) => runConcurrencyKneeBenchmark({ ...request, fetchImpl }),

    async unloadLocalModel(target) {
      const { origin, model, runtime } = validateTarget(target);
      if (runtime === "lm-studio") return unloadLmStudioModel(fetchImpl, origin, model);
      if (runtime === "llama.cpp") return unloadLlamaCppModel(fetchImpl, origin, model);
      requireRuntime(runtime, ["ollama"], "unload models");
      const response = await send(fetchImpl, joinPath(origin, "api/generate"), "POST", { model, stream: false, keep_alive: 0 }, REQUEST_TIMEOUT_MS);
      await ensureOk(response, `unload ${model}`);
    },
  };
}

/** `qwen3:8b` → `qwen3:8b-ctx64k`; a name without a tag uses Ollama's `latest`. */
export function contextCopyName(model: string, contextTokens: number): string {
  const slash = model.lastIndexOf("/");
  const colon = model.lastIndexOf(":");
  const hasTag = colon > slash;
  return `${hasTag ? model.slice(0, colon) : model}:${hasTag ? model.slice(colon + 1) : "latest"}-ctx${Math.round(contextTokens / 1024)}k`;
}

/* ---------------------------------------------------------------- helpers */

function validateTarget(target: LocalModelTarget): { origin: URL; model: string; runtime: DiscoveredRuntimeKind } {
  const model = target.model.trim();
  const runtime = target.runtime ?? "ollama";
  const ollamaNames = runtime === "ollama" || runtime === "mlx-serve";
  if (!(ollamaNames ? MODEL_NAME_PATTERN : OTHER_MODEL_NAME_PATTERN).test(model)) {
    throw new Error(
      ollamaNames
        ? "Enter a model name such as llama3.2:1b or hf.co/owner/repo:Q4_K_M."
        : "Enter a model name without spaces, such as owner/repo or a Hugging Face URL.",
    );
  }
  const base = parseBaseUrl(target.baseUrl);
  if (!isLocalNetworkHost(base.hostname)) {
    throw new Error("Models can only be managed on a runtime on this Mac or the local network.");
  }
  return { origin: runtimeOrigin(base), model, runtime };
}

function requireRuntime(runtime: DiscoveredRuntimeKind, supported: readonly DiscoveredRuntimeKind[], action: string): void {
  if (!supported.includes(runtime)) throw new Error(`Orvlet cannot ${action} on this runtime through its API.`);
}

const send = sendJson;


function keepAliveValue(keepAlive: string): string | number {
  return /^-?\d+$/.test(keepAlive) ? Number(keepAlive) : keepAlive;
}

function safeLocalBaseUrl(baseUrl: string): string | undefined {
  try {
    const url = parseBaseUrl(baseUrl);
    return isLocalNetworkHost(url.hostname) ? normalizeBaseUrl(url.toString()) : undefined;
  } catch {
    return undefined;
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").replace("//localhost:", "//127.0.0.1:");
}

function pruneFinishedPulls(pulls: Map<string, { state: LocalModelPullState }>): void {
  const finished = [...pulls.entries()].filter(([, pull]) => pull.state.state !== "running");
  for (const [pullId] of finished.slice(0, Math.max(0, finished.length - FINISHED_PULLS_KEPT))) pulls.delete(pullId);
}
