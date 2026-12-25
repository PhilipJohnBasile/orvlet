// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// macOS local window document proxy (`BrowserWindow.setRepresentedFilename`, specs/desktop-windows.md).
// Async-only validation (fs.promises.stat + realpath, zero synchronous I/O) with per-window
// generation guards so stale async lookups cannot overwrite newer selections or clears.
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

const MAX_REPRESENTED_PATH_LENGTH = 4096;

export interface RepresentedFilenameWindow {
  readonly id: number;
  isDestroyed(): boolean;
  setRepresentedFilename(filename: string): void;
}

export interface RepresentedFilenameDeps {
  platform?: NodeJS.Platform;
  statPath?: (targetPath: string) => Promise<{ isFile(): boolean; isDirectory(): boolean }>;
  realpathPath?: (targetPath: string) => Promise<string>;
}

/** Basic synchronous lexical checks before any filesystem lookup. */
export function isLexicallyValidLocalRepresentedPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.trim().length === 0 || value.length > MAX_REPRESENTED_PATH_LENGTH) {
    return false;
  }
  if (value.includes("\0")) return false;
  return isAbsolute(value);
}

/**
 * Resolves an existing local file or directory path asynchronously via `stat` + `realpath`.
 * Returns `null` when the path is invalid, missing, unreadable, or neither a file nor directory.
 */
export async function resolveExistingLocalRepresentedPath(
  rawPath: unknown,
  deps: Pick<RepresentedFilenameDeps, "statPath" | "realpathPath"> = {},
): Promise<string | null> {
  if (!isLexicallyValidLocalRepresentedPath(rawPath)) return null;
  const statFn = deps.statPath ?? stat;
  const realpathFn = deps.realpathPath ?? realpath;
  try {
    const info = await statFn(rawPath);
    if (!info.isFile() && !info.isDirectory()) return null;
    const resolved = await realpathFn(rawPath);
    return isLexicallyValidLocalRepresentedPath(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

function safeSetRepresentedFilename(win: RepresentedFilenameWindow, filename: string): void {
  if (win.isDestroyed()) return;
  try {
    win.setRepresentedFilename(filename);
  } catch {
    // Electron may throw if the native window tears down concurrently.
  }
}

export interface RepresentedFilenameController {
  setForWindow(win: RepresentedFilenameWindow, rawPath: unknown): Promise<string | null>;
  clearWindow(win: RepresentedFilenameWindow): void;
  forgetWindow(windowId: number): void;
}

/**
 * Single main-process owner for macOS window represented-filename updates.
 * A per-window generation counter drops stale async `stat`/`realpath` results.
 */
export function createRepresentedFilenameController(
  deps: RepresentedFilenameDeps = {},
): RepresentedFilenameController {
  const platform = deps.platform ?? process.platform;
  const generationByWindowId = new Map<number, number>();

  const nextGeneration = (windowId: number): number => {
    const next = (generationByWindowId.get(windowId) ?? 0) + 1;
    generationByWindowId.set(windowId, next);
    return next;
  };

  return {
    async setForWindow(win: RepresentedFilenameWindow, rawPath: unknown): Promise<string | null> {
      if (platform !== "darwin" || win.isDestroyed()) return null;
      const gen = nextGeneration(win.id);

      if (rawPath === null || rawPath === undefined) {
        safeSetRepresentedFilename(win, "");
        return null;
      }

      if (!isLexicallyValidLocalRepresentedPath(rawPath)) {
        safeSetRepresentedFilename(win, "");
        return null;
      }

      const resolved = await resolveExistingLocalRepresentedPath(rawPath, deps);
      if (generationByWindowId.get(win.id) !== gen || win.isDestroyed()) {
        return null;
      }

      safeSetRepresentedFilename(win, resolved ?? "");
      return resolved;
    },

    clearWindow(win: RepresentedFilenameWindow): void {
      if (platform !== "darwin" || win.isDestroyed()) return;
      nextGeneration(win.id);
      safeSetRepresentedFilename(win, "");
    },

    forgetWindow(windowId: number): void {
      generationByWindowId.delete(windowId);
    },
  };
}
