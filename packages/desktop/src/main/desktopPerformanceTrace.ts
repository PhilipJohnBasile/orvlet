import { randomUUID } from "node:crypto";
import { copyFile, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { app, BrowserWindow, contentTracing, dialog, ipcMain } from "electron";
import {
  performanceTraceActionSchema,
  PlatformChannels,
  type PerformanceTraceState,
} from "@orvlet/shared";
import {
  PerformanceTraceController,
  type PerformanceTracePorts,
} from "./performanceTraceController.js";

type TraceLogger = { warn(message: string, error: unknown): void };

/**
 * Privacy-safe structured lifecycle trace events for local desktop diagnostics and Chromium
 * user-timing signposts. Every attribute is restricted to closed enums, finite non-negative
 * numbers, or booleans so file paths, prompts, URLs, tokens, and PII can never be recorded.
 */
export const LIFECYCLE_TRACE_EVENTS = [
  "appLaunch",
  "hostReady",
  "firstThemedPaint",
  "panelPresent",
  "hostRecovery",
] as const;

export type LifecycleTraceEventName = (typeof LIFECYCLE_TRACE_EVENTS)[number];

export const LIFECYCLE_TRACE_SHELLS = ["electron", "orvlet-mac"] as const;
export type LifecycleTraceShell = (typeof LIFECYCLE_TRACE_SHELLS)[number];

export const LIFECYCLE_TRACE_PHASES = ["start", "end", "instant"] as const;
export type LifecycleTracePhase = (typeof LIFECYCLE_TRACE_PHASES)[number];

export const LIFECYCLE_TRACE_THEMES = ["light", "dim", "dark", "system"] as const;
export type LifecycleTraceTheme = (typeof LIFECYCLE_TRACE_THEMES)[number];

export const LIFECYCLE_TRACE_PANEL_KINDS = [
  "main",
  "quick-entry",
  "settings",
  "dialog",
  "popover",
  "other",
] as const;
export type LifecycleTracePanelKind = (typeof LIFECYCLE_TRACE_PANEL_KINDS)[number];

export const LIFECYCLE_TRACE_REASON_CODES = [
  "cold-start",
  "warm-start",
  "host-exit",
  "renderer-crash",
  "manual-retry",
  "timeout",
  "unknown",
] as const;
export type LifecycleTraceReasonCode = (typeof LIFECYCLE_TRACE_REASON_CODES)[number];

export interface LifecycleTraceAttributes {
  shell?: LifecycleTraceShell;
  phase?: LifecycleTracePhase;
  durationMs?: number;
  attempt?: number;
  generation?: number;
  recovered?: boolean;
  theme?: LifecycleTraceTheme;
  panelKind?: LifecycleTracePanelKind;
  reasonCode?: LifecycleTraceReasonCode;
}

export interface LifecycleTraceRecord {
  seq: number;
  event: LifecycleTraceEventName;
  atMs: number;
  sinceLaunchMs: number;
  attributes?: LifecycleTraceAttributes;
}

export interface LifecycleTraceSummary {
  count: number;
  droppedCount: number;
  recoveryCount: number;
  milestonesMs: Partial<Record<LifecycleTraceEventName, number>>;
}

const DEFAULT_LIFECYCLE_TRACE_MAX_EVENTS = 128;
const MAX_LIFECYCLE_TRACE_EVENTS_LIMIT = 1024;

function isOneOf<T extends string>(allowed: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function finiteNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

export function isLifecycleTraceEventName(value: unknown): value is LifecycleTraceEventName {
  return isOneOf(LIFECYCLE_TRACE_EVENTS, value);
}

/**
 * Strips any unknown or free-form fields (paths, prompts, URLs, emails, raw error strings) and
 * returns only allowlisted scalar/enum attributes.
 */
export function sanitizeLifecycleTraceAttributes(raw: unknown): LifecycleTraceAttributes | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const source = raw as Record<string, unknown>;
  const sanitized: LifecycleTraceAttributes = {};

  if (isOneOf(LIFECYCLE_TRACE_SHELLS, source.shell)) {
    sanitized.shell = source.shell;
  }
  if (isOneOf(LIFECYCLE_TRACE_PHASES, source.phase)) {
    sanitized.phase = source.phase;
  }
  const durationMs = finiteNonNegativeInt(source.durationMs);
  if (durationMs !== undefined) {
    sanitized.durationMs = durationMs;
  }
  const attempt = finiteNonNegativeInt(source.attempt);
  if (attempt !== undefined) {
    sanitized.attempt = attempt;
  }
  const generation = finiteNonNegativeInt(source.generation);
  if (generation !== undefined) {
    sanitized.generation = generation;
  }
  if (typeof source.recovered === "boolean") {
    sanitized.recovered = source.recovered;
  }
  if (isOneOf(LIFECYCLE_TRACE_THEMES, source.theme)) {
    sanitized.theme = source.theme;
  }
  if (isOneOf(LIFECYCLE_TRACE_PANEL_KINDS, source.panelKind)) {
    sanitized.panelKind = source.panelKind;
  }
  if (isOneOf(LIFECYCLE_TRACE_REASON_CODES, source.reasonCode)) {
    sanitized.reasonCode = source.reasonCode;
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function emitLifecyclePerformanceMark(event: LifecycleTraceEventName, phase?: LifecycleTracePhase): void {
  if (typeof performance === "undefined" || typeof performance.mark !== "function") {
    return;
  }
  const suffix = phase && phase !== "instant" ? `:${phase}` : "";
  try {
    performance.mark(`orvlet:lifecycle:${event}${suffix}`);
  } catch {
    // performance.mark may be unavailable or restricted in some test runtimes.
  }
}

export interface LifecycleTraceRecorder {
  record(event: LifecycleTraceEventName, attributes?: LifecycleTraceAttributes): LifecycleTraceRecord | null;
  snapshot(): readonly LifecycleTraceRecord[];
  latest(event: LifecycleTraceEventName): LifecycleTraceRecord | undefined;
  summary(): LifecycleTraceSummary;
  clear(): void;
}

export function createLifecycleTraceRecorder(options?: {
  maxEvents?: number;
  now?: () => number;
  monotonicNow?: () => number;
  emitPerformanceMark?: boolean;
  onEvent?: (record: LifecycleTraceRecord) => void;
}): LifecycleTraceRecorder {
  const maxEvents = Math.min(
    MAX_LIFECYCLE_TRACE_EVENTS_LIMIT,
    Math.max(1, Math.trunc(options?.maxEvents ?? DEFAULT_LIFECYCLE_TRACE_MAX_EVENTS)),
  );
  const now = options?.now ?? (() => Date.now());
  const monotonicNow =
    options?.monotonicNow ??
    (() => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : now()));
  const shouldEmitMark = options?.emitPerformanceMark !== false;

  const events: LifecycleTraceRecord[] = [];
  let seq = 0;
  let droppedCount = 0;
  let recoveryCount = 0;
  let launchMonotonicMs: number | undefined;
  let milestonesMs: Partial<Record<LifecycleTraceEventName, number>> = {};

  const cloneRecord = (record: LifecycleTraceRecord): LifecycleTraceRecord => ({
    ...record,
    ...(record.attributes ? { attributes: { ...record.attributes } } : {}),
  });

  return {
    record(event: LifecycleTraceEventName, attributes?: LifecycleTraceAttributes): LifecycleTraceRecord | null {
      if (!isLifecycleTraceEventName(event)) {
        return null;
      }
      const atMs = finiteNonNegativeInt(now()) ?? 0;
      const monoMs = monotonicNow();
      const safeMonoMs = typeof monoMs === "number" && Number.isFinite(monoMs) ? monoMs : atMs;
      if (event === "appLaunch" || launchMonotonicMs === undefined) {
        launchMonotonicMs = safeMonoMs;
      }
      const sinceLaunchMs = Math.max(0, Math.round(safeMonoMs - launchMonotonicMs));
      const safeAttributes = sanitizeLifecycleTraceAttributes(attributes);

      seq += 1;
      const entry: LifecycleTraceRecord = {
        seq,
        event,
        atMs,
        sinceLaunchMs,
        ...(safeAttributes ? { attributes: safeAttributes } : {}),
      };

      if (events.length >= maxEvents) {
        events.shift();
        droppedCount += 1;
      }
      events.push(entry);
      if (milestonesMs[event] === undefined) {
        milestonesMs[event] = sinceLaunchMs;
      }
      if (event === "hostRecovery") {
        recoveryCount += 1;
      }

      if (shouldEmitMark) {
        emitLifecyclePerformanceMark(event, safeAttributes?.phase);
      }
      const copy = cloneRecord(entry);
      options?.onEvent?.(copy);
      return copy;
    },
    snapshot(): readonly LifecycleTraceRecord[] {
      return events.map(cloneRecord);
    },
    latest(event: LifecycleTraceEventName): LifecycleTraceRecord | undefined {
      for (let index = events.length - 1; index >= 0; index -= 1) {
        if (events[index]!.event === event) {
          return cloneRecord(events[index]!);
        }
      }
      return undefined;
    },
    summary(): LifecycleTraceSummary {
      return {
        count: events.length,
        droppedCount,
        recoveryCount,
        milestonesMs: { ...milestonesMs },
      };
    },
    clear(): void {
      events.length = 0;
      seq = 0;
      droppedCount = 0;
      recoveryCount = 0;
      launchMonotonicMs = undefined;
      milestonesMs = {};
    },
  };
}

const desktopLifecycleTrace = createLifecycleTraceRecorder();

export function recordDesktopLifecycleTraceEvent(
  event: LifecycleTraceEventName,
  attributes?: LifecycleTraceAttributes,
): LifecycleTraceRecord | null {
  return desktopLifecycleTrace.record(event, attributes);
}

export function getDesktopLifecycleTraceSnapshot(): readonly LifecycleTraceRecord[] {
  return desktopLifecycleTrace.snapshot();
}

export function getDesktopLifecycleTraceSummary(): LifecycleTraceSummary {
  return desktopLifecycleTrace.summary();
}

export function resetDesktopLifecycleTraceForTesting(): void {
  desktopLifecycleTrace.clear();
}

/** Native adapter shared by the app owner and the isolated Electron smoke fixture. */
export function createNativePerformanceTracePorts(options: {
  recoveryDirectory: string;
  changed: (state: PerformanceTraceState) => void;
  logger: TraceLogger;
  selectSavePath?: () => Promise<string | null>;
}): PerformanceTracePorts {
  return {
    recoveryDirectory: options.recoveryDirectory,
    allocateTracePath: async () => {
      await mkdir(options.recoveryDirectory, { recursive: true, mode: 0o700 });
      return join(
        options.recoveryDirectory,
        `orvlet-performance-${Date.now()}-${randomUUID()}.json`,
      );
    },
    startRecording: () =>
      contentTracing.startRecording({
        recording_mode: "record-continuously",
        trace_buffer_size_in_kb: 32 * 1024,
        // Electron 41.0.3 traps at stopRecording when argument filtering is enabled.
        // Use explicit timing categories; the local trace is not represented as redacted.
        included_categories: [
          "electron",
          "blink",
          "blink.user_timing",
          "cc",
          "gpu",
          "renderer.scheduler",
          "v8",
          "toplevel",
        ],
      }),
    stopRecording: async (path) => {
      await contentTracing.stopRecording(path);
    },
    fileSize: async (path) => (await stat(path)).size,
    selectSavePath:
      options.selectSavePath ??
      (async () => {
        const parent = BrowserWindow.getFocusedWindow();
        const saveOptions: Electron.SaveDialogOptions = {
          title: "Save performance trace",
          defaultPath: `orvlet-performance-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
          filters: [{ name: "Performance trace", extensions: ["json"] }],
          properties: ["createDirectory", "showOverwriteConfirmation"],
        };
        const result = parent
          ? await dialog.showSaveDialog(parent, saveOptions)
          : await dialog.showSaveDialog(saveOptions);
        return result.canceled || !result.filePath ? null : result.filePath;
      }),
    copyTrace: copyFile,
    now: Date.now,
    changed: options.changed,
    warn: (message, error) => options.logger.warn(message, error),
  };
}

let controller: PerformanceTraceController | undefined;

export function registerDesktopPerformanceTraceIpc(logger: TraceLogger): void {
  controller = new PerformanceTraceController(
    createNativePerformanceTracePorts({
      recoveryDirectory: join(app.getPath("userData"), "performance-traces"),
      logger,
      changed: (state) => {
        for (const window of BrowserWindow.getAllWindows()) {
          if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
            window.webContents.send(PlatformChannels.PerformanceTraceStateChanged, state);
          }
        }
      },
    }),
  );
  ipcMain.handle(PlatformChannels.GetPerformanceTraceState, async () => {
    const state = controller!.snapshot();
    await mkdir(state.recoveryDirectory, { recursive: true, mode: 0o700 });
    return controller!.snapshot();
  });
  ipcMain.handle(PlatformChannels.ControlPerformanceTrace, (_event, action: unknown) =>
    controller!.control(performanceTraceActionSchema.parse(action)),
  );
}

export async function stopDesktopPerformanceTraceForShutdown(): Promise<void> {
  await controller?.shutdown();
}
