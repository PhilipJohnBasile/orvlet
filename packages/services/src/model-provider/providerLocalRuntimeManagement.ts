/**
 * Shared pieces of Local models management (specs/provider-neutral-models.md, "Local models page").
 *
 * Each runtime is managed through one driver that declares which actions its API supports; the
 * page shows exactly those. Every request here follows a user's click, goes only to a base URL on
 * this Mac or the local network, and is never retried automatically. A model engine that Orvlet
 * runs itself can later plug in as another driver.
 */
import { describeConnection, ensureOk, type LocalModelPullState } from "./providerLocalModelPull.js";
import { isRecord } from "./providerModelDiscoveryHttp.js";

/** The actions a runtime's API supports on the Local models page. */
export interface LocalRuntimeManagement {
  /** Download a model by name (Ollama pull, LM Studio download, llama.cpp router download). */
  readonly pull: boolean;
  /** Stop a running download. */
  readonly cancelPull: boolean;
  readonly load: boolean;
  /** Load with a chosen keep-alive (Ollama). */
  readonly loadKeepAlive: boolean;
  readonly unload: boolean;
  readonly delete: boolean;
  /** Create a copy of a model with a larger context (Ollama `/api/create`). */
  readonly contextCopy: boolean;
}

export const NO_MANAGEMENT: LocalRuntimeManagement = {
  pull: false,
  cancelPull: false,
  load: false,
  loadKeepAlive: false,
  unload: false,
  delete: false,
  contextCopy: false,
};

export const OLLAMA_MANAGEMENT: LocalRuntimeManagement = {
  pull: true,
  cancelPull: true,
  load: true,
  loadKeepAlive: true,
  unload: true,
  delete: true,
  contextCopy: true,
};

/** mlx-serve answers Ollama's pull, but not delete, create or a real unload. */
export const MLX_SERVE_MANAGEMENT: LocalRuntimeManagement = { ...NO_MANAGEMENT, pull: true, cancelPull: true };

/** LM Studio's REST v1: load, unload and download; no cancel or delete. */
export const LM_STUDIO_MANAGEMENT: LocalRuntimeManagement = { ...NO_MANAGEMENT, pull: true, load: true, unload: true };

/** llama.cpp in router mode. */
export const LLAMA_CPP_ROUTER_MANAGEMENT: LocalRuntimeManagement = {
  ...NO_MANAGEMENT,
  pull: true,
  cancelPull: true,
  load: true,
  unload: true,
  delete: true,
};

export function hasManagement(management: LocalRuntimeManagement): boolean {
  return Object.values(management).some(Boolean);
}

export const MANAGEMENT_TIMEOUT_MS = 30_000;
export const MANAGEMENT_LOAD_TIMEOUT_MS = 10 * 60_000;
export const DOWNLOAD_POLL_INTERVAL_MS = 1_000;

export async function sendJson(
  fetchImpl: typeof fetch,
  url: URL,
  method: "POST" | "DELETE",
  body: unknown,
  timeoutMs: number,
): Promise<Response> {
  try {
    return await fetchImpl(url, {
      method,
      headers: { "content-type": "application/json", accept: "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(describeConnection(error, url));
  }
}

/** Sends one management request and returns its JSON answer; a non-2xx answer throws. */
export async function sendAndRead(
  fetchImpl: typeof fetch,
  url: URL,
  method: "POST" | "DELETE",
  body: unknown,
  action: string,
  timeoutMs = MANAGEMENT_TIMEOUT_MS,
): Promise<unknown> {
  const response = await sendJson(fetchImpl, url, method, body, timeoutMs);
  if (!response.ok) await ensureOk(response, action);
  const text = await response.text().catch(() => "");
  try {
    return text ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    return undefined;
  }
}

export async function getJson(fetchImpl: typeof fetch, url: URL, signal?: AbortSignal): Promise<unknown> {
  try {
    const timeout = AbortSignal.timeout(4_000);
    const response = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
}

/** A runtime error answer such as `{error: {message}}` or `{error: "…"}`, when present. */
export function errorMessageOf(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const error = body.error;
  if (typeof error === "string") return error;
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return undefined;
}

export interface PolledProgress {
  readonly done: boolean;
  readonly failed?: string;
  readonly status: string;
  readonly completedBytes?: number;
  readonly totalBytes?: number;
}

/**
 * Follows a download the runtime runs in the background by reading its status once a second
 * until it finishes, fails or the user cancels. Reading status is not a retry: the download was
 * started once, and a failed status read ends the tracking with an error.
 */
export async function followPolledDownload(input: {
  readonly initial: LocalModelPullState;
  readonly controller: AbortController;
  readonly poll: (signal: AbortSignal) => Promise<PolledProgress | undefined>;
  readonly onCancel?: () => Promise<void>;
  readonly publish: (state: LocalModelPullState) => void;
  readonly intervalMs?: number;
  /** Stop when the runtime has not reported the download for this long. */
  readonly unreportedLimitMs?: number;
}): Promise<void> {
  let state = input.initial;
  const intervalMs = input.intervalMs ?? DOWNLOAD_POLL_INTERVAL_MS;
  const unreportedLimitMs = input.unreportedLimitMs ?? 30_000;
  const signal = input.controller.signal;
  let unreportedSince = Date.now();
  const update = (next: Partial<LocalModelPullState>) => (state = { ...state, ...next });
  try {
    for (;;) {
      await delay(intervalMs, signal);
      const progress = await input.poll(signal);
      if (progress === undefined) {
        if (Date.now() - unreportedSince > unreportedLimitMs) {
          throw new Error("The runtime stopped reporting this download. Refresh the page to see whether it finished.");
        }
        continue;
      }
      unreportedSince = Date.now();
      if (progress.failed) throw new Error(progress.failed);
      update({
        status: progress.status,
        ...(progress.totalBytes !== undefined ? { totalBytes: progress.totalBytes } : {}),
        ...(progress.completedBytes !== undefined ? { completedBytes: progress.completedBytes } : {}),
      });
      if (progress.done) {
        input.publish(update({ state: "succeeded", status: "Downloaded" }));
        return;
      }
      input.publish(state);
    }
  } catch (error) {
    if (signal.aborted) {
      await input.onCancel?.().catch(() => undefined);
      input.publish(update({ state: "cancelled", status: "Cancelled" }));
      return;
    }
    input.publish(update({ state: "failed", status: "Failed", error: error instanceof Error ? error.message : String(error) }));
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
