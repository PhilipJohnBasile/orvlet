// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// MAC-15: Opt-in native macOS window tabbing policy for independent main windows
// (specs/desktop-windows.md, "Opt-in native macOS window tabbing (MAC-15)").
// Default is off so existing users keep their exact window geometry and single workbench tab bar.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { BrowserWindowConstructorOptions, Rectangle } from "electron";
import { resolveDesktopSettingsFilePath } from "./desktopSettingsPath.js";
import {
  resolveTabbedWindowPlacement,
  type DesktopWindowPlacement,
} from "./desktopWindowPlacement.js";
import type { DesktopWindowSize } from "./desktopWindowSize.js";

/** AppKit tabbing group identifier applied strictly to opted-in macOS main application windows. */
export const MACOS_MAIN_WINDOW_TABBING_IDENTIFIER = "tools.orvlet.main-window";

/** Environment override for testing opt-in macOS native window tabbing (`"1"`/`"true"` or `"0"`/`"false"`). */
export const MACOS_NATIVE_WINDOW_TABBING_ENV = "ORVLET_MAC_NATIVE_WINDOW_TABBING";

/** Window classification used to ensure auxiliary windows never join main-window native tab groups. */
export type DesktopWindowKind =
  | "main"
  | "task"
  | "quick-entry"
  | "resource-manager"
  | "floating-preview"
  | "companion-pet"
  | "auxiliary";

/** Every window kind that must ALWAYS omit `tabbingIdentifier`, even when native tabbing is enabled. */
export const NON_TABBABLE_DESKTOP_WINDOW_KINDS: readonly Exclude<DesktopWindowKind, "main">[] =
  Object.freeze([
    "task",
    "quick-entry",
    "resource-manager",
    "floating-preview",
    "companion-pet",
    "auxiliary",
  ]);

/** Classifies a BrowserWindow from explicit window kind or bootstrap windowRole. Pure. */
export function classifyBrowserWindowKind(input: {
  windowKind?: DesktopWindowKind;
  windowRole?: "task" | "quickEntry";
}): DesktopWindowKind {
  if (input.windowKind) return input.windowKind;
  if (input.windowRole === "task") return "task";
  if (input.windowRole === "quickEntry") return "quick-entry";
  return "main";
}

/** True only for independent main application windows that own a Local Host. Pure. */
export function isEligibleForNativeWindowTabbing(windowKind: DesktopWindowKind): boolean {
  return windowKind === "main";
}

/**
 * Parses `ORVLET_MAC_NATIVE_WINDOW_TABBING`. Returns `true` for `"1"`/`"true"`, `false` for
 * `"0"`/`"false"`, and `undefined` when unset or unrecognized so preference resolution applies.
 */
export function parseNativeWindowTabbingEnvOverride(
  env: Record<string, string | undefined> = process.env,
): boolean | undefined {
  const raw = env[MACOS_NATIVE_WINDOW_TABBING_ENV]?.trim().toLowerCase();
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return undefined;
}

/**
 * Reads `nativeWindowTabbing` from untrusted desktop preferences. Fails closed to `false` on
 * missing, malformed, or non-boolean values. Pure.
 */
export function parseNativeWindowTabbingPreference(settings: unknown): boolean {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return false;
  }
  return (settings as { nativeWindowTabbing?: unknown }).nativeWindowTabbing === true;
}

export interface ResolveNativeWindowTabbingInput {
  /** Explicit desktop preference value (default false). */
  nativeWindowTabbing?: boolean;
  /** Optional raw settings object from desktop preferences; used when `nativeWindowTabbing` is undefined. */
  settings?: unknown;
  /** Environment map checked for `ORVLET_MAC_NATIVE_WINDOW_TABBING` override. */
  env?: Record<string, string | undefined>;
  /** Target platform override for testing (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
}

/**
 * Determines whether opt-in macOS native window tabbing is enabled.
 * Non-macOS platforms always return `false`. Default is `false`. Pure.
 */
export function resolveNativeWindowTabbingEnabled(
  input: ResolveNativeWindowTabbingInput = {},
): boolean {
  const platform = input.platform ?? process.platform;
  if (platform !== "darwin") {
    return false;
  }
  const envOverride = parseNativeWindowTabbingEnvOverride(input.env ?? process.env);
  if (envOverride !== undefined) {
    return envOverride;
  }
  if (typeof input.nativeWindowTabbing === "boolean") {
    return input.nativeWindowTabbing;
  }
  if (input.settings !== undefined) {
    return parseNativeWindowTabbingPreference(input.settings);
  }
  return false;
}

export interface ResolveNativeWindowTabbingOptionsInput extends ResolveNativeWindowTabbingInput {
  windowKind: DesktopWindowKind;
}

/**
 * Resolves `BrowserWindowConstructorOptions` `tabbingIdentifier` strictly for macOS main
 * application windows when opt-in native window tabbing is enabled. Returns `{}` (omitting
 * `tabbingIdentifier`) for all non-main window kinds and whenever opt-in tabbing is disabled. Pure.
 */
export function resolveNativeWindowTabbingOptions(
  input: ResolveNativeWindowTabbingOptionsInput,
): Pick<BrowserWindowConstructorOptions, "tabbingIdentifier"> {
  if (!isEligibleForNativeWindowTabbing(input.windowKind)) {
    return {};
  }
  if (!resolveNativeWindowTabbingEnabled(input)) {
    return {};
  }
  return { tabbingIdentifier: MACOS_MAIN_WINDOW_TABBING_IDENTIFIER };
}

/**
 * Asynchronously reads `nativeWindowTabbing` from the desktop settings JSON file without using
 * synchronous I/O. Missing or unreadable files fail closed to `false` without mutating settings.
 */
export async function readNativeWindowTabbingPreference(options?: {
  settingsPath?: string;
  readTextFile?: (path: string) => Promise<string>;
}): Promise<boolean> {
  const settingsPath = options?.settingsPath ?? resolveDesktopSettingsFilePath();
  const readTextFile = options?.readTextFile ?? ((path: string) => readFile(path, "utf8"));
  try {
    const raw = await readTextFile(settingsPath);
    return parseNativeWindowTabbingPreference(JSON.parse(raw));
  } catch {
    return false;
  }
}

export interface NativeTabbingAppLike {
  on(event: "new-window-for-tab", listener: (...args: unknown[]) => void): unknown;
  off?: (event: "new-window-for-tab", listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: "new-window-for-tab", listener: (...args: unknown[]) => void) => unknown;
}

export interface NativeTabbingWindowLike {
  isDestroyed(): boolean;
  isMinimized?: () => boolean;
  isFullScreen?: () => boolean;
  getNormalBounds(): Rectangle;
  readonly tabbingIdentifier?: string;
  addTabbedWindow?(tabbedWindow: NativeTabbingWindowLike): void;
}

export interface SpawnMainWindowForTabRequest<TWin extends NativeTabbingWindowLike> {
  restoreSession: false;
  mainWindowKey: string;
  placement: DesktopWindowPlacement;
  sourceWindow: TWin | null;
}

export interface RegisterNativeWindowTabbingHandlerOptions<TWin extends NativeTabbingWindowLike> {
  app: NativeTabbingAppLike;
  /** Must return true only when opt-in native window tabbing is active. */
  isEnabled: () => boolean;
  /** Returns true while the application is quitting; prevents spawning during teardown. */
  isQuitting?: () => boolean;
  /** Returns true while App Lock is active; prevents bypassing the lock screen. */
  isAppLocked?: () => boolean;
  /** Resolves the active/focused main application window (never task/quick-entry/auxiliary windows). */
  resolveSourceWindow: () => TWin | null | undefined;
  /** Returns the display work area matching `bounds`, or the primary display work area. */
  getWorkAreaForBounds: (bounds: Rectangle | null) => Rectangle;
  /** Connected display work areas for fallback placement when there is no normal-sized source window. */
  getAllWorkAreas?: () => readonly Rectangle[];
  /** Optional saved default main window size used when no normal-sized source window exists. */
  fallbackWindowSize?: () => DesktopWindowSize | undefined;
  /**
   * Spawns a new independent main window with its own Local Host and clean restoration record
   * (`mainWindowKey`). May return the newly created window so it can be attached to the source tab group.
   */
  createMainWindow: (request: SpawnMainWindowForTabRequest<TWin>) => TWin | null | undefined | void;
  /** Optional UUID generator override for deterministic unit tests. */
  createWindowKey?: () => string;
  logger?: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
  platform?: NodeJS.Platform;
}

/**
 * Wires macOS `app.on("new-window-for-tab")` so clicking AppKit's native `+` tab button in a
 * merged main-window group spawns a new independent main window with its own Local Host and clean
 * `desktopMainWindows` restoration record. Never binds `⌘T`, which stays strictly owned by the
 * in-workbench tab bar.
 */
export function registerNativeWindowTabbingHandler<TWin extends NativeTabbingWindowLike>(
  options: RegisterNativeWindowTabbingHandlerOptions<TWin>,
): { dispose(): void } {
  if ((options.platform ?? process.platform) !== "darwin") {
    return { dispose: () => undefined };
  }

  let disposed = false;
  const listener = () => {
    if (disposed) return;
    if (!options.isEnabled()) return;
    if (options.isQuitting?.() === true) return;
    if (options.isAppLocked?.() === true) return;

    const candidate = options.resolveSourceWindow() ?? null;
    const sourceWindow = candidate && !candidate.isDestroyed() ? candidate : null;
    const sourceBounds =
      sourceWindow && !sourceWindow.isMinimized?.() && !sourceWindow.isFullScreen?.()
        ? sourceWindow.getNormalBounds()
        : null;
    const workArea = options.getWorkAreaForBounds(sourceBounds);
    const placement = resolveTabbedWindowPlacement(
      sourceBounds,
      workArea,
      options.fallbackWindowSize?.(),
      options.getAllWorkAreas?.(),
    );
    const mainWindowKey = options.createWindowKey?.() ?? randomUUID();

    const created = options.createMainWindow({
      restoreSession: false,
      mainWindowKey,
      placement,
      sourceWindow,
    });

    if (
      sourceWindow &&
      created &&
      created !== sourceWindow &&
      !sourceWindow.isDestroyed() &&
      !created.isDestroyed() &&
      (sourceWindow.tabbingIdentifier === undefined ||
        sourceWindow.tabbingIdentifier === MACOS_MAIN_WINDOW_TABBING_IDENTIFIER) &&
      typeof sourceWindow.addTabbedWindow === "function"
    ) {
      try {
        sourceWindow.addTabbedWindow(created);
      } catch (error: unknown) {
        options.logger?.warn("[desktop-tabbing] failed to attach new main window to native tab group", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    options.logger?.info("[desktop-tabbing] spawned independent main window for native tab");
  };

  options.app.on("new-window-for-tab", listener);

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      if (typeof options.app.off === "function") {
        options.app.off("new-window-for-tab", listener);
      } else if (typeof options.app.removeListener === "function") {
        options.app.removeListener("new-window-for-tab", listener);
      }
    },
  };
}
