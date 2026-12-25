/**
 * LM Studio management through its REST v1 API (lmstudio.ai/docs/developer/rest):
 *
 * - `GET /api/v1/models`: `models[]` with `key`, `size_bytes`, `params_string`, `quantization`,
 *   `max_context_length` and `loaded_instances[]` (`id`, `config.context_length`, `config.parallel`)
 * - `POST /api/v1/models/load {model}` and `POST /api/v1/models/unload {instance_id}`
 * - `POST /api/v1/models/download {model}` returns `job_id` and `status`; progress is read from
 *   `GET /api/v1/models/download/status/{job_id}`. The API has no cancel and no delete.
 *
 * An LM Studio without the v1 API (older than 0.4) is listed read-only.
 */
import type { LocalModelPullState } from "./providerLocalModelPull.js";
import type { LmStudioLoadOptions } from "@orvlet/shared/lmStudioSpeculativeLoad";
import {
  LM_STUDIO_MANAGEMENT,
  MANAGEMENT_LOAD_TIMEOUT_MS,
  NO_MANAGEMENT,
  errorMessageOf,
  followPolledDownload,
  getJson,
  sendAndRead,
  type LocalRuntimeManagement,
} from "./providerLocalRuntimeManagement.js";
import { isRecord, joinPath, readNumber, readString } from "./providerModelDiscoveryHttp.js";
import type { DiscoveredModel } from "./providerModelDiscoveryTypes.js";

interface LmStudioEntry {
  readonly key: string;
  readonly sizeBytes?: number;
  readonly paramsString?: string;
  readonly quantization?: string;
  readonly instanceIds: readonly string[];
  readonly parallel?: number;
}

export interface LmStudioFacts {
  readonly management: LocalRuntimeManagement;
  readonly parallelSlots?: number;
  readonly models: ReadonlyMap<string, { sizeBytes?: number; parameterSize?: string; quantization?: string }>;
}

async function readV1Models(fetchImpl: typeof fetch, origin: URL): Promise<LmStudioEntry[] | undefined> {
  const body = await getJson(fetchImpl, joinPath(origin, "api/v1/models"));
  if (!isRecord(body) || !Array.isArray(body.models)) return undefined;
  return body.models.filter(isRecord).flatMap((entry): LmStudioEntry[] => {
    const key = readString(entry, "key");
    if (!key) return [];
    const instances = Array.isArray(entry.loaded_instances) ? entry.loaded_instances.filter(isRecord) : [];
    const parallels = instances
      .map((instance) => (isRecord(instance.config) ? readNumber(instance.config, "parallel") : undefined))
      .filter((value): value is number => value !== undefined && Number.isInteger(value) && value > 0);
    const quantization = isRecord(entry.quantization) ? readString(entry.quantization, "name") : undefined;
    const size = readNumber(entry, "size_bytes");
    return [
      {
        key,
        ...(size !== undefined && size > 0 ? { sizeBytes: size } : {}),
        ...(readString(entry, "params_string") ? { paramsString: readString(entry, "params_string")! } : {}),
        ...(quantization ? { quantization } : {}),
        instanceIds: instances.map((instance) => readString(instance, "id")).filter((id): id is string => Boolean(id)),
        ...(parallels.length > 0 ? { parallel: Math.max(...parallels) } : {}),
      },
    ];
  });
}

/** The v1 entry for a model id of the OpenAI or v0 listing (the key, or a key ending in `/id`). */
function matchEntry(entries: readonly LmStudioEntry[], modelId: string): LmStudioEntry | undefined {
  return (
    entries.find((entry) => entry.key === modelId) ??
    entries.find((entry) => entry.key.endsWith(`/${modelId}`)) ??
    entries.find((entry) => entry.instanceIds.includes(modelId))
  );
}

/** Facts and supported actions of an LM Studio server; read-only when it has no v1 API. */
export async function readLmStudio(
  fetchImpl: typeof fetch,
  origin: URL,
  models: readonly DiscoveredModel[],
): Promise<LmStudioFacts> {
  const entries = await readV1Models(fetchImpl, origin);
  if (!entries) return { management: NO_MANAGEMENT, models: new Map() };
  const facts = new Map<string, { sizeBytes?: number; parameterSize?: string; quantization?: string }>();
  for (const model of models) {
    const entry = matchEntry(entries, model.modelId);
    if (!entry) continue;
    facts.set(model.modelId, {
      ...(entry.sizeBytes !== undefined ? { sizeBytes: entry.sizeBytes } : {}),
      ...(entry.paramsString ? { parameterSize: entry.paramsString } : {}),
      ...(entry.quantization ? { quantization: entry.quantization } : {}),
    });
  }
  const parallels = entries.map((entry) => entry.parallel).filter((value): value is number => value !== undefined);
  return {
    management: LM_STUDIO_MANAGEMENT,
    models: facts,
    ...(parallels.length > 0 ? { parallelSlots: Math.max(...parallels) } : {}),
  };
}

/** The largest `parallel` of LM Studio's loaded instances, when any is loaded. */
export async function readLmStudioParallel(fetchImpl: typeof fetch, origin: URL): Promise<number | undefined> {
  const entries = await readV1Models(fetchImpl, origin);
  const parallels = (entries ?? []).map((entry) => entry.parallel).filter((value): value is number => value !== undefined);
  return parallels.length > 0 ? Math.max(...parallels) : undefined;
}

function validatedLoadOptions(options: LmStudioLoadOptions | undefined): LmStudioLoadOptions | undefined {
  if (options === undefined) return undefined;
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new Error("LM Studio load options must be an object.");
  }
  const value = options as Record<string, unknown>;
  const allowed = new Set(["contextLength", "gpu", "parallel", "ttlSeconds"]);
  if (Object.keys(value).some((key) => !allowed.has(key))) throw new Error("LM Studio load options contain an unknown setting.");
  const contextLength = value.contextLength;
  const gpu = value.gpu;
  const parallel = value.parallel;
  const ttlSeconds = value.ttlSeconds;
  if (contextLength !== undefined && (!Number.isSafeInteger(contextLength) || (contextLength as number) < 1)) {
    throw new Error("Context length must be a positive whole number of tokens.");
  }
  if (
    gpu !== undefined &&
    !(gpu === "off" || gpu === "max" || (typeof gpu === "number" && Number.isFinite(gpu) && gpu >= 0 && gpu <= 1))
  ) {
    throw new Error("GPU offload must be off, max or a ratio from 0 to 1.");
  }
  if (parallel !== undefined && (!Number.isSafeInteger(parallel) || (parallel as number) < 1)) {
    throw new Error("Parallel predictions must be a positive whole number.");
  }
  if (ttlSeconds !== undefined && (!Number.isSafeInteger(ttlSeconds) || (ttlSeconds as number) < 1)) {
    throw new Error("Idle TTL must be a positive whole number of seconds.");
  }
  return {
    ...(contextLength !== undefined ? { contextLength: contextLength as number } : {}),
    ...(gpu !== undefined ? { gpu: gpu as LmStudioLoadOptions["gpu"] } : {}),
    ...(parallel !== undefined ? { parallel: parallel as number } : {}),
    ...(ttlSeconds !== undefined ? { ttlSeconds: ttlSeconds as number } : {}),
  };
}

export async function loadLmStudioModel(
  fetchImpl: typeof fetch,
  origin: URL,
  model: string,
  untrustedOptions?: LmStudioLoadOptions,
): Promise<void> {
  const options = validatedLoadOptions(untrustedOptions);
  const needsCli = options?.gpu !== undefined || options?.parallel !== undefined || options?.ttlSeconds !== undefined;
  if (needsCli) {
    throw new Error(
      "GPU offload, parallel predictions and idle TTL require the desktop's Main-owned LM Studio CLI load action. These settings were not applied.",
    );
  }
  const entry = matchEntry((await readV1Models(fetchImpl, origin)) ?? [], model);
  const modelKey = entry?.key ?? model;
  await sendAndRead(
    fetchImpl,
    joinPath(origin, "api/v1/models/load"),
    "POST",
    {
      model: modelKey,
      ...(options?.contextLength !== undefined ? { context_length: options.contextLength, echo_load_config: true } : {}),
    },
    `load ${model}`,
    MANAGEMENT_LOAD_TIMEOUT_MS,
  );
}

export async function unloadLmStudioModel(fetchImpl: typeof fetch, origin: URL, model: string): Promise<void> {
  const entry = matchEntry((await readV1Models(fetchImpl, origin)) ?? [], model);
  const instanceIds = entry?.instanceIds.length ? entry.instanceIds : [model];
  for (const instanceId of instanceIds) {
    await sendAndRead(
      fetchImpl,
      joinPath(origin, "api/v1/models/unload"),
      "POST",
      { instance_id: instanceId },
      `unload ${model}`,
    );
  }
}

/** Starts an LM Studio download and follows its status; LM Studio offers no cancel. */
export async function runLmStudioDownload(
  fetchImpl: typeof fetch,
  origin: URL,
  initial: LocalModelPullState,
  controller: AbortController,
  publish: (state: LocalModelPullState) => void,
): Promise<void> {
  let started: unknown;
  try {
    started = await sendAndRead(
      fetchImpl,
      joinPath(origin, "api/v1/models/download"),
      "POST",
      { model: initial.model },
      `download ${initial.model}`,
    );
  } catch (error) {
    publish({ ...initial, state: "failed", status: "Failed", error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const status = isRecord(started) ? readString(started, "status") : undefined;
  const jobId = isRecord(started) ? readString(started, "job_id") : undefined;
  if (status === "already_downloaded" || status === "completed") {
    publish({ ...initial, state: "succeeded", status: status === "completed" ? "Downloaded" : "Already downloaded" });
    return;
  }
  if (status === "failed" || !jobId) {
    publish({
      ...initial,
      state: "failed",
      status: "Failed",
      error: errorMessageOf(started) ?? "LM Studio did not start the download.",
    });
    return;
  }
  const total = isRecord(started) ? readNumber(started, "total_size_bytes") : undefined;
  if (total !== undefined) publish({ ...initial, totalBytes: total, status: "Downloading" });
  await followPolledDownload({
    initial: { ...initial, ...(total !== undefined ? { totalBytes: total } : {}), status: "Downloading" },
    controller,
    publish,
    poll: async (signal) => {
      const body = await getJson(fetchImpl, joinPath(origin, `api/v1/models/download/status/${encodeURIComponent(jobId)}`), signal);
      if (!isRecord(body)) return undefined;
      const value = readString(body, "status");
      const totalBytes = readNumber(body, "total_size_bytes");
      const completedBytes = readNumber(body, "downloaded_bytes");
      return {
        done: value === "completed",
        ...(value === "failed" ? { failed: errorMessageOf(body) ?? "LM Studio reported that the download failed." } : {}),
        status: value === "paused" ? "Paused in LM Studio" : "Downloading",
        ...(totalBytes !== undefined ? { totalBytes } : {}),
        ...(completedBytes !== undefined ? { completedBytes } : {}),
      };
    },
  });
}
