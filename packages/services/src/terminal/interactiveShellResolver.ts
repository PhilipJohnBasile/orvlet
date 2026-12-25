// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Asynchronous interactive shell detection, executable validation, and fallback resolution
// (specs/terminal-runtime-upgrades.md). Never uses synchronous filesystem I/O or shell evaluation.
import { access, constants, stat } from "node:fs/promises";
import {
  TERMINAL_SHELL_DEFAULT,
  describeInteractiveShellPath,
  validateTerminalShellPath,
  type AvailableInteractiveShellsResult,
  type DetectedInteractiveShell,
  type ShellExecutableValidationResult,
  type TerminalShellPreference,
} from "@orvlet/shared/terminal-shell-preference";

/** Ordered well-known interactive POSIX shell paths probed on macOS and Linux. */
export const WELL_KNOWN_INTERACTIVE_SHELL_PATHS: readonly string[] = [
  "/bin/zsh",
  "/usr/bin/zsh",
  "/opt/homebrew/bin/zsh",
  "/bin/bash",
  "/usr/bin/bash",
  "/opt/homebrew/bin/bash",
  "/usr/local/bin/bash",
  "/opt/homebrew/bin/fish",
  "/usr/local/bin/fish",
  "/usr/bin/fish",
  "/opt/homebrew/bin/nu",
  "/usr/local/bin/nu",
  "/usr/bin/nu",
  "/bin/sh",
];

const DEFAULT_FALLBACK_SHELL_PATHS: readonly string[] = [
  "/bin/zsh",
  "/bin/bash",
  "/usr/bin/zsh",
  "/usr/bin/bash",
  "/bin/sh",
];

const WINDOWS_FALLBACK_SHELL_PATHS: readonly string[] = [
  "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  "C:\\Windows\\System32\\cmd.exe",
];
const WINDOWS_DEFAULT_PATHEXT = [".exe", ".cmd", ".bat", ".com"] as const;

export function isWindowsExecutableExtension(filePath: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const exts = (env.PATHEXT ?? WINDOWS_DEFAULT_PATHEXT.join(";"))
    .split(";")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.startsWith("."));
  const lower = filePath.toLowerCase();
  return exts.some((ext) => lower.endsWith(ext));
}

function canonicalCandidateKey(filePath: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? filePath.replace(/\//gu, "\\").toLowerCase() : filePath;
}

export interface ShellFsOps {
  isExecutableFile(filePath: string): Promise<boolean>;
}

/**
 * Checks that `filePath` resolves (following symlinks such as Homebrew shims) to a regular file
 * with execute permission. Directories are rejected even though POSIX directories carry `+x`.
 */
export async function isExecutableShellFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    if (process.platform === "win32" && !isWindowsExecutableExtension(filePath)) return false;
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export const defaultShellFsOps: ShellFsOps = {
  isExecutableFile: isExecutableShellFile,
};

export interface ResolveInteractiveShellOptions {
  readonly preference?: TerminalShellPreference | string | undefined;
  readonly env?: NodeJS.ProcessEnv;
  readonly fsOps?: ShellFsOps;
}

export interface ResolvedInteractiveShell {
  readonly shell: string;
  readonly source: "default" | "configured" | "fallback";
  readonly requestedShell?: string;
  readonly warning?: string;
}

/** Resolves the system default login shell asynchronously, or null if none can be executed. */
export async function resolveDefaultInteractiveShell(options?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly fsOps?: ShellFsOps;
}): Promise<string | null> {
  const env = options?.env ?? process.env;
  const fsOps = options?.fsOps ?? defaultShellFsOps;
  const candidates: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (raw: string | undefined) => {
    if (typeof raw !== "string") return;
    const validated = validateTerminalShellPath(raw);
    if (!validated.ok) return;
    const key = canonicalCandidateKey(validated.path);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(validated.path);
  };

  pushUnique(env.SHELL);
  if (process.platform === "win32") {
    pushUnique(env.COMSPEC ?? env.ComSpec);
    for (const fallback of WINDOWS_FALLBACK_SHELL_PATHS) pushUnique(fallback);
  }
  for (const fallback of DEFAULT_FALLBACK_SHELL_PATHS) pushUnique(fallback);

  for (const candidate of candidates) {
    if (await fsOps.isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** Detects installed interactive shells concurrently without blocking the event loop. */
export async function detectInstalledShells(options?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly extraCandidates?: readonly string[];
  readonly fsOps?: ShellFsOps;
}): Promise<AvailableInteractiveShellsResult> {
  const env = options?.env ?? process.env;
  const fsOps = options?.fsOps ?? defaultShellFsOps;

  const candidatePaths: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (raw: string | undefined) => {
    if (!raw) return;
    const validated = validateTerminalShellPath(raw);
    const key = validated.ok ? canonicalCandidateKey(validated.path) : "";
    if (validated.ok && !seen.has(key)) {
      seen.add(key);
      candidatePaths.push(validated.path);
    }
  };

  addCandidate(env.SHELL);
  if (process.platform === "win32") {
    addCandidate(env.COMSPEC ?? env.ComSpec);
    for (const known of WINDOWS_FALLBACK_SHELL_PATHS) addCandidate(known);
  }
  for (const known of WELL_KNOWN_INTERACTIVE_SHELL_PATHS) addCandidate(known);
  for (const extra of options?.extraCandidates ?? []) addCandidate(extra);

  const [defaultShell, availability] = await Promise.all([
    resolveDefaultInteractiveShell({ env, fsOps }),
    Promise.all(
      candidatePaths.map(async (shellPath) => ({
        path: shellPath,
        available: await fsOps.isExecutableFile(shellPath),
      })),
    ),
  ]);

  const shells: DetectedInteractiveShell[] = availability
    .filter((entry) => entry.available)
    .map((entry) => {
      const { name, label } = describeInteractiveShellPath(entry.path);
      return {
        path: entry.path,
        name,
        label,
        isSystemDefault: defaultShell === entry.path,
      };
    });

  return { defaultShell, shells };
}

/** Validates both syntax and on-disk executability of a custom interactive shell path. */
export async function validateCustomShellExecutable(
  rawPath: string,
  fsOps: ShellFsOps = defaultShellFsOps,
): Promise<ShellExecutableValidationResult> {
  const syntax = validateTerminalShellPath(rawPath);
  if (!syntax.ok) return syntax;

  const executable = await fsOps.isExecutableFile(syntax.path);
  if (!executable) {
    return {
      ok: false,
      error: `Shell executable "${syntax.path}" was not found or is not executable.`,
    };
  }
  return { ok: true, path: syntax.path };
}

/**
 * Resolves the interactive shell to spawn for a new terminal session.
 * Falls back cleanly to the system default shell with a user-visible warning if a saved custom
 * path is invalid or no longer executable on disk.
 */
export async function resolveInteractiveShell(
  options: ResolveInteractiveShellOptions = {},
): Promise<ResolvedInteractiveShell> {
  const env = options.env ?? process.env;
  const fsOps = options.fsOps ?? defaultShellFsOps;
  const defaultShell = await resolveDefaultInteractiveShell({ env, fsOps });
  if (!defaultShell) {
    throw new Error("No usable shell found for terminal startup");
  }

  const rawPreference = typeof options.preference === "string" ? options.preference.trim() : "";
  if (rawPreference.length === 0 || rawPreference === TERMINAL_SHELL_DEFAULT) {
    return { shell: defaultShell, source: "default" };
  }

  const syntax = validateTerminalShellPath(rawPreference);
  if (!syntax.ok) {
    return {
      shell: defaultShell,
      source: "fallback",
      requestedShell: rawPreference,
      warning: `[Configured shell "${rawPreference}" is invalid (${syntax.error}); using ${defaultShell}.]`,
    };
  }

  if (await fsOps.isExecutableFile(syntax.path)) {
    return { shell: syntax.path, source: "configured" };
  }

  return {
    shell: defaultShell,
    source: "fallback",
    requestedShell: syntax.path,
    warning: `[Configured shell "${syntax.path}" was not found or is not executable; using ${defaultShell}.]`,
  };
}
