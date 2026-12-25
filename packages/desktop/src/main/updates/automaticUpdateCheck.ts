// Automatic update check (specs/manual-in-app-updates.md, "Automatic check", row 2609): one signed-feed
// request a short delay after launch, then at most once every 24 hours while the app runs. The switch
// and Work offline are read at each scheduled time; a skipped or failed time is not retried before the
// next one. Only a verified newer release produces a notice; nothing is downloaded or installed here.
// It fails closed: an unreadable settings file or a thrown switch read sends nothing ("skipped-unreadable").
// Electron-free so it is testable in Node with a fake clock.
import type { AvailableUpdateNotice, UpdateCheckResult } from "@orvlet/shared/release-feed";

export const AUTOMATIC_UPDATE_FIRST_DELAY_MS = 45_000;
export const AUTOMATIC_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_NOTICE_NOTES_MAX = 600;

export interface AutomaticUpdateCheckDeps {
  /** The same signed-feed check the manual button runs. */
  check: () => Promise<UpdateCheckResult>;
  /** The user's switch (default on), read at each scheduled time. */
  enabled: () => boolean | Promise<boolean>;
  /** True while the settings file exists but cannot be read, so the switch's default must not be trusted. */
  settingsUnreadable?: () => boolean | Promise<boolean>;
  /** Work offline (specs/offline-mode.md), read at each scheduled time. */
  offline: () => boolean;
  onAvailable: (notice: AvailableUpdateNotice) => void;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  firstDelayMs?: number;
  intervalMs?: number;
  logger?: { info: (message: string) => void; warn: (message: string) => void };
}

export interface AutomaticUpdateCheck {
  start(): void;
  stop(): void;
  /** The user dismissed the notice for this version; it is not shown again until the next launch. */
  dismiss(version: string): void;
  /** Runs one scheduled time now (tests and the scheduler). Resolves when it is done. */
  runScheduled(): Promise<AutomaticUpdateCheckRunResult>;
}

export type AutomaticUpdateCheckRunResult =
  | "skipped-disabled"
  | "skipped-offline"
  | "skipped-unreadable"
  | "checked"
  | "failed";

/** The settings reads the switch needs; the setting service satisfies it. */
export interface AutomaticUpdateSwitchSource {
  get(): Promise<{ automaticUpdateCheckEnabled?: boolean }>;
  getSettingsFileStatus?(): Promise<{ unreadable: boolean }>;
}

/** True while the settings file is unreadable; a status call that fails also counts as unreadable. */
export async function isSettingsFileUnreadable(source: AutomaticUpdateSwitchSource): Promise<boolean> {
  if (!source.getSettingsFileStatus) return false;
  try {
    return (await source.getSettingsFileStatus()).unreadable;
  } catch {
    return true;
  }
}

/** The switch as Main reads it: on by default, but off while the settings file is unreadable (fail closed). */
export async function readAutomaticUpdateCheckSwitch(source: AutomaticUpdateSwitchSource): Promise<boolean> {
  if (await isSettingsFileUnreadable(source)) return false;
  return (await source.get()).automaticUpdateCheckEnabled !== false;
}

/**
 * The switch reads Main wires into `createAutomaticUpdateCheck`. `runScheduled` asks
 * `settingsUnreadable` first and stops there when the file is unreadable, so `enabled` only reads the
 * switch: one settings file status read per scheduled time, not one per helper.
 */
export function automaticUpdateSwitchDeps(
  source: AutomaticUpdateSwitchSource,
): Pick<AutomaticUpdateCheckDeps, "enabled" | "settingsUnreadable"> {
  return {
    settingsUnreadable: () => isSettingsFileUnreadable(source),
    enabled: async () => (await source.get()).automaticUpdateCheckEnabled !== false,
  };
}

export function createAutomaticUpdateCheck(deps: AutomaticUpdateCheckDeps): AutomaticUpdateCheck {
  const setTimer = deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const intervalMs = deps.intervalMs ?? AUTOMATIC_UPDATE_INTERVAL_MS;
  const dismissed = new Set<string>();
  let handle: unknown = null;
  let running = false;

  const schedule = (ms: number) => {
    if (!running) return;
    handle = setTimer(() => {
      // The next time is fixed before this one runs, so a slow or failed check never shifts or repeats it.
      schedule(intervalMs);
      void runScheduled();
    }, ms);
  };

  async function runScheduled(): ReturnType<AutomaticUpdateCheck["runScheduled"]> {
    let on: boolean;
    try {
      if (deps.settingsUnreadable && (await deps.settingsUnreadable())) {
        deps.logger?.warn("[updates] automatic check skipped: the settings file is unreadable");
        return "skipped-unreadable";
      }
      on = await deps.enabled();
    } catch (error) {
      deps.logger?.warn(
        `[updates] automatic check skipped: the switch could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
      return "skipped-unreadable";
    }
    if (!on) return "skipped-disabled";
    if (deps.offline()) return "skipped-offline";
    try {
      const result = await deps.check();
      if (result.status === "available") {
        if (!dismissed.has(result.version)) {
          deps.onAvailable({
            version: result.version,
            publishedAt: result.publishedAt,
            ...(result.notes ? { notes: result.notes.slice(0, UPDATE_NOTICE_NOTES_MAX) } : {}),
            size: result.size,
          });
        }
        return "checked";
      }
      if (result.status === "failed" || result.status === "unavailable") {
        deps.logger?.warn(`[updates] automatic check did not complete: ${result.problem}`);
        return "failed";
      }
      return "checked";
    } catch (error) {
      deps.logger?.warn(`[updates] automatic check failed: ${error instanceof Error ? error.message : String(error)}`);
      return "failed";
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      schedule(deps.firstDelayMs ?? AUTOMATIC_UPDATE_FIRST_DELAY_MS);
    },
    stop() {
      running = false;
      if (handle !== null) clearTimer(handle);
      handle = null;
    },
    dismiss(version) {
      dismissed.add(version);
    },
    runScheduled,
  };
}
