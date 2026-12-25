// Shared helpers of the security workflow tools (specs/security-workflows.md): contained reads and
// writes of workspace files through the file-system port.

import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { isFileSystemPortError } from "@orvlet/contracts";
import { isInside, resolveRealPath, toolTrace } from "../multi-file-change.js";
import { resolveSecurityFilePath } from "../security-validation/files.js";
import type { ToolExecutionContext, ToolHandlerFailure } from "../types.js";

export const MAX_READ_BYTES = 1024 * 1024;

export function failure(message: string): ToolHandlerFailure {
  return { result: false, errorCode: 1, message };
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export type WorkspaceRead =
  | { status: "ok"; text: string; shown: string }
  | { status: "missing"; reason: string }
  | { status: "refused"; reason: string };

/** A text file inside the workspace (real path too), never one that may hold secrets. */
export async function readWorkspaceText(context: ToolExecutionContext, requested: string, maxBytes = MAX_READ_BYTES): Promise<WorkspaceRead> {
  const port = context.fileSystemPort;
  if (!port) return { status: "refused", reason: "No file access in this session." };
  const path = await resolveSecurityFilePath(context, requested, requested, "read");
  if ("error" in path) return { status: "refused", reason: path.error };
  try {
    const [realRoot, realTarget] = await Promise.all([
      resolveRealPath(port, context.workspaceRoot, context.abortSignal),
      resolveRealPath(port, path.absolute, context.abortSignal),
    ]);
    if (!isInside(realRoot, realTarget)) return { status: "refused", reason: `${path.shown} resolves outside the workspace through a symbolic link.` };
    const read = await port.readTextFile({ path: path.absolute, maxBytes, trace: toolTrace(context) }, { signal: context.abortSignal });
    if (read.truncated || read.sizeBytes > maxBytes) return { status: "refused", reason: `${path.shown} is larger than ${maxBytes} bytes.` };
    if (read.content.slice(0, 8192).includes("\0")) return { status: "refused", reason: `${path.shown} is a binary file.` };
    return { status: "ok", text: read.content, shown: path.shown };
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "not_found") return { status: "missing", reason: `${path.shown} does not exist.` };
    return { status: "refused", reason: `${path.shown} could not be read (${error instanceof Error ? error.message : String(error)}).` };
  }
}

/** Writes one workspace text file (parents created, atomic) after the containment check. */
export async function writeWorkspaceText(context: ToolExecutionContext, requested: string, content: string): Promise<{ shown: string } | { error: string }> {
  const port = context.fileSystemPort;
  if (!port) return { error: "No file access in this session." };
  const path = await resolveSecurityFilePath(context, requested, requested, "write");
  if ("error" in path) return path;
  const realRoot = await resolveRealPath(port, context.workspaceRoot, context.abortSignal);
  const realTarget = await resolveRealPath(port, path.absolute, context.abortSignal);
  if (!isInside(realRoot, realTarget) || realTarget === realRoot) {
    return { error: `${path.shown} resolves outside the workspace through a symbolic link; nothing was written.` };
  }
  if (context.abortSignal.aborted) return { error: "The call was cancelled before anything was written." };
  await port.writeTextFile({ path: path.absolute, content, createParents: true, atomic: true, trace: toolTrace(context) }, { signal: context.abortSignal });
  return { shown: path.shown };
}

/** A workspace-relative folder or file name that is safe to use as a path component. */
export function slug(text: string, fallback: string): string {
  const value = text.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 48);
  return value || fallback;
}

export function parentOf(shown: string): string {
  const dir = dirname(shown);
  return dir === "." ? "" : dir;
}
