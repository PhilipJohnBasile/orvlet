// Provider cache controls of each physical request and explicit engine warming of a task's partition
// (specs/provider-cache-controls.md). Everything here is memory-only: no cache key, credential or
// prompt text is logged, persisted or put into a report.

import { createHash } from "node:crypto";
import type { ProviderCacheControls, ProviderCacheSurface } from "@orvlet/shared/provider-cache-controls";
import type { RequestControlsReport } from "@orvlet/shared/last-model-request";
import { orvletEngineDraftReceiptSchema, orvletEngineWarmReceiptSchema } from "@orvlet/shared/orvlet-engine";
import type { DraftReadAheadResult, PromptCacheWarmResult } from "@orvlet/shared/provider-cache-controls";
import { classifyCacheSurface } from "./provider-cache-surface.js";

type ProviderFetch = typeof globalThis.fetch;

/** Completed-request lookups by the runner's request id. */
export const WIRE_CACHE_CONTROLS_MAX_REQUESTS = 256;
/** Mark holders scanned per request. */
const MAX_MARK_HOLDERS = 4_096;
/** Sessions whose last engine agent-step request is kept for warming. */
export const ENGINE_WARM_MAX_SESSIONS = 16;
/** The engine's own chat body limit; a larger body is not kept. */
export const ENGINE_WARM_MAX_BODY_CHARS = 8 * 1024 * 1024;
const WARM_TIMEOUT_MS = 60_000;
const WARM_FIELDS = ["model", "messages", "tools", "tool_choice", "chat_template_kwargs", "prompt_cache_key", "cache_salt"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

export { providerCacheSurface } from "./provider-cache-surface.js";

function headerValue(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name) ?? undefined;
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => String(key).toLowerCase() === name);
    return found ? String(found[1]) : undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && value !== undefined) return String(value);
  }
  return undefined;
}

function countMarks(body: Record<string, unknown>): { count: number; ttls: string[]; truncated: boolean } {
  let count = 0;
  let visited = 0;
  let truncated = false;
  const ttls = new Set<string>();
  const visit = (holder: unknown) => {
    if (truncated) return;
    if (++visited > MAX_MARK_HOLDERS) {
      truncated = true;
      return;
    }
    if (!isRecord(holder) || !isRecord(holder.cache_control)) return;
    count += 1;
    const ttl = holder.cache_control.ttl;
    ttls.add(typeof ttl === "string" ? ttl.slice(0, 16) : "default");
  };
  const visitList = (list: unknown) => {
    if (Array.isArray(list)) for (const item of list) visit(item);
  };
  visitList(body.system);
  visitList(body.tools);
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      visit(message);
      if (isRecord(message)) visitList(message.content);
    }
  }
  return { count, ttls: [...ttls].slice(0, 8), truncated };
}

function partitionOf(body: Record<string, unknown>, headers: HeadersInit | undefined): ProviderCacheControls["partition"] {
  if (typeof body.prompt_cache_key === "string" && body.prompt_cache_key.length > 0) {
    return { state: "sent", carrier: "prompt_cache_key", fingerprint: fingerprint(body.prompt_cache_key) };
  }
  const session = headerValue(headers, "x-mtplx-session-id");
  if (session) return { state: "sent", carrier: "x-mtplx-session-id", fingerprint: fingerprint(session) };
  if (typeof body.id_slot === "number" && Number.isInteger(body.id_slot)) {
    return { state: "sent", carrier: "id_slot", fingerprint: fingerprint(String(body.id_slot)) };
  }
  if (typeof body.cache_salt === "string" && body.cache_salt.length > 0) {
    return { state: "sent", carrier: "cache_salt", fingerprint: fingerprint(body.cache_salt) };
  }
  return { state: "not_sent" };
}

function retentionOf(
  body: Record<string, unknown>,
  marks: { ttls: string[] },
  surface: ProviderCacheSurface,
  report: RequestControlsReport | undefined,
): ProviderCacheControls["retention"] {
  const notSent = report?.notSent.find((item) => item.option === "promptCacheRetention");
  if (notSent) return { state: "not_sent", message: notSent.message.slice(0, 500) };
  if (report?.skipped.some((item) => item.option === "promptCacheRetention")) return { state: "skipped" };
  if (typeof body.prompt_cache_retention === "string") {
    return { state: "sent", value: body.prompt_cache_retention.slice(0, 32) };
  }
  const chosen =
    report?.applied.find((item) => item.option === "promptCacheRetention") ??
    report?.kept.find((item) => item.option === "promptCacheRetention");
  if (chosen && surface === "anthropic") {
    const explicit = marks.ttls.filter((ttl) => ttl !== "default");
    return { state: "sent", value: (explicit.length > 0 ? explicit.join(",") : chosen.value).slice(0, 32) };
  }
  return { state: "not_requested" };
}

/** The cache controls a physical request carried, derived from its URL, headers and JSON body. */
export function describeWireCacheControls(input: {
  readonly providerId: string;
  readonly url: string;
  readonly headers?: HeadersInit;
  readonly body: unknown;
  readonly requestControls?: RequestControlsReport;
  /** The saved-credential reference and key-pool use of the provider (never a key). */
  readonly account?: { readonly credentialRef?: string; readonly keyPool?: boolean };
}): ProviderCacheControls | undefined {
  if (!isRecord(input.body)) return undefined;
  const { surface, testDouble } = classifyCacheSurface(input.providerId, input.url);
  let path = "";
  try {
    path = new URL(input.url).pathname;
  } catch {
    // An unparsable URL keeps the format unknown.
  }
  const dashScopeCache = path.includes("/compatible-mode/") && headerValue(input.headers, "x-dashscope-cachecontrol")?.toLowerCase() === "enable" && Array.isArray(input.body.messages);
  const supportsMarks = (path.endsWith("/messages") && Array.isArray(input.body.messages)) || dashScopeCache;
  const marks = supportsMarks ? countMarks(input.body) : { count: 0, ttls: [], truncated: false };
  const breakpoints: ProviderCacheControls["breakpoints"] = {
    state: !supportsMarks ? "not_applicable" : marks.count === 0 ? "none" : surface === "anthropic" || dashScopeCache ? "sent" : "sent_unverified",
    count: marks.count, ttls: marks.ttls, ...(marks.truncated ? { truncated: true } : {}),
  };
  return {
    surface,
    partition: partitionOf(input.body, input.headers),
    breakpoints,
    retention: retentionOf(input.body, marks, surface, input.requestControls),
    warming: surface === "orvlet-engine" ? "available" : surface === "other" ? "unavailable" : "not_wired",
    appendOnlyUpdates: "not_wired",
    ...(testDouble ? { testDouble } : {}),
    account: {
      providerId: input.providerId,
      ...(input.account?.credentialRef ? { credentialRef: input.account.credentialRef } : {}),
      ...(input.account?.keyPool ? { keyPool: true as const } : {}),
    },
  };
}

// ── Completed-request lookup ──

const byRequestId = new Map<string, ProviderCacheControls>();

export function recordWireCacheControls(requestId: string, controls: ProviderCacheControls): void {
  byRequestId.delete(requestId);
  byRequestId.set(requestId, controls);
  while (byRequestId.size > WIRE_CACHE_CONTROLS_MAX_REQUESTS) {
    const oldest = byRequestId.keys().next().value;
    if (oldest === undefined) break;
    byRequestId.delete(oldest);
  }
}

/** The controls of the last physical attempt of a runner request; removed once read. */
export function takeWireCacheControls(requestId: string | undefined): ProviderCacheControls | undefined {
  if (!requestId) return undefined;
  const controls = byRequestId.get(requestId);
  byRequestId.delete(requestId);
  return controls;
}

// ── Explicit warming of a task's engine partition ──

interface EngineWarmSource {
  readonly transport: ProviderFetch;
  readonly url: string;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

const warmSources = new Map<string, EngineWarmSource>();

/**
 * Keeps the session's last agent-step request to the engine (its own transport, URL and headers), so
 * a warm goes to the same engine instance with the same per-instance token and the same partition.
 */
export function rememberEngineWarmSource(input: {
  readonly sessionId: string;
  readonly transport: ProviderFetch;
  readonly url: string;
  readonly headers: HeadersInit | undefined;
  readonly bodyText: string;
}): void {
  // A request that cannot be warmed must not leave an older source behind: a later warm would replay a previous prompt.
  warmSources.delete(input.sessionId);
  if (input.bodyText.length > ENGINE_WARM_MAX_BODY_CHARS) return;
  let body: unknown;
  try {
    body = JSON.parse(input.bodyText);
  } catch {
    return;
  }
  if (!isRecord(body) || !Array.isArray(body.messages)) return;
  warmSources.set(input.sessionId, {
    transport: input.transport,
    url: input.url,
    headers: new Headers(input.headers),
    body,
  });
  while (warmSources.size > ENGINE_WARM_MAX_SESSIONS) {
    const oldest = warmSources.keys().next().value;
    if (oldest === undefined) break;
    warmSources.delete(oldest);
  }
}

/** Forgets a session's warm source (session end or wipe). */
export function forgetEngineWarmSource(sessionId: string): void {
  warmSources.delete(sessionId);
}

/** Whether the session's last agent request went to a provider without Orvlet cache warming. */
const unsupportedSessions = new Set<string>();

export function noteSessionWithoutWarming(sessionId: string): void {
  warmSources.delete(sessionId);
  unsupportedSessions.delete(sessionId);
  unsupportedSessions.add(sessionId);
  while (unsupportedSessions.size > 1_024) {
    const oldest = unsupportedSessions.values().next().value;
    if (oldest === undefined) break;
    unsupportedSessions.delete(oldest);
  }
}

export function clearEngineWarmSourcesForTest(): void {
  warmSources.clear();
  unsupportedSessions.clear();
}

/**
 * Prefills the session's last agent-step prompt into its own engine partition without generating
 * (`POST /orvlet/cache/warm`). One attempt, no retry; a failure is reported as a failure.
 */
export async function warmSessionPromptCache(sessionId: string): Promise<PromptCacheWarmResult> {
  const source = warmSources.get(sessionId);
  if (!source) {
    return unsupportedSessions.has(sessionId)
      ? { sessionId, outcome: "unsupported", message: "This provider has no cache warming in Orvlet; nothing was sent." }
      : { sessionId, outcome: "no_request", message: "No agent request of this task since the agent started; nothing was sent." };
  }
  const url = new URL(source.url);
  url.pathname = "/orvlet/cache/warm";
  url.search = "";
  // No max_tokens: the route never generates, and the engine parses it like a chat body, where 0 is
  // refused (specs/provider-cache-controls.md).
  const body: Record<string, unknown> = {};
  for (const field of WARM_FIELDS) if (source.body[field] !== undefined) body[field] = source.body[field];
  const headers = new Headers(source.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  let response: Response;
  try {
    response = await source.transport(url.href, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(WARM_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError" ? "did not answer within 60 seconds" : "could not be reached";
    return { sessionId, outcome: "failed", message: `The engine ${reason}; the cache was not warmed.` };
  }
  if (!response.ok) {
    let detail = "";
    try {
      const parsed = (await response.json()) as { error?: { message?: unknown } };
      if (typeof parsed.error?.message === "string") detail = ` ${parsed.error.message.slice(0, 300)}`;
    } catch {
      // No JSON error body.
    }
    return {
      sessionId,
      outcome: "failed",
      statusCode: response.status,
      message: `The engine refused cache warming (HTTP ${response.status}).${detail}`.slice(0, 500),
    };
  }
  const receipt = orvletEngineWarmReceiptSchema.safeParse(await response.json().catch(() => undefined));
  if (!receipt.success || receipt.data.output_tokens !== 0) {
    return { sessionId, outcome: "failed", message: "The engine returned an invalid cache warming receipt." };
  }
  return {
    sessionId,
    outcome: "warmed",
    receipt: {
      model: receipt.data.model,
      partition: receipt.data.partition,
      promptTokens: receipt.data.prompt_tokens,
      cachedTokens: receipt.data.cached_tokens,
      keptTokens: receipt.data.kept_tokens,
      outputTokens: 0,
    },
  };
}

/**
 * Row 2142: prefills the authored draft into the partition the task's next turn will use. The
 * prefix must be the exact one the agent sends, so this reuses the kept last agent-step body
 * (system prompt, tools, conversation) and only appends the draft through `POST /v1/draft`. A task
 * with no last request has no exact prefix to warm and answers `no_request`.
 */
export async function draftSessionReadAhead(
  sessionId: string,
  model: string,
  draft: string,
  assistantTail?: string,
): Promise<DraftReadAheadResult> {
  const source = warmSources.get(sessionId);
  if (!source) {
    return {
      sessionId,
      outcome: "no_request",
      message: "No agent request of this task since the agent started; the draft was not read ahead.",
    };
  }
  if (source.body.model !== model) {
    return {
      sessionId,
      outcome: "failed",
      message: "The task's last request used another model; the draft was not read ahead.",
    };
  }
  const url = new URL(source.url);
  url.pathname = "/v1/draft";
  url.search = "";
  // The chat body's own fields, exactly as sent (minus generation settings and stream), then the
  // draft. `system` is carried when the provider body kept it outside `messages`. The last request
  // ends with the user turn it answered; the sent turn will carry that answer before the new user
  // message, so the answer is appended when the caller knows it.
  const body: Record<string, unknown> = { draft };
  for (const field of [...WARM_FIELDS, "system"] as const) {
    if (source.body[field] !== undefined) body[field] = source.body[field];
  }
  if (assistantTail) {
    const messages = Array.isArray(body.messages) ? [...(body.messages as unknown[])] : [];
    const last = messages.at(-1) as { role?: unknown; content?: unknown } | undefined;
    if (last?.role !== "assistant" || last.content !== assistantTail) {
      messages.push({ role: "assistant", content: assistantTail });
    }
    body.messages = messages;
    // The route validates the body before it appends the draft, so a body that now ends with the
    // stored answer must say that answer is a completed turn (the engine's own option for this).
    body.add_generation_prompt = true;
  }
  const headers = new Headers(source.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  let response: Response;
  try {
    response = await source.transport(url.href, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(WARM_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError" ? "did not answer within 60 seconds" : "could not be reached";
    return { sessionId, outcome: "failed", message: `The engine ${reason}; the draft was not read ahead.` };
  }
  if (!response.ok) {
    let detail = "";
    try {
      const parsed = (await response.json()) as { error?: { message?: unknown } };
      if (typeof parsed.error?.message === "string") detail = ` ${parsed.error.message.slice(0, 300)}`;
    } catch {
      // No JSON error body.
    }
    return {
      sessionId,
      outcome: "failed",
      message: `The engine refused the draft read-ahead (HTTP ${response.status}).${detail}`.slice(0, 500),
    };
  }
  const receipt = orvletEngineDraftReceiptSchema.safeParse(await response.json().catch(() => undefined));
  if (!receipt.success) {
    return { sessionId, outcome: "failed", message: "The engine returned an invalid draft read-ahead receipt." };
  }
  return { sessionId, outcome: "prefilled", receipt: receipt.data };
}

// ── Whether the provider reported cache use at all ──
//
// The AI SDK turns a missing cache count into 0 for every API format. Orvlet reads the response's own
// bytes to know whether the provider reported the count, so an unreported count stays unknown in the
// diagnostics (specs/provider-cache-controls.md, "Provider-reported counts versus estimates").

export interface CacheUsageReport {
  /** The response carried a cache-read count (`cached_tokens` or `cache_read_input_tokens`). */
  readonly read: boolean;
  /** The response carried a cache-write count (`cache_creation_input_tokens`). */
  readonly write: boolean;
}

const READ_FIELD = /(?<!\\)"(?:cached_tokens|cache_read_input_tokens)"\s*:\s*\d/u;
const WRITE_FIELD = /(?<!\\)"cache_creation_input_tokens"\s*:\s*\d/u;
const SCAN_TAIL_CHARS = 64;
const reportsByRequestId = new Map<string, CacheUsageReport>();

function rememberCacheUsageReport(requestId: string, report: CacheUsageReport): void {
  reportsByRequestId.delete(requestId);
  reportsByRequestId.set(requestId, report);
  while (reportsByRequestId.size > WIRE_CACHE_CONTROLS_MAX_REQUESTS) {
    const oldest = reportsByRequestId.keys().next().value;
    if (oldest === undefined) break;
    reportsByRequestId.delete(oldest);
  }
}

/** What the provider's response reported for a runner request; removed once read. */
export function takeCacheUsageReport(requestId: string | undefined): CacheUsageReport | undefined {
  if (!requestId) return undefined;
  const report = reportsByRequestId.get(requestId);
  reportsByRequestId.delete(requestId);
  return report;
}

/**
 * Observes each successful response body as it streams through (bytes unchanged) and records
 * whether it carried cache counts, under the runner's request id.
 */
export function createCacheUsageReportFetch(
  fetch: ProviderFetch,
  currentRequestId: () => string | undefined,
): ProviderFetch {
  return (async (input: Parameters<ProviderFetch>[0], init?: Parameters<ProviderFetch>[1]) => {
    const requestId = currentRequestId();
    const response = await fetch(input, init);
    if (!requestId || !response.ok || !response.body) return response;
    let read = false;
    let write = false;
    let tail = "";
    const decoder = new TextDecoder();
    const scan = (text: string) => {
      if (read && write) return;
      const window = tail + text;
      read ||= READ_FIELD.test(window);
      write ||= WRITE_FIELD.test(window);
      tail = window.slice(-SCAN_TAIL_CHARS);
    };
    const observed = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          try {
            scan(decoder.decode(chunk, { stream: true }));
          } catch {
            // Observation never affects the response.
          }
          controller.enqueue(chunk);
        },
        flush() {
          try {
            scan(decoder.decode());
          } catch {
            // Observation never affects the response.
          }
          rememberCacheUsageReport(requestId, { read, write });
        },
      }),
    );
    const wrapped = new Response(observed, { status: response.status, statusText: response.statusText, headers: response.headers });
    // Keep the final URL readable by layers above (redirect checks, diagnostics).
    if (response.url) Object.defineProperty(wrapped, "url", { value: response.url });
    return wrapped;
  }) as ProviderFetch;
}
