// ============================================================
// Reads one user-supplied data file (an export or a feed) for campaign_report, campaign_change_file
// and merchant_feeds through the session's file-system port, with its SHA-256 and modification
// time so results can say exactly which version of the file they describe.
// ============================================================

import { createHash } from "node:crypto";
import { resolveWorkspacePath } from "../path-policy.js";
import type { ToolExecutionContext } from "../types.js";
import { decodeExportBytes } from "./delimited.js";

export interface UserDataFile {
  /** The path as the user or model gave it. */
  shown: string;
  path: string;
  text: string;
  sha256: string;
  modifiedAt: string | null;
  modifiedMs: number | null;
  sizeBytes: number;
}

export class UserDataFileError extends Error {}

export async function readUserDataFile(
  inputPath: string,
  context: ToolExecutionContext,
  options: { maxBytes: number; extensions: readonly string[]; toolName: string },
): Promise<UserDataFile> {
  const path = resolveWorkspacePath({
    inputPath,
    operation: "read",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });
  const dot = path.lastIndexOf(".");
  const extension = dot >= 0 ? path.slice(dot).toLowerCase() : "";
  if (!options.extensions.includes(extension)) {
    throw new UserDataFileError(`${options.toolName} reads ${options.extensions.join(", ")} files; ${inputPath} is not one of them.`);
  }
  const port = context.fileSystemPort;
  if (!port) throw new UserDataFileError(`${options.toolName} needs file access in this session.`);
  const trace = context.traceContext;
  let stat;
  try {
    stat = await port.stat({ path, ...(trace ? { trace } : {}) }, { signal: context.abortSignal });
  } catch (error) {
    throw new UserDataFileError(`${inputPath} could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (stat.kind === "directory") throw new UserDataFileError(`${inputPath} is a folder; name the file.`);
  if (stat.sizeBytes > options.maxBytes) {
    throw new UserDataFileError(`${inputPath} is larger than the ${Math.floor(options.maxBytes / (1024 * 1024))} MiB limit; it was not read.`);
  }
  const read = await port.readBinaryFile({ path, maxBytes: options.maxBytes, ...(trace ? { trace } : {}) }, { signal: context.abortSignal });
  const bytes = read.content;
  const modifiedMs = typeof stat.mtimeMs === "number" ? stat.mtimeMs : (read.revision?.mtimeMs ?? null);
  return {
    shown: inputPath,
    path,
    text: decodeExportBytes(bytes),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    modifiedAt: modifiedMs === null ? null : new Date(modifiedMs).toISOString(),
    modifiedMs,
    sizeBytes: bytes.byteLength,
  };
}
