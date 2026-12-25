// Last model request inspector (specs/request-inspector.md): an in-memory, redacted copy of the
// last request each session sent to its model provider. Never written to disk or logged.

import { getCurrentModelInvocationContext } from "@orvlet/contracts";
import type { LastModelRequestRecord } from "@orvlet/shared/last-model-request";
import { SECRET_TOKEN_PATTERNS } from "@orvlet/shared/privacy-filter";
import { currentModelAttemptRequestId } from "./stream-cadence.js";
import { currentRequestControlsReport } from "./request-controls-report.js";

import { captureDocumentDelivery } from "./context-document-delivery.js";
import {
  describeWireCacheControls,
  noteSessionWithoutWarming,
  recordWireCacheControls,
  rememberEngineWarmSource,
} from "./provider-cache-controls-row-1500.js";

type ProviderFetch = typeof globalThis.fetch;

export const LAST_MODEL_REQUEST_MAX_SESSIONS = 64;
export const LAST_MODEL_REQUEST_MAX_BODY_CHARS = 4 * 1024 * 1024;
/** Requests kept per session by request id, for the model request monitor (specs/status-bar.md). */
export const LAST_MODEL_REQUEST_HISTORY_PER_SESSION = 20;
/** Text size of all kept history records together; the oldest are dropped first. */
export const LAST_MODEL_REQUEST_HISTORY_MAX_CHARS = 64 * 1024 * 1024;
const REDACTED = "[redacted]";
/** Bodies up to this size are still read for the cache controls report when not kept whole. */
const CACHE_CONTROLS_MAX_BODY_CHARS = 16 * 1024 * 1024;
const AGENT_STEP = "agent_step";

const VISIBLE_HEADERS = new Set([
  "content-type",
  "accept",
  "accept-encoding",
  "content-length",
  "user-agent",
  "x-title",
  "anthropic-version",
  "anthropic-beta",
  "openai-beta",
]);

// Object keys whose string value is a credential. Exact names (after lowercasing and removing - and _).
const SECRET_KEYS = new Set([
  "apikey",
  "xapikey",
  "authorization",
  "proxyauthorization",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "clientsecret",
  "password",
  "passwd",
  "secret",
  "token",
  "bearer",
  "sessiontoken",
  "privatekey",
  "cookie",
]);

const SECRET_QUERY = /key|token|secret|sig|password|auth/iu;

// Token shapes shared with the approval reviewer and the privacy filter (@orvlet/shared).
const SECRET_VALUE_PATTERNS: readonly RegExp[] = SECRET_TOKEN_PATTERNS;
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/giu;
const DATA_URL = /^data:([^;,]+)?(?:;[^,]*)?,/u;

interface SessionSlots {
  agentStep?: LastModelRequestRecord;
  other?: LastModelRequestRecord;
}

const sessions = new Map<string, SessionSlots>();

/** The agent-step request of the session, else its last other request, else null. */
export function getLastModelRequest(sessionId: string): LastModelRequestRecord | null {
  const slots = sessions.get(sessionId);
  return slots?.agentStep ?? slots?.other ?? null;
}

interface HistoryEntry {
  sessionId: string;
  requestId: string;
  record: LastModelRequestRecord;
  chars: number;
}

/** Every kept history record, oldest first, across sessions. */
let history: HistoryEntry[] = [];
let historyChars = 0;

/** The session's request with this runner request id (the latest attempt), else null. */
export function getModelRequestById(sessionId: string, requestId: string): LastModelRequestRecord | null {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index]!;
    if (entry.sessionId === sessionId && entry.requestId === requestId) return entry.record;
  }
  return null;
}

function rememberInHistory(sessionId: string, requestId: string, record: LastModelRequestRecord): void {
  let chars: number;
  try {
    chars = JSON.stringify(record).length;
  } catch {
    return;
  }
  history.push({ sessionId, requestId, record, chars });
  historyChars += chars;
  let sessionCount = history.filter((entry) => entry.sessionId === sessionId).length;
  history = history.filter((entry) => {
    if (entry.sessionId !== sessionId || sessionCount <= LAST_MODEL_REQUEST_HISTORY_PER_SESSION) return true;
    sessionCount -= 1;
    historyChars -= entry.chars;
    return false;
  });
  while (history.length > 1 && historyChars > LAST_MODEL_REQUEST_HISTORY_MAX_CHARS) {
    historyChars -= history.shift()!.chars;
  }
  while (history.length > LAST_MODEL_REQUEST_MAX_SESSIONS * LAST_MODEL_REQUEST_HISTORY_PER_SESSION) {
    historyChars -= history.shift()!.chars;
  }
}

export function clearLastModelRequests(): void {
  sessions.clear();
  history = [];
  historyChars = 0;
}

export function recordLastModelRequest(sessionId: string, record: LastModelRequestRecord): void {
  if (record.requestId) rememberInHistory(sessionId, record.requestId, record);
  const slots = sessions.get(sessionId) ?? {};
  sessions.delete(sessionId);
  if (record.purpose === AGENT_STEP) slots.agentStep = record;
  else slots.other = record;
  sessions.set(sessionId, slots);
  while (sessions.size > LAST_MODEL_REQUEST_MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
}

/**
 * Wraps the provider transport. The request is passed through unchanged; capturing is best effort
 * and never fails or delays it beyond a synchronous copy.
 */
interface CaptureOptions {
  readonly providerId: string;
  readonly redactCredentials?: (value: string) => string;
  /** The provider's saved-credential reference: the cache report's account scope. */
  readonly credentialRef?: string;
  /** A key pool below this layer may re-send the request with another key. */
  readonly keyPool?: boolean;
}

export function createLastModelRequestCaptureFetch(
  fetch: ProviderFetch,
  options: CaptureOptions,
): ProviderFetch {
  return (async (input: Parameters<ProviderFetch>[0], init?: Parameters<ProviderFetch>[1]) => {
    try {
      captureRequest(input, init, options, fetch);
    } catch {
      // Capturing must never affect the request.
    }
    return fetch(input, init);
  }) as ProviderFetch;
}

function captureRequest(
  input: Parameters<ProviderFetch>[0],
  init: Parameters<ProviderFetch>[1],
  options: CaptureOptions,
  transport: ProviderFetch,
): void {
  const context = getCurrentModelInvocationContext();
  const sessionId = readSessionId(context);
  if (!sessionId) return;
  const purpose = context?.modelCall?.operation ?? "model_call";
  const redact = (value: string) => redactString(value, options.redactCredentials);
  const url = redactUrl(
    typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url,
    redact,
  );
  const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
  const headers = redactHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined), redact);
  const { body, bodyTruncated, bodyIsText, parsed } = captureBody(init?.body, redact);
  const modelId = isRecord(body) && typeof body.model === "string" ? body.model : undefined;
  const requestId = currentModelAttemptRequestId();
  const documents = captureDocumentDelivery(context?.contextDocuments, init?.body, getLastModelRequest(sessionId)?.documents, redact);
  // Applied and ignored settings of this request (specs/model-capability-lifecycle.md); values are
  // option values and body paths, passed through the same redaction as the body.
  const requestControls = currentRequestControlsReport();
  // Cache controls from the exact unredacted bytes (specs/provider-cache-controls.md); the report
  // carries fingerprints and counts only.
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
  const rawHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  const cacheControls = describeWireCacheControls({
    providerId: options.providerId,
    url: rawUrl,
    headers: rawHeaders,
    body: parsed,
    ...(requestControls ? { requestControls } : {}),
    account: {
      ...(options.credentialRef ? { credentialRef: options.credentialRef } : {}),
      ...(options.keyPool ? { keyPool: true } : {}),
    },
  });
  if (cacheControls && requestId) recordWireCacheControls(requestId, cacheControls);
  if (purpose === AGENT_STEP) {
    if (cacheControls?.surface === "orvlet-engine" && typeof init?.body === "string") {
      rememberEngineWarmSource({ sessionId, transport, url: rawUrl, headers: rawHeaders, bodyText: init.body });
    } else {
      noteSessionWithoutWarming(sessionId);
    }
  }
  recordLastModelRequest(sessionId, {
    ...(requestId ? { requestId } : {}),
    capturedAt: new Date().toISOString(),
    purpose,
    providerId: options.providerId,
    ...(modelId ? { modelId } : {}),
    method,
    url,
    headers,
    body,
    bodyTruncated,
    ...(documents ? { documents } : {}),
    ...(bodyIsText ? { bodyIsText: true } : {}),
    ...(context?.withheldTools?.length
      ? {
          withheldTools: context.withheldTools.map((entry) => ({
            name: redactString(entry.name, redact),
            reason: redactString(entry.reason, redact),
          })),
        }
      : {}),
    ...(requestControls ? { requestControls: redactValue(requestControls, redact) as typeof requestControls } : {}),
    ...(cacheControls ? { cacheControls } : {}),
    ...(context?.modelRouting ? { routing: context.modelRouting } : {}),
  });
}

function readSessionId(context: ReturnType<typeof getCurrentModelInvocationContext>): string | undefined {
  const fromMetadata = context?.metadata?.sessionId;
  if (typeof fromMetadata === "string" && fromMetadata.length > 0) return fromMetadata;
  const fromTrace = (context?.traceContext as { sessionId?: unknown } | undefined)?.sessionId;
  return typeof fromTrace === "string" && fromTrace.length > 0 ? fromTrace : undefined;
}

export function redactString(value: string, redactCredentials?: (value: string) => string): string {
  let result = redactCredentials ? redactCredentials(value) : value;
  for (const pattern of SECRET_VALUE_PATTERNS) result = result.replace(pattern, REDACTED);
  return result.replace(URL_CREDENTIALS, (_match, scheme: string) => `${scheme}${REDACTED}@`);
}

function redactUrl(raw: string, redact: (value: string) => string): string {
  try {
    const url = new URL(raw);
    if (url.username || url.password) {
      url.username = REDACTED;
      url.password = "";
    }
    for (const name of [...url.searchParams.keys()]) {
      if (SECRET_QUERY.test(name)) url.searchParams.set(name, REDACTED);
    }
    return redact(url.href);
  } catch {
    return redact(raw);
  }
}

export function redactHeaders(
  headers: HeadersInit | undefined,
  redact: (value: string) => string,
): Record<string, string> {
  const result: Record<string, string> = {};
  const add = (name: string, value: string) => {
    const lower = name.toLowerCase();
    result[lower] = VISIBLE_HEADERS.has(lower) ? redact(value) : REDACTED;
  };
  if (!headers) return result;
  if (typeof (headers as Headers).forEach === "function") (headers as Headers).forEach((value, name) => add(name, value));
  else if (Array.isArray(headers)) for (const [name, value] of headers) add(String(name), String(value));
  else for (const [name, value] of Object.entries(headers)) if (value !== undefined) add(name, String(value));
  return result;
}

function captureBody(
  raw: unknown,
  redact: (value: string) => string,
): { body: unknown; bodyTruncated: boolean; bodyIsText?: boolean; parsed?: unknown } {
  if (raw === undefined || raw === null) return { body: null, bodyTruncated: false };
  let text: string | undefined;
  if (typeof raw === "string") text = raw;
  else if (raw instanceof Uint8Array) text = Buffer.from(raw).toString("utf8");
  else if (raw instanceof ArrayBuffer) text = Buffer.from(raw).toString("utf8");
  if (text === undefined) return { body: `[body of type ${Object.prototype.toString.call(raw)} not captured]`, bodyTruncated: false };
  let truncated = false;
  if (text.length > LAST_MODEL_REQUEST_MAX_BODY_CHARS) {
    // Too large to keep as a whole; keep the head as text. The cache controls report still reads the
    // whole body up to the engine's own 16 MiB request bound.
    let parsed: unknown;
    if (text.length <= CACHE_CONTROLS_MAX_BODY_CHARS) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = undefined;
      }
    }
    return {
      ...(parsed === undefined ? {} : { parsed }),
      body: `${redact(text.slice(0, LAST_MODEL_REQUEST_MAX_BODY_CHARS))}\n[${text.length - LAST_MODEL_REQUEST_MAX_BODY_CHARS} more characters not kept]`,
      bodyTruncated: true,
      bodyIsText: true,
    };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return { body: redactValue(parsed, redact), bodyTruncated: truncated, parsed };
  } catch {
    truncated = false;
    return { body: redact(text), bodyTruncated: truncated, bodyIsText: true };
  }
}

export function redactValue(value: unknown, redact: (value: string) => string): unknown {
  if (typeof value === "string") return redactMedia(value) ?? redact(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, redact));
  if (!isRecord(value)) return value;
  const mediaType =
    (typeof value.media_type === "string" && value.type === "base64" ? value.media_type : undefined) ??
    (typeof value.mimeType === "string" ? value.mimeType : undefined) ??
    (typeof value.mediaType === "string" ? value.mediaType : undefined);
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[-_]/gu, "");
    if (SECRET_KEYS.has(normalized) && typeof child === "string") {
      result[key] = REDACTED;
    } else if (mediaType && (key === "data" || key === "image") && typeof child === "string" && child.length > 256) {
      result[key] = `[${mediaType} data, ${Math.floor((child.length * 3) / 4)} bytes]`;
    } else {
      result[key] = redactValue(child, redact);
    }
  }
  return result;
}

function redactMedia(value: string): string | undefined {
  const match = DATA_URL.exec(value);
  if (!match || value.length < 256) return undefined;
  const payloadLength = value.length - match[0].length;
  return `[${match[1] ?? "media"} data, ${Math.floor((payloadLength * 3) / 4)} bytes]`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
