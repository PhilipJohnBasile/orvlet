// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Event-driven GitHub Pull-Request Watch SSE client (specs/pull-request-watch.md):
// manages per-host/per-PR refusal backoffs, reconnect loops, and clean subscription lifecycles.
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  GITHUB_API_ORIGIN,
  GITHUB_SSE_HEALTHY_AFTER_MS,
  GITHUB_SSE_LIMIT_BACKOFF_MS,
  GITHUB_SSE_MAX_EVENT_BYTES,
  GITHUB_SSE_MAX_LINE_BYTES,
  GITHUB_SSE_MAX_RECONNECT_BACKOFF_MS,
  GITHUB_SSE_MAX_RECONNECT_FAILURES,
  GITHUB_SSE_REFUSED_BACKOFF_MS,
  GITHUB_SSE_SILENCE_TIMEOUT_MS,
  isAllowedApiOrigin,
  normalizeGitHubHost,
  parseRateLimitBackoffMs,
} from "./githubPullRequestEventsParser.js";
import {
  consumeSseEventStream,
  deleteEventSubscription,
  requestEventSubscription,
  type GitHubPullRequestEvent,
  type GitHubPullRequestEventsFallbackReason,
  type GitHubPullRequestEventsTimer,
  type StreamTransportContext,
} from "./githubPullRequestEventsStream.js";

export * from "./githubPullRequestEventsParser.js";
export type {
  GitHubPullRequestEvent,
  GitHubPullRequestEventsFallbackReason,
  GitHubPullRequestEventsTimer,
} from "./githubPullRequestEventsStream.js";

const defaultLogger = createServiceLogger("pr-watch-events");

export interface GitHubPullRequestEventsTarget {
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

export interface GitHubPullRequestEventsOptions {
  fetch?: typeof fetch;
  /** Strictly `https://api.github.com` in production; loopback `http://127.0.0.1:<port>` for tests. */
  apiOrigin?: string;
  now?: () => number;
  random?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => GitHubPullRequestEventsTimer;
  isOffline?: () => boolean;
  silenceTimeoutMs?: number;
  healthyAfterMs?: number;
  refusedBackoffMs?: number;
  limitBackoffMs?: number;
  maxReconnectFailures?: number;
  maxReconnectBackoffMs?: number;
  maxLineBytes?: number;
  maxEventBytes?: number;
  logger?: {
    info(message: string, details?: Record<string, unknown>): void;
    warn(message: string, details?: Record<string, unknown>): void;
  };
}

export interface GitHubPullRequestEventsSubscription {
  stop(): void;
  readonly done: Promise<void>;
}

export interface GitHubPullRequestEventsClient {
  subscribe(
    target: GitHubPullRequestEventsTarget,
    handlers: {
      readToken: (host: string) => Promise<string | null>;
      onEvent: (event: GitHubPullRequestEvent) => void;
      onFallback?: (reason: GitHubPullRequestEventsFallbackReason) => void;
    },
  ): GitHubPullRequestEventsSubscription;
  getBackoffUntil(key: string): number;
  clearBackoffs(): void;
}

function defaultTimer(callback: () => void, delayMs: number): GitHubPullRequestEventsTimer {
  const handle = setTimeout(callback, delayMs);
  handle.unref?.();
  return { cancel: () => clearTimeout(handle) };
}

export function createGitHubPullRequestEventsClient(
  options: GitHubPullRequestEventsOptions = {},
): GitHubPullRequestEventsClient {
  const apiOrigin = options.apiOrigin ?? GITHUB_API_ORIGIN;
  if (!isAllowedApiOrigin(apiOrigin)) {
    throw new Error("GitHub pull request event subscriptions require origin https://api.github.com.");
  }
  const fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const now = options.now ?? (() => Date.now());
  const random = options.random ?? (() => Math.random());
  const setTimer = options.setTimer ?? defaultTimer;
  const isOffline = options.isOffline ?? (() => currentOfflineModeState()?.isOffline() === true);
  const healthyAfterMs = options.healthyAfterMs ?? GITHUB_SSE_HEALTHY_AFTER_MS;
  const refusedBackoffMs = options.refusedBackoffMs ?? GITHUB_SSE_REFUSED_BACKOFF_MS;
  const limitBackoffMs = options.limitBackoffMs ?? GITHUB_SSE_LIMIT_BACKOFF_MS;
  const maxReconnectFailures = options.maxReconnectFailures ?? GITHUB_SSE_MAX_RECONNECT_FAILURES;
  const maxReconnectBackoffMs = options.maxReconnectBackoffMs ?? GITHUB_SSE_MAX_RECONNECT_BACKOFF_MS;

  /** Keyed by host ("github.com") for account/rate refusals and by PR resource URL for 404/410. */
  const backoffUntil = new Map<string, number>();

  const setBackoff = (key: string, durationMs: number): void => {
    const until = now() + durationMs;
    if (until > (backoffUntil.get(key) ?? 0)) backoffUntil.set(key, until);
  };

  const classifyRefusal = (
    status: number,
    headers: Pick<Headers, "get">,
    hostKey: string,
    resourceUrl: string,
  ): GitHubPullRequestEventsFallbackReason | null => {
    if (status === 401 || status === 403) {
      setBackoff(hostKey, refusedBackoffMs);
      return "refused";
    }
    if (status === 404 || status === 410) {
      setBackoff(resourceUrl, refusedBackoffMs);
      return "not-found";
    }
    if (status === 422) {
      setBackoff(hostKey, limitBackoffMs);
      return "limit-reached";
    }
    if (status === 429) {
      setBackoff(hostKey, parseRateLimitBackoffMs(headers, now()));
      return "rate-limited";
    }
    return null;
  };

  const ctx: StreamTransportContext = {
    apiOrigin,
    fetchImpl,
    now,
    setTimer,
    isOffline,
    silenceTimeoutMs: options.silenceTimeoutMs ?? GITHUB_SSE_SILENCE_TIMEOUT_MS,
    maxLineBytes: options.maxLineBytes ?? GITHUB_SSE_MAX_LINE_BYTES,
    maxEventBytes: options.maxEventBytes ?? GITHUB_SSE_MAX_EVENT_BYTES,
    logInfo: (message, details) =>
      options.logger ? options.logger.info(message, details) : defaultLogger.info(undefined, message, details),
    logWarn: (message, details) =>
      options.logger ? options.logger.warn(message, details) : defaultLogger.warn(undefined, message, details),
    classifyRefusal,
    setHostRefusalBackoff: (hostKey) => setBackoff(hostKey, refusedBackoffMs),
  };

  return {
    getBackoffUntil: (key) => backoffUntil.get(key) ?? 0,
    clearBackoffs: () => backoffUntil.clear(),

    subscribe(target, handlers): GitHubPullRequestEventsSubscription {
      const normalizedHost = normalizeGitHubHost(target.host);
      const resourceUrl = `https://github.com/${target.owner}/${target.repo}/pull/${target.number}`;
      const meta = { host: normalizedHost, owner: target.owner, repo: target.repo, number: target.number };

      if (normalizedHost !== "github.com") {
        handlers.onFallback?.("unsupported-host");
        return { stop() {}, done: Promise.resolve() };
      }
      if (isOffline()) {
        handlers.onFallback?.("offline");
        return { stop() {}, done: Promise.resolve() };
      }
      if (Math.max(backoffUntil.get(normalizedHost) ?? 0, backoffUntil.get(resourceUrl) ?? 0) > now()) {
        handlers.onFallback?.("backoff");
        return { stop() {}, done: Promise.resolve() };
      }

      let stopped = false;
      let activeController: AbortController | null = null;
      let sleepTimer: GitHubPullRequestEventsTimer | null = null;
      let wakeSleep: (() => void) | null = null;
      let activeSubscription: { id: string; token: string } | null = null;

      const sleepBackoff = (failures: number): Promise<void> =>
        new Promise((resolve) => {
          if (stopped || isOffline()) {
            resolve();
            return;
          }
          const baseMs = Math.min(maxReconnectBackoffMs, 1_000 * 2 ** Math.max(0, failures - 1));
          const delayMs = Math.max(1, Math.round(baseMs * (0.5 + random() / 2)));
          wakeSleep = () => {
            sleepTimer?.cancel();
            sleepTimer = null;
            wakeSleep = null;
            resolve();
          };
          sleepTimer = setTimer(() => {
            sleepTimer = null;
            wakeSleep = null;
            resolve();
          }, delayMs);
        });

      const run = async (): Promise<void> => {
        let failures = 0;
        let current: { id: string; eventsUrl: string; token: string } | null = null;
        try {
          while (!stopped) {
            if (isOffline()) {
              handlers.onFallback?.("offline");
              return;
            }
            if (Math.max(backoffUntil.get(normalizedHost) ?? 0, backoffUntil.get(resourceUrl) ?? 0) > now()) {
              handlers.onFallback?.("backoff");
              return;
            }
            const token = await handlers.readToken(normalizedHost).catch(() => null);
            if (stopped) return;
            if (!token) {
              handlers.onFallback?.("no-token");
              return;
            }
            if (!current) {
              const created = await requestEventSubscription(ctx, {
                token,
                hostKey: normalizedHost,
                resourceUrl,
                meta,
                isStopped: () => stopped,
                onController: (c) => {
                  activeController = c;
                },
              });
              if (stopped) return;
              if (!created.ok) {
                if (!created.retryable) {
                  if (created.reason) handlers.onFallback?.(created.reason);
                  return;
                }
                failures += 1;
                if (failures >= maxReconnectFailures) {
                  handlers.onFallback?.("max-failures");
                  return;
                }
                await sleepBackoff(failures);
                continue;
              }
              current = { id: created.id, eventsUrl: created.eventsUrl, token };
              activeSubscription = { id: created.id, token };
            }

            const { outcome, eventsReceived, openedAt } = await consumeSseEventStream(ctx, {
              eventsUrl: current.eventsUrl,
              token,
              hostKey: normalizedHost,
              resourceUrl,
              meta,
              isStopped: () => stopped,
              onController: (c) => {
                activeController = c;
              },
              onEvent: handlers.onEvent,
            });
            if (stopped) return;
            const healthy = eventsReceived > 0 || now() - openedAt >= healthyAfterMs;
            failures = healthy ? 0 : failures + 1;

            if (outcome.kind === "stop") {
              if (outcome.reason) handlers.onFallback?.(outcome.reason);
              return;
            }
            if (outcome.kind === "renew") {
              const expired = current;
              current = null;
              activeSubscription = null;
              await deleteEventSubscription(ctx, expired.id, expired.token);
              if (stopped || isOffline()) return;
              await sleepBackoff(1);
              continue;
            }
            if (failures >= maxReconnectFailures) {
              handlers.onFallback?.("max-failures");
              return;
            }
            await sleepBackoff(failures);
          }
        } finally {
          sleepTimer?.cancel();
          sleepTimer = null;
          wakeSleep = null;
          const cleanup = activeSubscription;
          activeSubscription = null;
          if (cleanup) await deleteEventSubscription(ctx, cleanup.id, cleanup.token);
        }
      };

      const done = run();
      return {
        stop() {
          if (stopped) return;
          stopped = true;
          wakeSleep?.();
          activeController?.abort();
        },
        done,
      };
    },
  };
}
