// SPDX-License-Identifier: Apache-2.0
/**
 * Absolute paths of Windows system tools (specs/persistent-terminals.md, specs/managed-policy.md).
 * Security checks never resolve these through `PATH`, where a Git for Windows or MSYS tool of the
 * same name (or a planted binary) could answer instead. Pure path text; nothing is run here.
 */
import { win32 } from "node:path";

const WINDOWS_DRIVE_ROOT_PATTERN = /^[A-Za-z]:\\/u;

/** `%SystemRoot%` when it is an absolute drive path without `..`, otherwise `C:\Windows`. */
export function windowsSystemRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? "").trim();
  return WINDOWS_DRIVE_ROOT_PATTERN.test(configured) && !configured.split(/[\\/]/u).includes("..")
    ? win32.normalize(configured)
    : "C:\\Windows";
}

/** `<SystemRoot>\System32\<name>`. */
export function windowsSystem32Tool(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(windowsSystemRoot(env), "System32", name);
}

/** Windows PowerShell 5.1, which every supported Windows version ships. */
export function windowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(windowsSystemRoot(env), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}
