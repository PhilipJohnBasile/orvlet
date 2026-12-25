// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Bridges PullRequestWatchService watch lifecycles to GitHub SSE event subscriptions
// with debounced immediate wakeups and automatic cleanup on unwatch, pause, lease loss, or offline.
import type { PullRequestWatchRecord } from "@orvlet/shared";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import {
  createGitHubPullRequestEventsClient,
  normalizeGitHubHost,
  type GitHubPullRequestEventsClient,
  type GitHubPullRequestEventsSubscription,
  type GitHubPullRequestEventsTimer,
} from "../git/githubPullRequestEvents.js";

const DEFAULT_EVENT_DEBOUNCE_MS = 500;

export interface PullRequestWatchEventBridgeOptions {
  readToken?: (host: string) => Promise<string | null>;
  client?: GitHubPullRequestEventsClient;
  debounceMs?: number;
  setTimer?: (callback: () => void, delayMs: number) => GitHubPullRequestEventsTimer;
  onWakeWatch: (watchId: string) => void;
  logger?: {
    info(message: string, details?: Record<string, unknown>): void;
    warn(message: string, details?: Record<string, unknown>): void;
  };
}

export interface PullRequestWatchEventBridge {
  sync(watches: readonly PullRequestWatchRecord[], isOwned: (record: PullRequestWatchRecord) => boolean): void;
  stopWatch(watchId: string): void;
  dispose(): void;
}

interface ActiveSubscriptionEntry {
  key: string;
  subscription: GitHubPullRequestEventsSubscription;
}

function defaultTimer(callback: () => void, delayMs: number): GitHubPullRequestEventsTimer {
  const handle = setTimeout(callback, delayMs);
  handle.unref?.();
  return { cancel: () => clearTimeout(handle) };
}

function targetKey(record: PullRequestWatchRecord): string {
  return `${normalizeGitHubHost(record.repository.host)}/${record.repository.owner}/${record.repository.repo}#${record.number}`;
}

export function createPullRequestWatchEventBridge(
  options: PullRequestWatchEventBridgeOptions,
): PullRequestWatchEventBridge {
  const readToken = options.readToken;
  const debounceMs = options.debounceMs ?? DEFAULT_EVENT_DEBOUNCE_MS;
  const setTimer = options.setTimer ?? defaultTimer;
  const client =
    options.client ??
    createGitHubPullRequestEventsClient({
      ...(options.logger ? { logger: options.logger } : {}),
    });

  const active = new Map<string, ActiveSubscriptionEntry>();
  const debounceTimers = new Map<string, GitHubPullRequestEventsTimer>();
  let disposed = false;

  const stopWatch = (watchId: string) => {
    debounceTimers.get(watchId)?.cancel();
    debounceTimers.delete(watchId);
    const existing = active.get(watchId);
    if (!existing) return;
    active.delete(watchId);
    existing.subscription.stop();
  };

  const stopAll = () => {
    for (const watchId of [...debounceTimers.keys()]) {
      debounceTimers.get(watchId)?.cancel();
      debounceTimers.delete(watchId);
    }
    for (const watchId of [...active.keys()]) {
      const entry = active.get(watchId);
      active.delete(watchId);
      entry?.subscription.stop();
    }
  };

  const unsubscribeOffline =
    options.client === undefined
      ? currentOfflineModeState()?.onChange((offline) => {
          if (offline) stopAll();
        })
      : undefined;

  const scheduleWake = (watchId: string) => {
    if (disposed || !active.has(watchId)) return;
    if (debounceTimers.has(watchId)) return;
    if (debounceMs <= 0) {
      options.onWakeWatch(watchId);
      return;
    }
    const timer = setTimer(() => {
      debounceTimers.delete(watchId);
      if (!disposed) options.onWakeWatch(watchId);
    }, debounceMs);
    debounceTimers.set(watchId, timer);
  };

  return {
    sync(watches, isOwned) {
      if (disposed || !readToken) return;
      const desired = new Map<string, PullRequestWatchRecord>();
      for (const watch of watches) {
        if (watch.paused) continue;
        if (!isOwned(watch)) continue;
        if (normalizeGitHubHost(watch.repository.host) !== "github.com") continue;
        desired.set(watch.watchId, watch);
      }

      for (const watchId of [...active.keys()]) {
        const nextWatch = desired.get(watchId);
        if (!nextWatch || active.get(watchId)?.key !== targetKey(nextWatch)) {
          stopWatch(watchId);
        }
      }

      for (const [watchId, watch] of desired) {
        if (active.has(watchId)) continue;
        const key = targetKey(watch);
        const subscription = client.subscribe(
          {
            host: watch.repository.host,
            owner: watch.repository.owner,
            repo: watch.repository.repo,
            number: watch.number,
          },
          {
            readToken,
            onEvent: () => scheduleWake(watchId),
          },
        );
        const entry: ActiveSubscriptionEntry = { key, subscription };
        active.set(watchId, entry);
        void subscription.done.finally(() => {
          if (active.get(watchId) === entry) active.delete(watchId);
        });
      }
    },

    stopWatch,

    dispose() {
      disposed = true;
      unsubscribeOffline?.();
      stopAll();
    },
  };
}
