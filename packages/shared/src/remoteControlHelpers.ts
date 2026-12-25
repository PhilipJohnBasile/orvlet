// Pure helper functions for remote-control device naming and start-target validation
// (specs/remote-control.md). Re-exported from remoteControl.ts.
import { isRemoteWorkspaceIdentity } from "./remote-workspace-identity.js";

export const REMOTE_CONTROL_MAX_DEVICE_NAME_CHARS = 40;

const DEVICE_NAME_RULES: Array<[RegExp, string]> = [
  [/\biPhone\b/u, "iPhone"],
  [/\biPad\b/u, "iPad"],
  [/\bAndroid\b.*\bMobile\b/u, "Android phone"],
  [/\bAndroid\b/u, "Android tablet"],
  [/\bMacintosh\b/u, "Mac browser"],
  [/\bWindows\b/u, "Windows browser"],
  [/\bLinux\b/u, "Linux browser"],
];

/** A readable default name for a device from its user agent. Pure. */
export function deriveRemoteDeviceName(userAgent: string | undefined): string {
  const agent = userAgent ?? "";
  for (const [pattern, name] of DEVICE_NAME_RULES) {
    if (pattern.test(agent)) return name;
  }
  return "Browser";
}

/**
 * Why a project cannot be allowed for new tasks, or null when it can (specs/remote-control.md, "The
 * allowlist"). A remote project is allowed only by its remote workspace identity; a local one only
 * by an absolute path that is not a remote identity. Pure.
 */
export function remoteStartTargetProblem(target: { workspace: string; remote: boolean }): string | null {
  const workspace = target.workspace;
  if (!workspace.trim() || workspace.trim() !== workspace) return "This project has no workspace to allow.";
  if (target.remote) {
    return isRemoteWorkspaceIdentity(workspace)
      ? null
      : "This remote project has no workspace identity, so it cannot be allowed.";
  }
  if (isRemoteWorkspaceIdentity(workspace)) return "A local project cannot use a remote workspace identity.";
  return workspace.startsWith("/") ? null : "This project has no absolute folder path, so it cannot be allowed.";
}

/** Whether two start targets are the same project: same workspace key and same remote flag. Pure. */
export function sameRemoteStartTarget(
  a: { workspace: string; remote: boolean },
  b: { workspace: string; remote: boolean },
): boolean {
  return a.workspace === b.workspace && a.remote === b.remote;
}

/** One line, trimmed, printable, at most 40 characters; falls back when empty. Pure. */
export function normalizeRemoteDeviceName(name: string | undefined, fallback: string): string {
  const cleaned = (name ?? "")
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, REMOTE_CONTROL_MAX_DEVICE_NAME_CHARS)
    .trim();
  return cleaned || fallback;
}
