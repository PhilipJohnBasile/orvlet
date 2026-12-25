// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared schema and pure validation for the configurable default interactive shell
// (specs/terminal-runtime-upgrades.md). Pure: no filesystem or process access.
import { z } from "zod";

export const TERMINAL_SHELL_DEFAULT = "default" as const;
export const TERMINAL_SHELL_PATH_MAX_LENGTH = 500;

// Control characters, whitespace, and shell metacharacters are rejected so settings values can
// never smuggle arguments or shell expressions.
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const WHITESPACE_PATTERN = /\s/u;
const SHELL_META_PATTERN = /[;&|`$<>!{}()'"\\*?]/u;
const WINDOWS_SHELL_META_PATTERN = /[;&|`$<>!{}()'"*?]/u;
const WINDOWS_ABSOLUTE_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/u;
const WINDOWS_EXE_SUFFIX_PATTERN = /\.(?:exe|cmd|bat|com)$/iu;
const PARENT_TRAVERSAL_PATTERN = /(?:^|[\\/])\.\.(?:[\\/]|$)/u;

export type TerminalShellPathValidation =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly error: string };

/**
 * Validates a single absolute POSIX executable path for interactive terminal startup.
 * Rejects relative paths, whitespace/arguments, shell metacharacters, control characters,
 * directory-trailing slashes, and `..` traversal segments.
 */
export function validateTerminalShellPath(raw: string): TerminalShellPathValidation {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Enter an absolute shell executable path." };
  }
  if (trimmed.length > TERMINAL_SHELL_PATH_MAX_LENGTH) {
    return {
      ok: false,
      error: `Shell path must be ${TERMINAL_SHELL_PATH_MAX_LENGTH} characters or fewer.`,
    };
  }
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    return { ok: false, error: "Shell path cannot contain control characters." };
  }
  const isWindowsDrivePath = WINDOWS_ABSOLUTE_DRIVE_PATTERN.test(trimmed);
  const lastSep = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  const leafName = lastSep >= 0 ? trimmed.slice(lastSep + 1) : trimmed;
  // Permit spaces only in Windows directory segments (e.g. `C:\Program Files\PowerShell\7\pwsh.exe`),
  // never in the executable filename or after the executable extension (prevents argument smuggling).
  const allowWindowsDirSpaces =
    isWindowsDrivePath &&
    WINDOWS_EXE_SUFFIX_PATTERN.test(leafName) &&
    !WHITESPACE_PATTERN.test(leafName) &&
    !/[\t\r\n]/u.test(trimmed);
  if (!allowWindowsDirSpaces && WHITESPACE_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: "Enter a single executable path without spaces or arguments.",
    };
  }
  if (isWindowsDrivePath ? WINDOWS_SHELL_META_PATTERN.test(trimmed) : SHELL_META_PATTERN.test(trimmed)) {
    return { ok: false, error: "Shell path cannot contain shell metacharacters." };
  }
  if (!trimmed.startsWith("/") && !isWindowsDrivePath) {
    return { ok: false, error: "Shell path must be an absolute path starting with /." };
  }
  if (trimmed.endsWith("/") || trimmed.endsWith("\\")) {
    return { ok: false, error: "Shell path must point to an executable file, not a directory." };
  }
  if (PARENT_TRAVERSAL_PATTERN.test(trimmed)) {
    return { ok: false, error: "Shell path cannot contain '..' segments." };
  }
  return { ok: true, path: trimmed };
}

export const terminalShellPreferenceSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    if (value === TERMINAL_SHELL_DEFAULT) return;
    const validation = validateTerminalShellPath(value);
    if (!validation.ok) {
      ctx.addIssue({ code: "custom", message: validation.error });
    }
  });

export type TerminalShellPreference = z.infer<typeof terminalShellPreferenceSchema>;

export interface DetectedInteractiveShell {
  /** Absolute executable path (e.g. `/bin/zsh`, `/opt/homebrew/bin/fish`). */
  readonly path: string;
  /** Basename of the executable (e.g. `zsh`, `fish`, `nu`). */
  readonly name: string;
  /** Human-readable display label (e.g. `Zsh`, `Fish`, `Nushell`). */
  readonly label: string;
  /** True when this path matches the resolved system login shell. */
  readonly isSystemDefault: boolean;
}

export interface AvailableInteractiveShellsResult {
  readonly defaultShell: string | null;
  readonly shells: readonly DetectedInteractiveShell[];
}

export type ShellExecutableValidationResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly error: string };

const SHELL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  zsh: "Zsh",
  bash: "Bash",
  fish: "Fish",
  nu: "Nushell",
  sh: "POSIX sh",
  dash: "Dash",
  ksh: "KornShell",
  tcsh: "tcsh",
  csh: "csh",
  pwsh: "PowerShell",
  "pwsh.exe": "PowerShell",
  "powershell.exe": "Windows PowerShell",
  "cmd.exe": "Command Prompt",
  elvish: "Elvish",
  xonsh: "Xonsh",
};

/** Returns the executable basename and friendly label for an interactive shell path. */
export function describeInteractiveShellPath(shellPath: string): { name: string; label: string } {
  const leaf = shellPath.split(/[\\/]/u).at(-1)?.trim() || shellPath;
  const key = leaf.toLowerCase();
  return {
    name: leaf,
    label: SHELL_DISPLAY_NAMES[key] ?? leaf,
  };
}
