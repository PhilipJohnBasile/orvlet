/**
 * Chronicle capture loop (specs/chronicle-screen-memory.md). Main owns it: one capture at a time,
 * text only, never a permission prompt, paused while the Mac is locked or asleep. Retention is
 * enforced whether Chronicle is on or off. The capture source and the text recognizer are injected,
 * so tests use fakes and the app uses the screenshot-only Computer Use helper.
 */
import { randomUUID } from "node:crypto";
import {
  chronicleSkipReason,
  prepareChronicleText,
  type ChronicleSettings,
  type ChronicleStatus,
} from "@orvlet/shared/chronicle";
import {
  appendChronicleEntry,
  deleteChronicleStore,
  pruneChronicleStore,
  writeChroniclePolicy,
} from "@orvlet/shared/chronicle-node";

export type ChronicleCapture =
  | { ok: true; app: string; bundleId?: string; windowTitle?: string; mimeType: string; data: string }
  | { ok: false; code: string };

export type ChronicleTickResult = "stored" | "skipped" | "off" | "paused" | "permission-missing" | "busy";

/** Retention runs this often, on or off. */
export const CHRONICLE_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export interface ChronicleServiceOptions {
  /** The store folder; a function so a changed data folder applies to the next capture. */
  storeDir: string | (() => string);
  /** The frontmost window of another app; Orvlet and forbidden apps come back as failures. */
  capture(): Promise<ChronicleCapture>;
  recognizeText(image: { mimeType: string; data: string }): Promise<string>;
  onStatus?(status: ChronicleStatus): void;
  now?: () => number;
  /** Timer seam for tests. */
  schedule?: (callback: () => void, delayMs: number) => { cancel(): void };
  /** Appends one entry to the store (tests hold a write open to race Delete against it). */
  appendEntry?: typeof appendChronicleEntry;
  logger?: { warn(message: string): void; info?(message: string): void };
}

export interface ChronicleService {
  applySettings(settings: ChronicleSettings): void;
  /** Locked screen or sleep: nothing is captured while any reason holds. */
  setPaused(reason: "locked" | "asleep", paused: boolean): void;
  /** Runs one capture now (tests and the first tick). */
  tick(): Promise<ChronicleTickResult>;
  /** Deletes day files older than the retention (runs hourly on its own). */
  prune(): Promise<void>;
  status(): ChronicleStatus;
  deleteAll(): Promise<void>;
  dispose(): void;
}

export function createChronicleService(options: ChronicleServiceOptions): ChronicleService {
  const now = options.now ?? Date.now;
  const storeDir = () => (typeof options.storeDir === "function" ? options.storeDir() : options.storeDir);
  const schedule =
    options.schedule ??
    ((callback: () => void, delayMs: number) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return { cancel: () => clearTimeout(timer) };
    });
  let settings: ChronicleSettings = { enabled: false, intervalSeconds: 60, retentionDays: 7, excludedApps: [], recordBrowsers: false };
  let timer: { cancel(): void } | null = null;
  let pruneTimer: { cancel(): void } | null = null;
  let running = false;
  // Bumped whenever a capture in flight must not store: settings change, delete, pause, dispose.
  let generation = 0;
  // Bumped only by Delete: an entry written while paused still counts, one written before a Delete does not.
  let deletions = 0;
  let disposed = false;
  let status: ChronicleStatus = { state: "off" };
  let lastCaptureAt: number | undefined;
  let entriesToday = 0;
  const paused = new Set<"locked" | "asleep">();
  const lastTextByWindow = new Map<string, string>();

  const publish = (next: ChronicleStatus) => {
    status = next;
    options.onStatus?.(next);
  };
  // A capture finishing after Chronicle was turned off or the service disposed must not show "on".
  const publishFromCapture = (next: ChronicleStatus) => {
    if (settings.enabled && !disposed) publish(next);
  };
  const onStatus = (): ChronicleStatus => ({ state: "on", entriesToday, ...(lastCaptureAt ? { lastCaptureAt } : {}) });

  // Every write to the folder (an entry, retention, the policy file, Delete) runs on this one
  // serial chain, so Delete never races a write in progress (specs/chronicle-screen-memory.md).
  let writes: Promise<void> = Promise.resolve();
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const run = writes.then(task);
    writes = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  function prune(): Promise<void> {
    const warn = (error: unknown) =>
      options.logger?.warn(`[chronicle] retention failed: ${error instanceof Error ? error.message : String(error)}`);
    return serial(async () => {
      await writeChroniclePolicy(storeDir(), { retentionDays: settings.retentionDays }).catch(warn);
      await pruneChronicleStore(storeDir(), settings.retentionDays, now()).catch(warn);
    });
  }
  // After dispose() nothing is scheduled or published again (specs/chronicle-screen-memory.md).
  const schedulePrune = () => {
    pruneTimer?.cancel();
    pruneTimer = null;
    if (disposed) return;
    pruneTimer = schedule(() => {
      void prune().finally(schedulePrune);
    }, CHRONICLE_PRUNE_INTERVAL_MS);
  };

  const scheduleNext = () => {
    timer?.cancel();
    timer = null;
    if (disposed || !settings.enabled) return;
    const current = generation;
    timer = schedule(() => {
      if (current !== generation) return;
      void tick().finally(() => {
        if (current === generation) scheduleNext();
      });
    }, settings.intervalSeconds * 1000);
  };

  async function tick(): Promise<ChronicleTickResult> {
    if (disposed || !settings.enabled) return "off";
    if (paused.size > 0) return "paused";
    if (running) return "busy";
    running = true;
    const current = generation;
    const deletionsAtStart = deletions;
    const stale = () => current !== generation || !settings.enabled || paused.size > 0;
    try {
      // The capture preflights Screen Recording (never a prompt) and reports it missing.
      const captured = await options.capture();
      if (!captured.ok && captured.code === "screen_recording_permission_missing") {
        publishFromCapture({ state: "permission-missing" });
        return "permission-missing";
      }
      if (stale()) return "off";
      if (!captured.ok) {
        publishFromCapture(onStatus());
        return "skipped";
      }
      if (chronicleSkipReason(captured, settings)) return "skipped";
      const raw = await options.recognizeText({ mimeType: captured.mimeType, data: captured.data });
      if (stale()) return "off";
      const text = prepareChronicleText(raw);
      if (!text) return "skipped";
      const windowKey = `${captured.bundleId ?? captured.app}\u0000${captured.windowTitle ?? ""}`;
      if (lastTextByWindow.get(windowKey) === text) return "skipped";
      lastTextByWindow.set(windowKey, text);
      if (lastTextByWindow.size > 200) lastTextByWindow.delete(lastTextByWindow.keys().next().value!);
      const capturedAt = now();
      const stored = await serial(async () => {
        // Checked again inside the chain: a Delete queued before this write wins.
        if (stale()) return false;
        await (options.appendEntry ?? appendChronicleEntry)(storeDir(), {
          id: randomUUID(),
          capturedAt,
          app: captured.app,
          ...(captured.bundleId ? { bundleId: captured.bundleId } : {}),
          ...(captured.windowTitle ? { windowTitle: captured.windowTitle } : {}),
          text,
        });
        await pruneChronicleStore(storeDir(), settings.retentionDays, capturedAt);
        return true;
      });
      if (!stored) return "off";
      // A Delete requested while this entry was written removes it: do not count it. A pause or a
      // settings change that came during the write does not undo it: the entry is stored.
      if (deletions !== deletionsAtStart) return "off";
      lastCaptureAt = capturedAt;
      entriesToday += 1;
      publishFromCapture(onStatus());
      return "stored";
    } catch (error) {
      options.logger?.warn(`[chronicle] capture failed: ${error instanceof Error ? error.message : String(error)}`);
      return "skipped";
    } finally {
      running = false;
    }
  }

  return {
    applySettings(next) {
      if (disposed) return;
      const wasEnabled = settings.enabled;
      settings = { ...next, excludedApps: [...next.excludedApps] };
      generation += 1;
      // Retention applies whatever the switch says.
      void prune();
      schedulePrune();
      if (!settings.enabled) {
        timer?.cancel();
        timer = null;
        lastTextByWindow.clear();
        publish({ state: "off" });
        return;
      }
      if (!wasEnabled) publish(onStatus());
      scheduleNext();
    },
    setPaused(reason, value) {
      const before = paused.size;
      if (value) paused.add(reason);
      else paused.delete(reason);
      if (paused.size > 0 && before === 0) generation += 1;
      if (paused.size === 0 && before > 0 && settings.enabled) {
        generation += 1;
        scheduleNext();
      }
    },
    tick,
    prune,
    status: () => status,
    async deleteAll() {
      generation += 1;
      deletions += 1;
      lastTextByWindow.clear();
      entriesToday = 0;
      // After any write already on the chain; writes queued later see the new generation.
      await serial(() => deleteChronicleStore(storeDir()));
      // The status shows the reset at once, whatever the switch says.
      entriesToday = 0;
      lastCaptureAt = undefined;
      if (disposed) return;
      publish(settings.enabled ? onStatus() : { state: "off" });
      if (settings.enabled) scheduleNext();
    },
    dispose() {
      disposed = true;
      generation += 1;
      timer?.cancel();
      pruneTimer?.cancel();
      timer = null;
      pruneTimer = null;
    },
  };
}
