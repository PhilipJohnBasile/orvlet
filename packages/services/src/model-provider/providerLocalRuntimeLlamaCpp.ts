/**
 * llama.cpp management (tools/server README). Only a router (`llama serve` with several models,
 * `/props` `role: "router"`) manages models:
 *
 * - `POST /models/load {model}` and `POST /models/unload {model}`
 * - `POST /models {model}` starts a download in the background; its progress is the model's
 *   `status.progress` (`{url: {done, total}}`) in `GET /models`. `POST /models/unload` cancels it.
 * - `DELETE /models?model=…` removes a model from its cache.
 *
 * Detection reads only `GET /props` and `GET /models`, which never load a model. A single-model
 * llama-server reports its parallel slots as `/props` `total_slots`.
 */
import type { LocalModelPullState } from "./providerLocalModelPull.js";
import {
  LLAMA_CPP_ROUTER_MANAGEMENT,
  MANAGEMENT_LOAD_TIMEOUT_MS,
  NO_MANAGEMENT,
  errorMessageOf,
  followPolledDownload,
  getJson,
  sendAndRead,
  type LocalRuntimeManagement,
} from "./providerLocalRuntimeManagement.js";
import { isRecord, joinPath, readNumber, readString } from "./providerModelDiscoveryHttp.js";

export interface LlamaCppFacts {
  readonly router: boolean;
  readonly management: LocalRuntimeManagement;
  readonly parallelSlots?: number;
}

export async function readLlamaCpp(fetchImpl: typeof fetch, origin: URL): Promise<LlamaCppFacts> {
  const props = await getJson(fetchImpl, joinPath(origin, "props"));
  if (!isRecord(props)) return { router: false, management: NO_MANAGEMENT };
  if (readString(props, "role") === "router") return { router: true, management: LLAMA_CPP_ROUTER_MANAGEMENT };
  const slots = readNumber(props, "total_slots");
  return {
    router: false,
    management: NO_MANAGEMENT,
    ...(slots !== undefined && Number.isInteger(slots) && slots > 0 ? { parallelSlots: slots } : {}),
  };
}

/** Checks the result body: llama.cpp answers `{success: true}` or an OpenAI-style error. */
async function routerCall(
  fetchImpl: typeof fetch,
  url: URL,
  method: "POST" | "DELETE",
  body: unknown,
  action: string,
  timeoutMs?: number,
): Promise<void> {
  const answer = await sendAndRead(fetchImpl, url, method, body, action, timeoutMs);
  const message = errorMessageOf(answer);
  if (message || (isRecord(answer) && answer.success === false)) {
    throw new Error(`Could not ${action}: ${message ?? "llama.cpp reported a failure"}.`);
  }
}

export function loadLlamaCppModel(fetchImpl: typeof fetch, origin: URL, model: string): Promise<void> {
  return routerCall(fetchImpl, joinPath(origin, "models/load"), "POST", { model }, `load ${model}`, MANAGEMENT_LOAD_TIMEOUT_MS);
}

export function unloadLlamaCppModel(fetchImpl: typeof fetch, origin: URL, model: string): Promise<void> {
  return routerCall(fetchImpl, joinPath(origin, "models/unload"), "POST", { model }, `unload ${model}`);
}

export function deleteLlamaCppModel(fetchImpl: typeof fetch, origin: URL, model: string): Promise<void> {
  const url = joinPath(origin, "models");
  url.searchParams.set("model", model);
  return routerCall(fetchImpl, url, "DELETE", undefined, `delete ${model}`);
}

/** Starts a router download and follows it in `GET /models`; Cancel unloads the downloading model. */
export async function runLlamaCppDownload(
  fetchImpl: typeof fetch,
  origin: URL,
  initial: LocalModelPullState,
  controller: AbortController,
  publish: (state: LocalModelPullState) => void,
): Promise<void> {
  try {
    await routerCall(fetchImpl, joinPath(origin, "models"), "POST", { model: initial.model }, `download ${initial.model}`);
  } catch (error) {
    publish({ ...initial, state: "failed", status: "Failed", error: error instanceof Error ? error.message : String(error) });
    return;
  }
  publish({ ...initial, status: "Downloading" });
  await followPolledDownload({
    initial: { ...initial, status: "Downloading" },
    controller,
    publish,
    onCancel: () => unloadLlamaCppModel(fetchImpl, origin, initial.model),
    poll: async (signal) => {
      const body = await getJson(fetchImpl, joinPath(origin, "models"), signal);
      const entries = isRecord(body) && Array.isArray(body.data) ? body.data.filter(isRecord) : undefined;
      const entry = entries?.find((candidate) => readString(candidate, "id") === initial.model);
      const status = entry && isRecord(entry.status) ? entry.status : undefined;
      if (!status) return undefined;
      const value = readString(status, "value");
      if (status.failed === true) return { done: false, failed: "llama.cpp reported that the download failed.", status: "Failed" };
      if (value === "loading") return { done: false, status: "Downloading" };
      if (value === "unloaded" || value === "loaded" || value === "sleeping") {
        return { done: true, status: "Downloaded" };
      }
      if (value !== "downloading") return undefined;
      let totalBytes = 0;
      let completedBytes = 0;
      if (isRecord(status.progress)) {
        for (const file of Object.values(status.progress)) {
          if (!isRecord(file)) continue;
          totalBytes += readNumber(file, "total") ?? 0;
          completedBytes += readNumber(file, "done") ?? 0;
        }
      }
      return {
        done: false,
        status: "Downloading",
        ...(totalBytes > 0 ? { totalBytes, completedBytes } : {}),
      };
    },
  });
}
