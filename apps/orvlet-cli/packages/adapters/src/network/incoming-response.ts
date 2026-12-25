import type http from "node:http";
import { Readable } from "node:stream";

/**
 * Single boundary converting Node's `http.IncomingMessage` into a Web `Response`
 * for proxy and custom-CA requests.
 *
 * WHATWG `Response` only accepts status codes 200-599 and forbids attaching a body
 * to null-body statuses (101, 103, 204, 205, 304). Calling `new Response(stream, { status })`
 * directly inside an `http.request` callback throws a `RangeError` that escapes unhandled
 * and crashes the agent process when an upstream responds with e.g. 204 or 999.
 */

/** Fetch spec null-body statuses that must not carry a response body stream. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 103, 204, 205, 304]);
/** Inclusive status range accepted by WHATWG `Response`. */
const MIN_WEB_RESPONSE_STATUS = 200;
const MAX_WEB_RESPONSE_STATUS = 599;
/** Fallback status if Node omits `statusCode`. */
const MISSING_STATUS = 502;

export const UNSUPPORTED_HTTP_STATUS_CODE = "ORVLET_UNSUPPORTED_HTTP_STATUS";

/** Raw incoming HTTP response before Web `Response` status-range validation. */
export interface IncomingResponse {
  status: number;
  statusText: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
}

export interface ReadIncomingResponseOptions {
  /** Invoked when the caller cancels the returned body stream so transport resources tear down immediately. */
  onCancel?: (reason?: unknown) => void;
}

/**
 * Raised when an HTTP status cannot be represented by a WHATWG `Response`.
 * Subclasses `TypeError` to match native `fetch` network failures; callers
 * should branch on `code` rather than the error message.
 */
export class UnsupportedHttpStatusError extends TypeError {
  readonly code = UNSUPPORTED_HTTP_STATUS_CODE;

  constructor(readonly status: number) {
    super(
      `HTTP response status ${status} is outside ${MIN_WEB_RESPONSE_STATUS}-${MAX_WEB_RESPONSE_STATUS} and cannot be returned as a fetch Response`,
    );
  }
}

export function readIncomingResponse(
  message: http.IncomingMessage,
  options?: ReadIncomingResponseOptions,
): IncomingResponse {
  const status = message.statusCode ?? MISSING_STATUS;
  const headers = new Headers();
  for (const [name, value] of Object.entries(message.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) appendHeaderSafely(headers, name, item);
    } else if (value !== undefined) {
      appendHeaderSafely(headers, name, String(value));
    }
  }
  const nullBody = NULL_BODY_STATUSES.has(status);
  // Drain null-body responses so the underlying socket can close or return to the pool.
  if (nullBody) message.resume();
  const body = nullBody
    ? null
    : buildBodyStream(Readable.toWeb(message) as ReadableStream<Uint8Array>, options?.onCancel);
  return {
    body,
    headers,
    status,
    statusText: sanitizeStatusText(message.statusMessage),
  };
}

/** Converts an incoming response to a Web `Response`, throwing {@link UnsupportedHttpStatusError} for unsupported statuses. */
export function toWebResponse(incoming: IncomingResponse): Response {
  if (incoming.status < MIN_WEB_RESPONSE_STATUS || incoming.status > MAX_WEB_RESPONSE_STATUS) {
    throw new UnsupportedHttpStatusError(incoming.status);
  }
  return new Response(incoming.body, {
    headers: incoming.headers,
    status: incoming.status,
    statusText: sanitizeStatusText(incoming.statusText),
  });
}

function appendHeaderSafely(headers: Headers, name: string, value: string): void {
  try {
    headers.append(name, value);
  } catch {
    // Skip malformed upstream header names/values instead of throwing inside http.request.
  }
}

function sanitizeStatusText(statusMessage: string | undefined): string {
  if (!statusMessage) return "";
  // WHATWG Response statusText allows only HTTP reason-phrase bytes (HTAB, 0x20-0x7E, 0x80-0xFF).
  // oxlint-disable-next-line eslint(no-control-regex)
  return statusMessage.replace(/[^\t\x20-\x7e\x80-\xff]/g, "");
}

function buildBodyStream(
  source: ReadableStream<Uint8Array>,
  onCancel?: (reason?: unknown) => void,
): ReadableStream<Uint8Array> {
  if (!onCancel) {
    return source;
  }
  const reader = source.getReader();
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          reader.releaseLock();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        reader.releaseLock();
        controller.error(error);
      }
    },
    async cancel(reason) {
      if (cancelled) return;
      cancelled = true;
      try {
        await reader.cancel(reason);
      } catch {
        // Ignore stream cancellation errors while tearing down the underlying transport.
      } finally {
        reader.releaseLock();
        onCancel(reason);
      }
    },
  });
}
