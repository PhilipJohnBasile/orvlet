// Confirmation guard before handing executable or script files to the OS
// (specs/external-editor.md, "Executable and script-runner open confirmation (row 3310)").
// Main is the sole enforcement point; renderer requests cannot bypass this check.

import { open, realpath, stat } from "node:fs/promises";
import { basename, win32 } from "node:path";
import type { BrowserWindow, MessageBoxOptions, MessageBoxReturnValue } from "electron";

const SHARED_SCRIPT_AND_EXECUTABLE_EXTENSIONS = [
  "sh",
  "bash",
  "zsh",
  "csh",
  "ksh",
  "fish",
  "run",
  "bin",
  "py",
  "rb",
  "pl",
  "mjs",
  "cjs",
  "js",
  "ts",
  "ps1",
  "bat",
  "cmd",
  "exe",
  "jar",
] as const;

const EXECUTABLE_EXTENSIONS: Partial<Record<NodeJS.Platform, ReadonlySet<string>>> = {
  darwin: new Set([
    "app",
    "command",
    "tool",
    "terminal",
    "scpt",
    "scptd",
    "applescript",
    "workflow",
    "action",
    "pkg",
    "mpkg",
    "fileloc",
    "inetloc",
    "webloc",
    "mobileconfig",
    "osax",
    "prefpane",
    "desktop",
    "appimage",
    ...SHARED_SCRIPT_AND_EXECUTABLE_EXTENSIONS,
  ]),
  linux: new Set(["desktop", "appimage", ...SHARED_SCRIPT_AND_EXECUTABLE_EXTENSIONS]),
};

/**
 * macOS applications that execute arbitrary files passed to them as commands
 * or scripts, matched by bundle identifier (with or without `darwin-bundle:`).
 */
const MACOS_SCRIPT_RUNNER_BUNDLE_IDS: ReadonlySet<string> = new Set([
  "com.apple.terminal",
  "com.googlecode.iterm2",
  "com.apple.scripteditor2",
  "com.apple.automator",
  "com.mitchellh.ghostty",
  "dev.warp.warp-stable",
  "net.kovidgoyal.kitty",
  "org.alacritty",
  "com.github.wez.wezterm",
]);

/**
 * Unicode bidirectional override, embedding, isolate, and mark characters that
 * can visually disguise an executable extension (e.g. U+202E RLO turning
 * `invoice\u202Efdp.command` into a filename that looks like `.pdf`).
 */
const BIDI_CONTROL_CHAR_REGEX = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
const BIDI_CONTROL_CHAR_GLOBAL_REGEX = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/** Returns true if a path contains any Unicode bidirectional spoofing/control character. */
export function hasBidiSpoofingChars(filePath: string): boolean {
  return BIDI_CONTROL_CHAR_REGEX.test(filePath);
}

/** Strips bidi control characters from a display filename so RLO cannot spoof the dialog text. */
export function sanitizeDialogDisplayName(filePath: string): string {
  return win32.basename(basename(filePath)).replace(BIDI_CONTROL_CHAR_GLOBAL_REGEX, "");
}

/**
 * Normalize the final file extension using NFKC so full-width lookalike dots
 * or letters (such as full-width `.command`) cannot evade classification.
 */
export function normalizeExecutableFileExtension(filePath: string): string {
  const name = win32.basename(basename(filePath)).normalize("NFKC").trim().toLowerCase();
  const stripped = name.replace(/[. ]+$/, "");
  const dot = stripped.lastIndexOf(".");
  return dot > 0 ? stripped.slice(dot + 1) : "";
}

async function hasShebangHeader(filePath: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const header = Buffer.alloc(2);
    const { bytesRead } = await handle.read(header, 0, 2, 0);
    return bytesRead === 2 && header[0] === 0x23 && header[1] === 0x21; // "#!"
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function isExecutableRegularFileOnDisk(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    if ((info.mode & 0o111) !== 0) return true;
    // Extensionless regular files beginning with a `#!` shebang header are scripts.
    if (normalizeExecutableFileExtension(filePath) === "") {
      return await hasShebangHeader(filePath);
    }
    return false;
  } catch {
    return false;
  }
}

/** Shared name check for Finder reveals and operations that may launch a file. */
export function hasExecutablePathName(filePath: string, platform: NodeJS.Platform): boolean {
  const extensions = EXECUTABLE_EXTENSIONS[platform];
  return !!extensions && (hasBidiSpoofingChars(filePath) || extensions.has(normalizeExecutableFileExtension(filePath)));
}

/**
 * Returns true if opening the path may execute code or spoof an executable name:
 * - Contains Unicode bidi/RLO spoofing characters in the path or its resolved target;
 * - The path or its `realpath`-resolved target has an executable/script extension
 *   for the platform (including macOS bundle dirs like `.app`, `.workflow`, `.scptd`,
 *   `.action`, `.pkg`, `.mpkg`);
 * - The resolved target is a regular file with any POSIX executable permission bit
 *   (`mode & 0o111`) set, or an extensionless regular file starting with `#!`.
 * Plain directories are never flagged by their directory traversal bit.
 */
export async function isExecutableFilePath(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (!EXECUTABLE_EXTENSIONS[platform]) return false;
  const target = await realpath(filePath).catch(() => filePath);
  return hasExecutablePathName(filePath, platform) ||
    hasExecutablePathName(target, platform) ||
    isExecutableRegularFileOnDisk(target);
}

/**
 * Returns true on macOS when `identity` names a terminal or script-runner
 * application bundle ID (either bare like `com.apple.Terminal` or prefixed with
 * `darwin-bundle:`).
 */
export function isScriptRunnerApplication(
  identity: string | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "darwin") return false;
  const normalized = identity?.trim().toLowerCase() ?? "";
  if (!normalized) return false;
  const bundleId = normalized.startsWith("darwin-bundle:")
    ? normalized.slice("darwin-bundle:".length)
    : normalized;
  return MACOS_SCRIPT_RUNNER_BUNDLE_IDS.has(bundleId);
}

/** Resolves true only when the user explicitly confirms; Cancel is default and Escape. */
export type ConfirmExecutableFileOpen = (filePath: string) => Promise<boolean>;

export interface ExecutableFileOpenConfirmerOptions {
  parentWindow?: () => BrowserWindow | null;
  showMessageBox?: (
    parent: BrowserWindow | null,
    options: MessageBoxOptions,
  ) => Promise<MessageBoxReturnValue>;
}

export function buildExecutableFileOpenDialogOptions(filePath: string): MessageBoxOptions {
  const displayName = sanitizeDialogDisplayName(filePath);
  return {
    type: "warning",
    title: "Orvlet",
    message: "Opening this file may run commands",
    detail: `The system will run "${displayName}" as a program or script. Continue only if you trust where it came from.`,
    buttons: ["Cancel", "Open anyway"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

export function createExecutableFileOpenConfirmer(
  options: ExecutableFileOpenConfirmerOptions = {},
): ConfirmExecutableFileOpen {
  return async (filePath) => {
    const dialogOptions = buildExecutableFileOpenDialogOptions(filePath);
    try {
      if (options.showMessageBox) {
        const parent = options.parentWindow ? options.parentWindow() : null;
        const result = await options.showMessageBox(parent, dialogOptions);
        return result?.response === 1;
      }
      const electron = await import("electron");
      const showMessageBox = electron?.dialog?.showMessageBox;
      if (typeof showMessageBox !== "function") {
        // Fail closed when the native dialog surface is unavailable.
        return false;
      }
      const parent = options.parentWindow
        ? options.parentWindow()
        : (electron.BrowserWindow?.getFocusedWindow?.() ?? null);
      const result = parent
        ? await showMessageBox(parent, dialogOptions)
        : await showMessageBox(dialogOptions);
      return result?.response === 1;
    } catch {
      // Fail closed on dialog errors.
      return false;
    }
  };
}

export const defaultConfirmExecutableFileOpen: ConfirmExecutableFileOpen =
  createExecutableFileOpenConfirmer();
