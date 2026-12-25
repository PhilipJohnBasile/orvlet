// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure origin-pinning, rate-limit backoff parsing, and bounded SSE frame parsing
// for event-driven GitHub pull request watching (specs/pull-request-watch.md).

export const GITHUB_API_ORIGIN = "https://api.github.com";

export const GITHUB_PULL_REQUEST_EVENT_TYPES = [
  "com.github.pull_request.review.submitted.v1",
  "com.github.pull_request.head.changed.v1",
  "com.github.pull_request.state.changed.v1",
  "com.github.pull_request.merge_conflict.v1",
  "com.github.pull_request.check_suite.status.changed.v1",
] as const;

/** GitHub sends a keep-alive at least every 15 seconds while a stream is idle. */
export const GITHUB_SSE_SILENCE_TIMEOUT_MS = 45_000;
/** A stream open this long is considered healthy when resetting reconnect backoff. */
export const GITHUB_SSE_HEALTHY_AFTER_MS = 120_000;
/** Refusal backoff for 401/403 (account/feature) or 404/410 (resource). */
export const GITHUB_SSE_REFUSED_BACKOFF_MS = 60 * 60 * 1_000;
/** Backoff when the per-account subscription limit (422) is reached. */
export const GITHUB_SSE_LIMIT_BACKOFF_MS = 10 * 60 * 1_000;
export const GITHUB_SSE_RATE_LIMIT_DEFAULT_MS = 5 * 60 * 1_000;
export const GITHUB_SSE_RATE_LIMIT_MIN_MS = 60_000;
export const GITHUB_SSE_RATE_LIMIT_MAX_MS = 60 * 60 * 1_000;
export const GITHUB_SSE_MAX_RECONNECT_FAILURES = 6;
export const GITHUB_SSE_MAX_RECONNECT_BACKOFF_MS = 60_000;
export const GITHUB_SSE_MAX_LINE_BYTES = 64 * 1024;
export const GITHUB_SSE_MAX_EVENT_BYTES = 256 * 1024;

export interface SseFrame {
  readonly event: string;
  readonly data: string;
  readonly id?: string;
}

export class SseBufferLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SseBufferLimitError";
  }
}

export function normalizeGitHubHost(host: string): string {
  const normalized = host.trim().toLowerCase();
  return normalized === "ssh.github.com" ? "github.com" : normalized;
}

/**
 * Only `https://api.github.com` is permitted in production. Loopback `http://127.0.0.1:<port>`
 * or `http://localhost:<port>` is accepted only when explicitly passed as a test origin.
 */
export function isAllowedApiOrigin(rawOrigin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  if (parsed.pathname !== "/" && parsed.pathname !== "") return false;
  if (parsed.origin === GITHUB_API_ORIGIN) return true;
  return (
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
  );
}

/** Verifies a URL is strictly pinned to `allowedOrigin` with no embedded credentials. */
export function isPinnedEventsUrl(rawUrl: string, allowedOrigin = GITHUB_API_ORIGIN): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  return parsed.origin === allowedOrigin;
}

export function isRedirectResponse(status: number, type?: Response["type"]): boolean {
  return type === "opaqueredirect" || (status >= 300 && status < 400);
}

export function parseSubscriptionPayload(
  body: string,
  allowedOrigin = GITHUB_API_ORIGIN,
): { id: string; eventsUrl: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as { id?: unknown; events_url?: unknown };
  const id =
    typeof record.id === "string" && record.id.trim().length > 0
      ? record.id.trim()
      : typeof record.id === "number" && Number.isFinite(record.id)
        ? String(record.id)
        : null;
  if (!id || typeof record.events_url !== "string") return null;
  if (!isPinnedEventsUrl(record.events_url, allowedOrigin)) return null;
  return { id, eventsUrl: record.events_url };
}

export function parseStreamEndOutcome(data: string): "renew" | "reconnect" {
  try {
    const parsed = JSON.parse(data) as { outcome?: unknown };
    return parsed?.outcome === "subscription_ended" ? "renew" : "reconnect";
  } catch {
    return "reconnect";
  }
}

export function parseRateLimitBackoffMs(
  headers: Pick<Headers, "get">,
  nowMs: number,
): number {
  const clamp = (ms: number) =>
    Math.min(GITHUB_SSE_RATE_LIMIT_MAX_MS, Math.max(GITHUB_SSE_RATE_LIMIT_MIN_MS, ms));

  const retryAfter = headers.get("retry-after")?.trim();
  if (retryAfter) {
    if (/^\d+$/u.test(retryAfter)) {
      const seconds = Number(retryAfter);
      if (Number.isSafeInteger(seconds)) return clamp(seconds * 1_000);
    }
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate)) return clamp(parsedDate - nowMs);
  }

  const resetHeader = headers.get("x-ratelimit-reset")?.trim();
  if (resetHeader && /^\d+$/u.test(resetHeader)) {
    const resetSeconds = Number(resetHeader);
    if (Number.isSafeInteger(resetSeconds) && resetSeconds > 0) {
      return clamp(resetSeconds * 1_000 - nowMs);
    }
  }
  return GITHUB_SSE_RATE_LIMIT_DEFAULT_MS;
}

export interface SseFrameParser {
  push(chunk: string): void;
  finish(): void;
}

/**
 * Incremental WHATWG Server-Sent Events frame parser with strict upper bounds on pending
 * line length and accumulated event payload bytes.
 */
export function createSseFrameParser(options: {
  onFrame: (frame: SseFrame) => void;
  maxLineBytes?: number;
  maxEventBytes?: number;
}): SseFrameParser {
  const maxLineBytes = options.maxLineBytes ?? GITHUB_SSE_MAX_LINE_BYTES;
  const maxEventBytes = options.maxEventBytes ?? GITHUB_SSE_MAX_EVENT_BYTES;
  let lineBuffer = "";
  let skipNextLf = false;
  let eventName = "";
  let eventId: string | undefined;
  let dataLines: string[] = [];
  let eventBytes = 0;

  const dispatch = () => {
    if (dataLines.length === 0 && !eventName) return;
    const frame: SseFrame = {
      event: eventName || "message",
      data: dataLines.join("\n"),
      ...(eventId !== undefined ? { id: eventId } : {}),
    };
    eventName = "";
    dataLines = [];
    eventBytes = 0;
    options.onFrame(frame);
  };

  const processLine = (line: string) => {
    if (line === "") {
      dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") {
      eventName = value;
      return;
    }
    if (field === "id") {
      if (!value.includes("\u0000")) eventId = value;
      return;
    }
    if (field === "data") {
      eventBytes += Buffer.byteLength(value, "utf8") + (dataLines.length > 0 ? 1 : 0);
      if (eventBytes > maxEventBytes) {
        throw new SseBufferLimitError(`SSE event payload exceeded ${maxEventBytes} bytes.`);
      }
      dataLines.push(value);
    }
  };

  return {
    push(chunk: string) {
      let start = 0;
      for (let index = 0; index < chunk.length; index += 1) {
        const ch = chunk.charCodeAt(index);
        if (skipNextLf) {
          skipNextLf = false;
          if (ch === 10) {
            start = index + 1;
            continue;
          }
        }
        if (ch === 10 || ch === 13) {
          const segment = chunk.slice(start, index);
          if (Buffer.byteLength(lineBuffer, "utf8") + Buffer.byteLength(segment, "utf8") > maxLineBytes) {
            throw new SseBufferLimitError(`SSE line buffer exceeded ${maxLineBytes} bytes.`);
          }
          const line = lineBuffer + segment;
          lineBuffer = "";
          processLine(line);
          if (ch === 13) skipNextLf = true;
          start = index + 1;
        }
      }
      if (start < chunk.length) {
        const remainder = chunk.slice(start);
        if (Buffer.byteLength(lineBuffer, "utf8") + Buffer.byteLength(remainder, "utf8") > maxLineBytes) {
          throw new SseBufferLimitError(`SSE line buffer exceeded ${maxLineBytes} bytes.`);
        }
        lineBuffer += remainder;
      }
    },
    finish() {
      if (lineBuffer.length > 0) {
        const trailing = lineBuffer;
        lineBuffer = "";
        processLine(trailing);
      }
      dispatch();
    },
  };
}
