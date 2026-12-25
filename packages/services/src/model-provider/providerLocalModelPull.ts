/** Ollama model download with streamed progress; see providerLocalRuntimeOperations.ts. */
import { createServiceLogger } from "../logger/serviceLogger.js";
import { isRecord, joinPath, readNumber, readString } from "./providerModelDiscoveryHttp.js";

const log = createServiceLogger("local-runtime-operations");

export interface LocalModelPullState {
  readonly pullId: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly state: "running" | "succeeded" | "failed" | "cancelled";
  /** The runtime's latest status line, such as "pulling manifest" or "verifying sha256 digest". */
  readonly status: string;
  readonly completedBytes?: number;
  readonly totalBytes?: number;
  readonly error?: string;
  /** False when the runtime's API cannot stop a download (LM Studio); absent means it can. */
  readonly cancellable?: boolean;
}


export async function runPull(
  fetchImpl: typeof fetch,
  origin: URL,
  initial: LocalModelPullState,
  controller: AbortController,
  progressIntervalMs: number,
  publish: (state: LocalModelPullState) => void,
): Promise<void> {
  let state = initial;
  const update = (next: Partial<LocalModelPullState>) => {
    state = { ...state, ...next };
    return state;
  };
  try {
    const response = await fetchImpl(joinPath(origin, "api/pull"), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/x-ndjson" },
      body: JSON.stringify({ model: initial.model, stream: true }),
      signal: controller.signal,
    });
    if (!response.ok) await ensureOk(response, `download ${initial.model}`);
    if (!response.body) throw new Error("Ollama did not stream download progress.");
    const tracker = new PullProgressTracker();
    let lastPublished = 0;
    let lastStatus = "";
    for await (const event of readNdjson(response.body)) {
      const progress = tracker.apply(event);
      if (progress.error) throw new Error(progress.error);
      update({
        status: progress.status,
        ...(progress.totalBytes !== undefined ? { totalBytes: progress.totalBytes } : {}),
        ...(progress.completedBytes !== undefined ? { completedBytes: progress.completedBytes } : {}),
      });
      const now = Date.now();
      if (progress.status !== lastStatus || now - lastPublished >= progressIntervalMs) {
        lastStatus = progress.status;
        lastPublished = now;
        publish(state);
      }
    }
    if (!tracker.succeeded) throw new Error("The download ended before Ollama reported success.");
    publish(update({ state: "succeeded", status: "Downloaded" }));
  } catch (error) {
    if (controller.signal.aborted) {
      publish(update({ state: "cancelled", status: "Cancelled" }));
      return;
    }
    log.warn(undefined, "Model download failed", { model: initial.model, error: describe(error) });
    publish(update({ state: "failed", status: "Failed", error: describeConnection(error, origin) }));
  }
}

export interface PullProgressSnapshot {
  readonly status: string;
  readonly completedBytes?: number;
  readonly totalBytes?: number;
  readonly error?: string;
}

/**
 * Folds Ollama's pull events into one progress value. Ollama reports each layer separately
 * (`{status: "pulling <digest>", digest, total, completed}`), so bytes are summed per digest.
 */
export class PullProgressTracker {
  readonly #layers = new Map<string, { total: number; completed: number }>();
  #status = "Starting download";
  #succeeded = false;

  get succeeded(): boolean {
    return this.#succeeded;
  }

  apply(event: unknown): PullProgressSnapshot {
    if (!isRecord(event)) return this.snapshot();
    const error = readString(event, "error");
    if (error) return { ...this.snapshot(), error };
    const status = readString(event, "status");
    const digest = readString(event, "digest");
    const total = readNumber(event, "total");
    if (digest && total !== undefined && total > 0) {
      const completed = Math.min(total, Math.max(0, readNumber(event, "completed") ?? 0));
      const previous = this.#layers.get(digest);
      this.#layers.set(digest, { total, completed: Math.max(completed, previous?.completed ?? 0) });
    }
    if (status) {
      this.#status = digest ? "Downloading" : capitalize(status);
      if (status === "success") {
        this.#succeeded = true;
        this.#status = "Downloaded";
      }
    }
    return this.snapshot();
  }

  snapshot(): PullProgressSnapshot {
    if (this.#layers.size === 0) return { status: this.#status };
    let totalBytes = 0;
    let completedBytes = 0;
    for (const layer of this.#layers.values()) {
      totalBytes += layer.total;
      completedBytes += layer.completed;
    }
    return { status: this.#status, totalBytes, completedBytes };
  }
}

/** Splits a newline-delimited JSON stream into parsed values; malformed lines are skipped. */
export async function* readNdjson(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) yield parseLine(line);
      newline = buffer.indexOf("\n");
    }
  }
  const rest = (buffer + decoder.decode()).trim();
  if (rest) yield parseLine(rest);
}

export function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export async function ensureOk(response: Response, action: string): Promise<void> {
  if (response.ok) {
    // Drain the body so the connection is released.
    await response.text().catch(() => "");
    return;
  }
  let detail = "";
  try {
    const text = await response.text();
    const parsed = parseLine(text);
    // `{error: "…"}` (Ollama) or `{error: {message}}` (LM Studio and OpenAI-style servers).
    const error = isRecord(parsed) ? parsed.error : undefined;
    const message = typeof error === "string" ? error : isRecord(error) ? readString(error, "message") : undefined;
    detail = (message ?? text).slice(0, 200);
  } catch {
    // The status code alone still explains the failure.
  }
  throw new Error(`Could not ${action}: HTTP ${response.status}${detail ? ` (${detail.trim()})` : ""}.`);
}

export function describeConnection(error: unknown, url: URL): string {
  if (error instanceof Error && error.name === "TimeoutError") return `No answer from ${url.origin} in time.`;
  if (error instanceof Error && error.message.startsWith("Could not")) return error.message;
  if (error instanceof Error && error.message && !/fetch failed/i.test(error.message)) return error.message;
  return `Could not connect to ${url.origin}. Check that the runtime is still running.`;
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function capitalize(text: string): string {
  return text ? text[0]!.toUpperCase() + text.slice(1) : text;
}
