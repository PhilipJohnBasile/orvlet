/**
 * Samples the app in front for the activity timeline (row 1829). It runs only while the timeline is
 * recording with at least one app included, never samples while the screen is locked, never reports
 * Orvlet itself or an app Computer Use never touches (password managers, Keychain Access), and the
 * service records it only if the user included that app. It reads the app and window title through
 * the Computer Use helper's window list; no permission is needed and nothing is captured.
 */
import type { ActivityTimelineService } from "./activityTimelineService.js";

export interface FrontApp {
  pid: number;
  name: string;
  bundleId?: string;
  windowTitle?: string;
}

export const ACTIVITY_SAMPLE_INTERVAL_MS = 5_000;

export function createActivityTimelineSampler(options: {
  service: ActivityTimelineService;
  readFrontmost(): Promise<FrontApp | null>;
  hostPids: readonly number[];
  /** Apps Computer Use never touches (password managers, Keychain Access, the login window). */
  isForbidden(app: FrontApp): boolean;
  isScreenLocked(): boolean;
  /** True while at least one Orvlet window is open; omitted assumes windows are open. */
  hasOpenWindows?: () => boolean;
  /** True while the system is suspended; omitted uses `setSuspended`. */
  isSuspended?: () => boolean;
  intervalMs?: number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}): {
  start(): void;
  stop(): void;
  sync(): void;
  setSuspended(suspended: boolean): void;
  isRunning(): boolean;
  tick(): Promise<void>;
} {
  const setTimer = options.setTimer ?? ((callback, ms) => {
    const timer = setInterval(callback, ms);
    timer.unref?.();
    return timer;
  });
  const clearTimer = options.clearTimer ?? ((timer) => clearInterval(timer as ReturnType<typeof setInterval>));
  let timer: unknown;
  let started = false;
  let suspended = false;
  let reading = false;
  let unsubscribe: (() => void) | undefined;

  const canSample = (): boolean => {
    if (suspended || options.isSuspended?.()) return false;
    if (options.hasOpenWindows && !options.hasOpenWindows()) return false;
    if (options.isScreenLocked()) return false;
    const state = options.service.state();
    return state.recording && state.policy.includedApps.length > 0;
  };

  const disarm = (): void => {
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
  };

  const sync = (): void => {
    if (started && canSample()) {
      if (timer === undefined) {
        timer = setTimer(() => void tick(), options.intervalMs ?? ACTIVITY_SAMPLE_INTERVAL_MS);
      }
    } else {
      disarm();
    }
  };

  const tick = async (): Promise<void> => {
    if (!canSample()) {
      if (started) disarm();
      return;
    }
    if (reading) return;
    reading = true;
    try {
      const app = await options.readFrontmost();
      if (!app || options.hostPids.includes(app.pid)) return;
      if (options.isForbidden(app)) return;
      options.service.observeApp({ name: app.name, ...(app.bundleId ? { bundleId: app.bundleId } : {}), ...(app.windowTitle ? { windowTitle: app.windowTitle } : {}) });
    } catch {
      // An unreadable app is simply not recorded.
    } finally {
      reading = false;
      if (started && !canSample()) disarm();
    }
  };

  return {
    start() {
      started = true;
      if (!unsubscribe && typeof options.service.subscribe === "function") {
        unsubscribe = options.service.subscribe(() => sync());
      }
      sync();
    },
    stop() {
      started = false;
      disarm();
      unsubscribe?.();
      unsubscribe = undefined;
    },
    sync,
    setSuspended(next: boolean) {
      if (suspended === next) return;
      suspended = next;
      sync();
    },
    isRunning() {
      return timer !== undefined;
    },
    tick,
  };
}
