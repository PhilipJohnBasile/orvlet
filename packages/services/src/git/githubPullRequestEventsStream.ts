// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Single-request HTTP/SSE transport primitives for GitHub pull request event subscriptions
// (specs/pull-request-watch.md): strict origin pinning, redirect refusal, 45s silence watchdog,
// bounded response/SSE reads, and clean AbortController teardown.
import { OFFLINE_ERROR_CODE } from "@orvlet/shared";
import {
  createSseFrameParser,
  GITHUB_PULL_REQUEST_EVENT_TYPES,
  isPinnedEventsUrl,
  isRedirectResponse,
  parseStreamEndOutcome,
  parseSubscriptionPayload,
  SseBufferLimitError,
} from "./githubPullRequestEventsParser.js";

const REQUEST_TIMEOUT_MS = 15_000;
const UNSUBSCRIBE_TIMEOUT_MS = 5_000;
const SUBSCRIPTION_RESPONSE_MAX_BYTES = 64 * 1024;

export type GitHubPullRequestEventsFallbackReason =
  | "unsupported-host"
  | "offline"
  | "no-token"
  | "backoff"
  | "redirect-refused"
  | "origin-mismatch"
  | "refused"
  | "not-found"
  | "limit-reached"
  | "rate-limited"
  | "max-failures";

export interface GitHubPullRequestEventsTimer {
  cancel(): void;
}

export interface GitHubPullRequestEvent {
  readonly type: string;
  readonly data: string;
  readonly receivedAt: number;
}

export type StreamOutcome =
  | { kind: "reconnect" }
  | { kind: "renew" }
  | { kind: "stop"; reason?: GitHubPullRequestEventsFallbackReason };

export interface StreamTransportContext {
  readonly apiOrigin: string;
  readonly fetchImpl: typeof fetch;
  readonly now: () => number;
  readonly setTimer: (callback: () => void, delayMs: number) => GitHubPullRequestEventsTimer;
  readonly isOffline: () => boolean;
  readonly silenceTimeoutMs: number;
  readonly maxLineBytes: number;
  readonly maxEventBytes: number;
  readonly logInfo: (message: string, details?: Record<string, unknown>) => void;
  readonly logWarn: (message: string, details?: Record<string, unknown>) => void;
  readonly classifyRefusal: (
    status: number,
    headers: Pick<Headers, "get">,
    hostKey: string,
    resourceUrl: string,
  ) => GitHubPullRequestEventsFallbackReason | null;
  readonly setHostRefusalBackoff: (hostKey: string) => void;
}

export function isOfflineError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code =
    (error as { code?: unknown; cause?: { code?: unknown } }).code ??
    (error as { cause?: { code?: unknown } }).cause?.code;
  return code === OFFLINE_ERROR_CODE;
}

function apiHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  return {
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "Orvlet",
    Authorization: `Bearer ${token}`,
    ...extra,
  };
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) {
    const text = await response.text().catch(() => "");
    return Buffer.byteLength(text, "utf8") <= maxBytes ? text : null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

export async function deleteEventSubscription(
  ctx: StreamTransportContext,
  id: string,
  token: string,
): Promise<void> {
  if (ctx.isOffline()) return;
  const url = `${ctx.apiOrigin}/event-subscriptions/${encodeURIComponent(id)}`;
  if (!isPinnedEventsUrl(url, ctx.apiOrigin)) return;
  const controller = new AbortController();
  const timer = ctx.setTimer(() => controller.abort(), UNSUBSCRIBE_TIMEOUT_MS);
  try {
    const response = await ctx.fetchImpl(url, {
      method: "DELETE",
      redirect: "manual",
      headers: apiHeaders(token, { Accept: "application/vnd.github+json" }),
      signal: controller.signal,
    });
    await response.body?.cancel().catch(() => {});
  } catch {
    // Best-effort cleanup on unwatch/dispose; never throw.
  } finally {
    timer.cancel();
  }
}

export async function requestEventSubscription(
  ctx: StreamTransportContext,
  params: {
    token: string;
    hostKey: string;
    resourceUrl: string;
    meta: Record<string, unknown>;
    isStopped: () => boolean;
    onController: (controller: AbortController | null) => void;
  },
): Promise<
  | { ok: true; id: string; eventsUrl: string }
  | { ok: false; retryable: boolean; reason?: GitHubPullRequestEventsFallbackReason }
> {
  const url = `${ctx.apiOrigin}/event-subscriptions`;
  const controller = new AbortController();
  params.onController(controller);
  const timeout = ctx.setTimer(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await ctx.fetchImpl(url, {
      method: "POST",
      redirect: "manual",
      headers: apiHeaders(params.token, {
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      }),
      body: JSON.stringify({
        resource_url: params.resourceUrl,
        event_types: GITHUB_PULL_REQUEST_EVENT_TYPES,
      }),
      signal: controller.signal,
    });
    if (isRedirectResponse(response.status, response.type)) {
      await response.body?.cancel().catch(() => {});
      ctx.setHostRefusalBackoff(params.hostKey);
      ctx.logWarn("refused redirect on GitHub PR event subscription", {
        ...params.meta,
        status: response.status,
      });
      return { ok: false, retryable: false, reason: "redirect-refused" };
    }
    const refusal = ctx.classifyRefusal(
      response.status,
      response.headers,
      params.hostKey,
      params.resourceUrl,
    );
    if (refusal) {
      await response.body?.cancel().catch(() => {});
      ctx.logInfo("GitHub PR event subscription refused; falling back to polling", {
        ...params.meta,
        status: response.status,
        reason: refusal,
      });
      return { ok: false, retryable: false, reason: refusal };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, retryable: true };
    }
    const text = await readBoundedResponseText(response, SUBSCRIPTION_RESPONSE_MAX_BYTES);
    const payload = text ? parseSubscriptionPayload(text, ctx.apiOrigin) : null;
    if (!payload) {
      ctx.logWarn("rejected GitHub PR event subscription with invalid or off-origin events_url", params.meta);
      return { ok: false, retryable: false, reason: "origin-mismatch" };
    }
    return { ok: true, id: payload.id, eventsUrl: payload.eventsUrl };
  } catch (error) {
    if (params.isStopped()) return { ok: false, retryable: false };
    if (ctx.isOffline() || isOfflineError(error)) {
      return { ok: false, retryable: false, reason: "offline" };
    }
    return { ok: false, retryable: true };
  } finally {
    timeout.cancel();
    params.onController(null);
  }
}

export async function consumeSseEventStream(
  ctx: StreamTransportContext,
  params: {
    eventsUrl: string;
    token: string;
    hostKey: string;
    resourceUrl: string;
    meta: Record<string, unknown>;
    isStopped: () => boolean;
    onController: (controller: AbortController | null) => void;
    onEvent: (event: GitHubPullRequestEvent) => void;
  },
): Promise<{ outcome: StreamOutcome; eventsReceived: number; openedAt: number }> {
  const openedAt = ctx.now();
  let eventsReceived = 0;
  if (!isPinnedEventsUrl(params.eventsUrl, ctx.apiOrigin)) {
    return { outcome: { kind: "stop", reason: "origin-mismatch" }, eventsReceived, openedAt };
  }
  const controller = new AbortController();
  params.onController(controller);
  let watchdog: GitHubPullRequestEventsTimer | null = null;
  let streamEndOutcome: "renew" | "reconnect" | null = null;
  let silenceTriggered = false;

  const cancelWatchdog = () => {
    watchdog?.cancel();
    watchdog = null;
  };

  const armWatchdog = () => {
    cancelWatchdog();
    watchdog = ctx.setTimer(() => {
      silenceTriggered = true;
      controller.abort();
    }, ctx.silenceTimeoutMs);
  };

  try {
    armWatchdog();
    const response = await ctx.fetchImpl(params.eventsUrl, {
      method: "GET",
      redirect: "manual",
      headers: apiHeaders(params.token, {
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
      }),
      signal: controller.signal,
    });
    if (isRedirectResponse(response.status, response.type)) {
      await response.body?.cancel().catch(() => {});
      ctx.setHostRefusalBackoff(params.hostKey);
      ctx.logWarn("refused redirect on GitHub PR event stream", {
        ...params.meta,
        status: response.status,
      });
      return { outcome: { kind: "stop", reason: "redirect-refused" }, eventsReceived, openedAt };
    }
    const refusal = ctx.classifyRefusal(
      response.status,
      response.headers,
      params.hostKey,
      params.resourceUrl,
    );
    if (refusal) {
      await response.body?.cancel().catch(() => {});
      return { outcome: { kind: "stop", reason: refusal }, eventsReceived, openedAt };
    }
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel().catch(() => {});
      return { outcome: { kind: "reconnect" }, eventsReceived, openedAt };
    }

    const decoder = new TextDecoder();
    const parser = createSseFrameParser({
      maxLineBytes: ctx.maxLineBytes,
      maxEventBytes: ctx.maxEventBytes,
      onFrame(frame) {
        if (params.isStopped()) return;
        if (frame.event === "github.stream.end") {
          streamEndOutcome = parseStreamEndOutcome(frame.data);
          controller.abort();
          return;
        }
        eventsReceived += 1;
        params.onEvent({ type: frame.event, data: frame.data, receivedAt: ctx.now() });
      },
    });

    const reader = response.body.getReader();
    try {
      while (!params.isStopped() && streamEndOutcome === null) {
        const next = await reader.read();
        if (next.done) break;
        armWatchdog();
        parser.push(decoder.decode(next.value, { stream: true }));
      }
      if (!params.isStopped() && streamEndOutcome === null) {
        const trailing = decoder.decode();
        if (trailing) parser.push(trailing);
        parser.finish();
      }
    } finally {
      reader.releaseLock();
      await response.body.cancel().catch(() => {});
    }

    if (params.isStopped()) return { outcome: { kind: "stop" }, eventsReceived, openedAt };
    if (streamEndOutcome === "renew") return { outcome: { kind: "renew" }, eventsReceived, openedAt };
    return { outcome: { kind: "reconnect" }, eventsReceived, openedAt };
  } catch (error) {
    if (params.isStopped()) return { outcome: { kind: "stop" }, eventsReceived, openedAt };
    if (streamEndOutcome === "renew") return { outcome: { kind: "renew" }, eventsReceived, openedAt };
    if (streamEndOutcome === "reconnect") {
      return { outcome: { kind: "reconnect" }, eventsReceived, openedAt };
    }
    if (silenceTriggered) {
      ctx.logWarn("GitHub PR event stream silence watchdog elapsed", params.meta);
      return { outcome: { kind: "reconnect" }, eventsReceived, openedAt };
    }
    if (error instanceof SseBufferLimitError) {
      ctx.logWarn("GitHub PR event stream exceeded frame buffer limit", params.meta);
      return { outcome: { kind: "reconnect" }, eventsReceived, openedAt };
    }
    if (ctx.isOffline() || isOfflineError(error)) {
      return { outcome: { kind: "stop", reason: "offline" }, eventsReceived, openedAt };
    }
    return { outcome: { kind: "reconnect" }, eventsReceived, openedAt };
  } finally {
    cancelWatchdog();
    params.onController(null);
  }
}
