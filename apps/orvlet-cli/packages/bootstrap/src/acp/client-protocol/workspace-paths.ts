// Path rules of the client protocol's filesystem and command methods (specs/client-protocol-extensions.md).
// A client path is checked before any I/O: it must be absolute and resolve, through symbolic links,
// inside the session's workspace folder; files that may hold secrets are never read, and the
// internals of `.git` and `.orvlet` are never written.
import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSecretFilePath } from "@orvlet/shared";
import { AcpError } from "../protocol.js";

/** Permission refusals of the client protocol (distinct from `-32602`, which is a malformed request). */
export const ACP_PERMISSION_DENIED = -32003;

export type PathRefusalReason =
  | "permission_rule"
  | "sandbox_unavailable"
  | "sandbox_read_only"
  | "sandbox_deny_read"
  | "outside_workspace"
  | "secret_file"
  | "protected_path"
  | "approval_required"
  | "too_large"
  | "not_absolute";

export function pathRefusal(reason: PathRefusalReason, message: string, data: Record<string, unknown> = {}): AcpError {
  return new AcpError(ACP_PERMISSION_DENIED, message, { reason, ...data });
}

export type PathAccess = "read" | "write";

/** The real path of `path`, or of its nearest existing ancestor with the missing rest appended. */
export async function realpathOfNearest(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    const parent = dirname(absolute);
    if (parent === absolute) return absolute;
    return join(await realpathOfNearest(parent), basename(absolute));
  }
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

const PROTECTED_SEGMENTS = new Set([".git", ".orvlet"]);

/** Does the workspace-relative path lie inside `.git` or `.orvlet`? */
export function isProtectedWorkspacePath(workspaceRoot: string, target: string): boolean {
  const rel = relative(workspaceRoot, target);
  if (rel === "" || rel.startsWith("..")) return false;
  return rel.split(sep).some((segment) => PROTECTED_SEGMENTS.has(segment));
}

export interface ResolvedWorkspacePath {
  /** The absolute path the client named, normalized. */
  path: string;
  /** Its real location (symbolic links resolved). */
  real: string;
  workspaceReal: string;
}

/**
 * Checks one client path against the workspace. Reads refuse secret files; writes refuse protected
 * paths. The caller checks the session mode for writes (`approval_required`).
 */
export async function resolveWorkspacePath(input: {
  workspaceRoot: string;
  path: string;
  access: PathAccess;
}): Promise<ResolvedWorkspacePath> {
  if (!isAbsolute(input.path)) throw pathRefusal("not_absolute", "The path must be absolute.");
  const path = resolve(input.path);
  const workspaceReal = await realpath(input.workspaceRoot);
  const real = await realpathOfNearest(path);
  if (!isInside(workspaceReal, real))
    throw pathRefusal("outside_workspace", `The path is outside the session's workspace: ${path}`);
  if (input.access === "read" && (isSecretFilePath(real) || isSecretFilePath(path)))
    throw pathRefusal("secret_file", "Files that may contain secrets cannot be read through the client protocol.");
  if (input.access === "write" && (isProtectedWorkspacePath(workspaceReal, real) || isProtectedWorkspacePath(resolve(input.workspaceRoot), path)))
    throw pathRefusal("protected_path", "The internals of .git and .orvlet cannot be changed through the client protocol.");
  return { path, real, workspaceReal };
}

/** Session modes in which a client may write without a per-change approval. */
export function writableWithoutApproval(modeId: string): boolean {
  return modeId === "edit" || modeId === "yolo";
}

export function assertSessionMayWrite(modeId: string): void {
  if (!writableWithoutApproval(modeId))
    throw pathRefusal(
      "approval_required",
      `In this session's mode (${modeId}) changes need approval. Switch the session to Edit automatically or Full access first.`,
      { mode: modeId },
    );
}
