// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Bounded depth-0 WatchedSource primitive (specs/mcp-list-caching.md, specs/skill-catalog-idle-refresh.md):
// native fs.watch (depth-0, non-recursive) with a 1s shared bind-timeout circuit breaker, 2-error
// per-inode cutoff, explicit maxWatchers ceiling, trailing debounce coalescing, refcounted sharing,
// and structured local health diagnostics.

import { watch as fsWatch } from "node:fs";
import { stat as fsStat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { Logger } from "@orvlet/contracts";

export const WATCHED_SOURCE_DEBOUNCE_MS = 300;
export const WATCH_BIND_TIMEOUT_MS = 1_000;
export const DEFAULT_MAX_WATCHERS = 64;
const BIND_TIMED_OUT = "bind-timed-out";

export interface AnchorStats { dev: number | bigint; ino: number | bigint; isDirectory(): boolean; }
export interface AnchorWatcherHandle { ready: Promise<void>; close(): void; }
export type AnchorWatchFactory = (input: {
  anchor: string;
  signal: AbortSignal;
  onEvent: (eventPath: string) => void;
  onError: (error: unknown) => void;
}) => AnchorWatcherHandle;

export interface WatchedLoad {
  files: Set<string>;
  directories?: Set<string>;
  commit(): void;
}

export interface WatchedSourceHealth {
  active: boolean;
  degraded: boolean;
  circuitOpen: boolean;
  watchedCount: number;
  abandonedCount: number;
  maxWatchers: number;
  maxWatchersReached: boolean;
  errorCount: number;
  bindTimeoutCount: number;
}

export interface WatchedEntry<L extends WatchedLoad> {
  current(): L;
  listen(listener: () => void): () => void;
  flush(): Promise<void>;
  health(): WatchedSourceHealth;
  close(): void;
}

export interface WatchedEntryOptions<L extends WatchedLoad> {
  load(): Promise<L>;
  bounds: readonly string[];
  childName?(name: string): boolean;
  label: string;
  logger?: Logger;
  bindTimeoutMs?: number;
  debounceMs?: number;
  maxWatchers?: number;
  statFn?: (path: string) => Promise<AnchorStats | undefined>;
  watchFactory?: AnchorWatchFactory;
}

async function beforeDeadline<T>(deadline: number, start: () => Promise<T>): Promise<T | typeof BIND_TIMED_OUT> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return BIND_TIMED_OUT;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof BIND_TIMED_OUT>((res) => {
    timer = setTimeout(() => res(BIND_TIMED_OUT), remaining);
    timer.unref?.();
  });
  try {
    return await Promise.race([start(), expired]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function createNativeDepth0Watcher(input: Parameters<AnchorWatchFactory>[0]): AnchorWatcherHandle {
  let closed = false;
  let watcher: ReturnType<typeof fsWatch> | undefined;
  let readyResolve: (() => void) | undefined;
  const ready = new Promise<void>((res) => { readyResolve = res; });
  const finishReady = () => {
    const res = readyResolve;
    readyResolve = undefined;
    res?.();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    finishReady();
    try { watcher?.close(); } catch { /* closing failed native watcher is a no-op */ }
    watcher = undefined;
  };
  if (input.signal.aborted) {
    close();
    return { ready, close };
  }
  try {
    watcher = fsWatch(input.anchor, { persistent: false, recursive: false });
    watcher.on("change", (_eventType, filename) => {
      if (closed || input.signal.aborted) return;
      const name = typeof filename === "string" ? filename : Buffer.isBuffer(filename) ? filename.toString("utf8") : "";
      input.onEvent(name ? resolve(input.anchor, name) : input.anchor);
    });
    watcher.on("error", (error) => {
      if (closed) return;
      finishReady();
      input.onError(error);
    });
    queueMicrotask(finishReady);
  } catch (error) {
    queueMicrotask(() => {
      finishReady();
      if (!closed) input.onError(error);
    });
  }
  input.signal.addEventListener("abort", close, { once: true });
  return { ready, close };
}

function containsPath(parent: string, target: string): boolean {
  const child = relative(resolve(parent), resolve(target));
  return child === "" || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}

function normalizePathSet(paths: ReadonlySet<string> | undefined): Set<string> {
  const out = new Set<string>();
  if (paths) for (const p of paths) out.add(resolve(p));
  return out;
}

/** Creates a depth-0 watched source entry driven exclusively by full reloads of `options.load`. */
export async function createWatchedEntry<L extends WatchedLoad>(
  options: WatchedEntryOptions<L>,
): Promise<WatchedEntry<L>> {
  const initial = await options.load();
  initial.commit();
  let current = initial;
  let files = normalizePathSet(initial.files);
  let directories = normalizePathSet(initial.directories);
  const bounds = options.bounds.map((bound) => resolve(bound));
  const bindTimeoutMs = Math.max(1, options.bindTimeoutMs ?? WATCH_BIND_TIMEOUT_MS);
  const debounceMs = Math.max(0, options.debounceMs ?? WATCHED_SOURCE_DEBOUNCE_MS);
  const maxWatchers = Math.max(0, Math.floor(options.maxWatchers ?? DEFAULT_MAX_WATCHERS));
  const statFn = options.statFn ?? ((path: string) => fsStat(path).catch(() => undefined));
  const watchFactory = options.watchFactory ?? createNativeDepth0Watcher;

  let closed = false;
  let dirty = false;
  let draining: Promise<void> | undefined;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let maxWatchersReached = false;
  let maxWatchersWarned = false;
  let errorCount = 0;
  let bindTimeoutCount = 0;

  const listeners = new Set<() => void>();
  const watchers = new Map<string, { controller: AbortController; identity: string; stable: boolean }>();
  const failures = new Map<string, string>();
  const abandoned = new Map<string, string>();

  function relevant(eventPath: string): boolean {
    const normalized = resolve(eventPath);
    for (const file of files) if (containsPath(normalized, file)) return true;
    for (const directory of directories) {
      if (containsPath(normalized, directory)) return true;
      const child = relative(directory, normalized);
      if (containsPath(directory, normalized) && child !== "" && !child.includes(sep)) {
        return options.childName?.(basename(normalized)) ?? true;
      }
    }
    return false;
  }

  async function anchorOf(
    target: string,
    self: boolean,
    statAnchor: (anchor: string) => Promise<AnchorStats | undefined | typeof BIND_TIMED_OUT>,
  ): Promise<{ anchor: string; info: AnchorStats } | undefined> {
    const bound = bounds.filter((c) => containsPath(c, target)).sort((a, b) => a.length - b.length)[0];
    for (let anchor = self ? target : dirname(target); ; anchor = dirname(anchor)) {
      if (abandoned.get(anchor) === BIND_TIMED_OUT) return undefined;
      const info = await statAnchor(anchor);
      if (info === BIND_TIMED_OUT) return undefined;
      if (info?.isDirectory()) return { anchor, info };
      if (!bound || anchor === bound || !containsPath(bound, anchor) || dirname(anchor) === anchor) {
        return undefined;
      }
    }
  }

  function tripTimedOut(anchor: string, identity: string, started: number): void {
    if (closed) return;
    abandoned.set(anchor, identity);
    bindTimeoutCount += 1;
    options.logger?.warn(`${options.label} watcher bind timed out`, {
      path: anchor,
      elapsedMs: Date.now() - started,
    });
  }

  async function bind(): Promise<boolean> {
    const started = Date.now();
    const deadline = started + bindTimeoutMs;
    const statted = new Map<string, Promise<AnchorStats | undefined | typeof BIND_TIMED_OUT>>();
    const kept = new Set<string>();

    const statAnchor = (anchor: string) => {
      let pending = statted.get(anchor);
      if (!pending && Date.now() >= deadline && watchers.has(anchor)) {
        kept.add(anchor);
        pending = Promise.resolve(BIND_TIMED_OUT);
        statted.set(anchor, pending);
      }
      if (!pending) {
        pending = beforeDeadline(deadline, () => statFn(anchor).catch(() => undefined)).then((info) => {
          if (info === BIND_TIMED_OUT) tripTimedOut(anchor, BIND_TIMED_OUT, started);
          return info;
        });
        statted.set(anchor, pending);
      }
      return pending;
    };

    const wanted = new Map<string, string>();
    const targets: Array<readonly [string, boolean]> = [
      ...[...files].map((f) => [f, false] as const),
      ...[...directories].map((d) => [d, true] as const),
    ];
    for (const [target, self] of targets) {
      const found = await anchorOf(target, self, statAnchor);
      if (found) wanted.set(found.anchor, `${String(found.info.dev)}:${String(found.info.ino)}`);
    }
    for (const [anchor, inodeIdentity] of wanted) {
      const coveredFiles = [...files].filter((f) => containsPath(anchor, f)).sort();
      const watchedDirs = [...directories].filter((d) => containsPath(anchor, d)).sort();
      wanted.set(
        anchor,
        `${inodeIdentity}:${JSON.stringify(coveredFiles)}${watchedDirs.length ? `:${JSON.stringify(watchedDirs)}` : ""}`,
      );
    }

    for (const [anchorPath, rec] of watchers) {
      if (kept.has(anchorPath)) continue;
      if (wanted.get(anchorPath) !== rec.identity) {
        rec.controller.abort();
        watchers.delete(anchorPath);
      }
    }

    let changed = false;
    maxWatchersReached = false;
    for (const [anchor, identity] of wanted) {
      if (closed) return changed;
      if (watchers.has(anchor) || abandoned.get(anchor) === identity) continue;
      if (watchers.size >= maxWatchers) {
        maxWatchersReached = true;
        if (!maxWatchersWarned) {
          maxWatchersWarned = true;
          options.logger?.warn(`${options.label} watcher limit reached`, { maxWatchers, path: anchor, watchedCount: watchers.size });
        }
        continue;
      }
      if (Date.now() >= deadline) {
        tripTimedOut(anchor, identity, started);
        continue;
      }

      options.logger?.debug(`${options.label} watcher bound`, { anchor, identity });
      const controller = new AbortController();
      const record = { controller, identity, stable: false };
      watchers.set(anchor, record);

      let failed = false;
      let bound = false;
      let settledResolve: (() => void) | undefined;
      const settled = new Promise<void>((res) => { settledResolve = res; });
      const finishSettled = () => { const res = settledResolve; settledResolve = undefined; res?.(); };

      const handleError = (error: unknown): void => {
        const active = !controller.signal.aborted;
        failed = true;
        if (watchers.get(anchor)?.controller === controller) watchers.delete(anchor);
        controller.abort();
        finishSettled();
        if (!active) return;
        errorCount += 1;
        if (failures.get(anchor) === identity) {
          abandoned.set(anchor, identity);
          options.logger?.warn(`${options.label} watcher stopped after repeated failures`, { path: anchor, error: String(error) });
          return;
        }
        failures.set(anchor, identity);
        options.logger?.warn(`${options.label} watcher failed`, { path: anchor, error: String(error) });
        if (bound) schedule();
      };

      const handle = watchFactory({
        anchor,
        signal: controller.signal,
        onEvent: (eventPath) => {
          if (controller.signal.aborted || !relevant(eventPath)) return;
          if (record.stable) failures.delete(anchor);
          scheduleAfterQuiet();
        },
        onError: handleError,
      });

      controller.signal.addEventListener("abort", () => { handle.close(); finishSettled(); }, { once: true });
      void handle.ready.then(() => { if (!failed && !controller.signal.aborted) bound = true; finishSettled(); }, handleError);

      if ((await beforeDeadline(deadline, () => settled)) === BIND_TIMED_OUT) {
        if (watchers.get(anchor) === record) watchers.delete(anchor);
        controller.abort();
        tripTimedOut(anchor, identity, started);
        continue;
      }
      changed ||= !failed;
    }
    return changed;
  }

  function scheduleAfterQuiet(): void {
    if (closed) return;
    if (quietTimer !== undefined) clearTimeout(quietTimer);
    quietTimer = setTimeout(() => { quietTimer = undefined; schedule(); }, debounceMs);
    quietTimer.unref?.();
  }

  function schedule(): void {
    if (closed) return;
    dirty = true;
    draining ??= (async () => {
      while (dirty && !closed) {
        dirty = false;
        try {
          const loaded = await options.load();
          files = normalizePathSet(loaded.files);
          directories = normalizePathSet(loaded.directories);
          if (closed) continue;
          if (await bind()) dirty = true;
          if (closed || dirty) continue;
          loaded.commit();
          current = loaded;
          for (const rec of watchers.values()) rec.stable = true;
          for (const listener of Array.from(listeners)) {
            try { listener(); } catch (error) {
              options.logger?.warn(`${options.label} view refresh failed`, { error: String(error) });
            }
          }
        } catch (error) {
          options.logger?.warn(`${options.label} refresh failed`, { error: String(error) });
        }
      }
    })().finally(() => {
      draining = undefined;
      if (dirty && !closed) schedule();
    });
  }

  async function flush(): Promise<void> {
    if (closed) return;
    if (quietTimer !== undefined) clearTimeout(quietTimer);
    quietTimer = undefined;
    schedule();
    while (draining) await draining;
  }

  if (await bind()) await flush();
  else for (const rec of watchers.values()) rec.stable = true;

  return {
    current: () => current,
    listen(listener) {
      if (closed) return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    flush,
    health(): WatchedSourceHealth {
      const circuitOpen = abandoned.size > 0;
      return {
        active: !closed && watchers.size > 0,
        degraded: !closed && (circuitOpen || maxWatchersReached),
        circuitOpen,
        watchedCount: watchers.size,
        abandonedCount: abandoned.size,
        maxWatchers,
        maxWatchersReached,
        errorCount,
        bindTimeoutCount,
      };
    },
    close() {
      if (closed) return;
      closed = true;
      if (quietTimer !== undefined) clearTimeout(quietTimer);
      quietTimer = undefined;
      for (const rec of watchers.values()) rec.controller.abort();
      watchers.clear();
      listeners.clear();
    },
  };
}
