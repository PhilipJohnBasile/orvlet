// SPDX-License-Identifier: Apache-2.0
// Zero-dependency private directory security and mutual HMAC-SHA256 named-pipe auth helpers
// (specs/persistent-terminals.md). Keeps POSIX 0700 checks untouched while enforcing real NTFS
// ACL hardening/verification and pipe-squatting defenses on Windows.
import { execFile } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { windowsPowerShellPath, windowsSystem32Tool } from "../windows-system-tools.js";

export const WINDOWS_SYSTEM_SID = "S-1-5-18";
export const WINDOWS_ADMINISTRATORS_SID = "S-1-5-32-544";
const WINDOWS_SID_PATTERN = /^S-1-\d+(?:-\d+)+$/u;
const HEX_64_PATTERN = /^[a-f0-9]{64}$/u;
const WINDOWS_PIPE_PATH_PATTERN = /^\\\\\.\\pipe\\orvlet-th-[a-f0-9]{16,64}$/u;
const ACL_COMMAND_TIMEOUT_MS = 10_000;

export interface WindowsAclAuditRule {
  readonly sid: string;
  readonly type: string;
}

export interface WindowsAclAuditSnapshot {
  readonly me: string;
  readonly owner: string;
  readonly protected: boolean;
  readonly rules: readonly WindowsAclAuditRule[];
}

export type WindowsAclExec = (
  command: string,
  args: readonly string[],
  options: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs: number },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

const defaultExec: WindowsAclExec = (command, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        encoding: "utf8",
        timeout: options.timeoutMs,
        windowsHide: true,
        ...(options.env ? { env: options.env } : {}),
      },
      (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });

/**
 * Absolute paths of the Windows tools the ACL check runs. They are never resolved through `PATH`,
 * where a Git for Windows or MSYS `whoami` (or a planted binary) could answer instead.
 */
export function windowsAclToolPaths(env: NodeJS.ProcessEnv = process.env): {
  readonly whoami: string;
  readonly icacls: string;
  readonly powershell: string;
} {
  return {
    whoami: windowsSystem32Tool("whoami.exe", env),
    icacls: windowsSystem32Tool("icacls.exe", env),
    powershell: windowsPowerShellPath(env),
  };
}

/** Only the current user SID, SYSTEM, and Administrators may hold Allow ACEs on a private folder. */
export function isAllowedWindowsPrivateSid(sid: string, currentUserSid: string): boolean {
  const norm = sid.trim().toUpperCase();
  const me = currentUserSid.trim().toUpperCase();
  if (!WINDOWS_SID_PATTERN.test(norm) || !WINDOWS_SID_PATTERN.test(me)) return false;
  return norm === me || norm === WINDOWS_SYSTEM_SID || norm === WINDOWS_ADMINISTRATORS_SID;
}

/** Parses `whoami /user /fo csv /nh` output (`"DOMAIN\user","S-1-5-21-..."`) to a validated SID. */
export function parseWhoamiUserSid(csvStdout: string): string | null {
  const line = csvStdout
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  if (!line) return null;
  const parts = line.split(",").map((part) => part.trim().replace(/^"(.*)"$/u, "$1").trim());
  const sid = parts.at(-1) ?? "";
  return WINDOWS_SID_PATTERN.test(sid) ? sid : null;
}

/** Fail-closed evaluation of a Windows NTFS ACL snapshot from GetAccessControl. */
export function evaluateWindowsAclAudit(
  audit: WindowsAclAuditSnapshot,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const me = audit.me?.trim().toUpperCase() ?? "";
  const owner = audit.owner?.trim().toUpperCase() ?? "";
  if (!WINDOWS_SID_PATTERN.test(me) || !WINDOWS_SID_PATTERN.test(owner)) {
    return { ok: false, reason: "Invalid or missing Windows owner SID." };
  }
  if (owner !== me) {
    return { ok: false, reason: "The terminal host folder is not private (owned by another user)." };
  }
  if (audit.protected !== true) {
    return { ok: false, reason: "The terminal host folder is not private (ACL inheritance is enabled)." };
  }
  if (!Array.isArray(audit.rules) || audit.rules.length === 0) {
    return { ok: false, reason: "The terminal host folder is not private (empty ACL)." };
  }
  for (const rule of audit.rules) {
    const ruleType = String(rule?.type ?? "").trim().toLowerCase();
    if (ruleType !== "allow") continue;
    const sid = String(rule?.sid ?? "").trim();
    if (!isAllowedWindowsPrivateSid(sid, me)) {
      return {
        ok: false,
        reason: `The terminal host folder is not private (unexpected Allow ACE for ${sid || "unknown"}).`,
      };
    }
  }
  return { ok: true };
}

const POWERSHELL_AUDIT_SCRIPT = [
  "$a=[System.IO.Directory]::GetAccessControl($env:ORVLET_ACL_PATH)",
  "$me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  "$rules=@($a.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])|ForEach-Object{@{sid=$_.IdentityReference.Value;type=\"$($_.AccessControlType)\"}})",
  "@{me=$me;owner=$a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;protected=$a.AreAccessRulesProtected;rules=$rules}|ConvertTo-Json -Depth 4 -Compress",
].join(";");

export function buildWindowsAclAuditEncodedCommand(): string {
  return Buffer.from(POWERSHELL_AUDIT_SCRIPT, "utf16le").toString("base64");
}

function buildSanitizedAclEnv(dir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ORVLET_ACL_PATH: dir };
  delete env.PSModulePath;
  delete env.PSMODULEPATH;
  return env;
}

/**
 * Hardens (when requested) and audits a Windows directory via `icacls` and PowerShell SID rules.
 * Always fails closed on symlinks/junctions, foreign Allow ACEs, enabled inheritance, or tool errors.
 */
export async function hardenAndVerifyWindowsPrivateDir(
  dir: string,
  options: { readonly harden?: boolean; readonly exec?: WindowsAclExec } = {},
): Promise<void> {
  const run = options.exec ?? defaultExec;
  const tools = windowsAclToolPaths();
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("The terminal host folder is not private (not a directory).");
  }
  if (options.harden) {
    const whoami = await run(tools.whoami, ["/user", "/fo", "csv", "/nh"], {
      timeoutMs: ACL_COMMAND_TIMEOUT_MS,
    });
    const sid = parseWhoamiUserSid(whoami.stdout);
    if (!sid) {
      throw new Error("The terminal host folder is not private (could not resolve Windows user SID).");
    }
    await run(
      tools.icacls,
      [
        dir,
        "/inheritance:r",
        "/grant:r",
        `*${sid}:(OI)(CI)F`,
        "/grant:r",
        `*${WINDOWS_SYSTEM_SID}:(OI)(CI)F`,
        "/grant:r",
        `*${WINDOWS_ADMINISTRATORS_SID}:(OI)(CI)F`,
      ],
      { timeoutMs: ACL_COMMAND_TIMEOUT_MS },
    );
    // An elevated process creates folders owned by BUILTIN\Administrators; the audit requires the
    // current user as owner, so the hardened folder is given to the user (its own SID, always allowed).
    await run(tools.icacls, [dir, "/setowner", `*${sid}`], { timeoutMs: ACL_COMMAND_TIMEOUT_MS });
  }
  const auditOut = await run(
    tools.powershell,
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", buildWindowsAclAuditEncodedCommand()],
    { env: buildSanitizedAclEnv(dir), timeoutMs: ACL_COMMAND_TIMEOUT_MS },
  );
  let parsed: WindowsAclAuditSnapshot;
  try {
    parsed = JSON.parse(auditOut.stdout.trim()) as WindowsAclAuditSnapshot;
  } catch {
    throw new Error("The terminal host folder is not private (unparseable Windows ACL audit).");
  }
  const verdict = evaluateWindowsAclAudit(parsed);
  if (!verdict.ok) throw new Error(verdict.reason);
}

/**
 * Cross-platform private folder guard: POSIX 0700 + uid check on macOS/Linux; NTFS ACL hardening
 * and SID audit on Windows.
 */
export async function ensurePrivateDirectory(
  dir: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly hardenWindows?: boolean;
    readonly exec?: WindowsAclExec;
  } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (platform === "win32") {
    await hardenAndVerifyWindowsPrivateDir(dir, {
      harden: options.hardenWindows === true,
      ...(options.exec ? { exec: options.exec } : {}),
    });
    return;
  }
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("The terminal host folder is not private (not a directory).");
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : info.uid;
  if (info.uid !== uid) {
    throw new Error("The terminal host folder is not private (owned by another user).");
  }
  if ((info.mode & 0o077) !== 0) {
    throw new Error("The terminal host folder is not private (group or other access).");
  }
}

export function isValidWindowsNamedPipePath(value: string): boolean {
  return WINDOWS_PIPE_PATH_PATTERN.test(value);
}

export function buildWindowsTerminalHostPipePath(randomHex?: string): string {
  const suffix = randomHex ?? randomBytes(16).toString("hex");
  const candidate = `\\\\.\\pipe\\orvlet-th-${suffix}`;
  if (!isValidWindowsNamedPipePath(candidate)) {
    throw new Error("Invalid Windows terminal host pipe suffix.");
  }
  return candidate;
}

export function computeTerminalHostClientProof(
  token: string,
  serverNonce: string,
  clientNonce: string,
): string {
  return createHmac("sha256", token)
    .update(`orvlet-th-v3:client:${serverNonce}:${clientNonce}`)
    .digest("hex");
}

export function computeTerminalHostServerProof(
  token: string,
  serverNonce: string,
  clientNonce: string,
): string {
  return createHmac("sha256", token)
    .update(`orvlet-th-v3:server:${serverNonce}:${clientNonce}`)
    .digest("hex");
}

export function verifyTerminalHostProof(expectedHex: string, receivedHex: string): boolean {
  if (!HEX_64_PATTERN.test(expectedHex) || !HEX_64_PATTERN.test(receivedHex)) return false;
  return timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(receivedHex, "hex"));
}
