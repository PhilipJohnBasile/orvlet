// All-or-nothing multi-file writes for ApplyPatch and ast_edit
// (specs/patch-and-structural-edit-tools.md, "Atomicity" and "Permissions, containment and secrets").
// Callers compute every file's new content first; this module checks containment, writes, and
// restores the files it already wrote when a later write fails.
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  isFileSystemPortError,
  type FileSystemPort,
  type MultiFileCheckpointEntry,
  type FileSystemReadTextResult,
  type TraceContext,
} from "@orvlet/contracts";
import { createStructuredPatch } from "./diff.js";
import {
  findLatestReadFileState,
  normalizeReadFileStateMtimeMs,
  readFileStateContentMatches,
  setReadFileStateEntry,
} from "./read-file-state.js";
import { createReadFileStateMetadataFromEntry } from "./read-file-state-metadata.js";
import type { ToolExecutionContext } from "./types.js";

export interface PlannedFileChange {
  /** Absolute path. */
  path: string;
  /** The path as the model wrote it, for messages and display. */
  displayPath: string;
  /** Content before the change; null when the file does not exist yet. */
  before: string | null;
  /** Content after the change; null removes the file. */
  after: string | null;
  /** The read that produced `before` (encoding, line endings, expected revision). */
  read?: FileSystemReadTextResult;
}


export type CommitResult = { ok: true } | { ok: false; message: string };

export function toolTrace(context: ToolExecutionContext): TraceContext {
  return {
    traceId: context.traceId,
    spanId: context.spanId,
    parentSpanId: context.parentSpanId,
    sessionId: context.sessionId,
    turnId: context.turnId,
  } as unknown as TraceContext;
}

export function isInside(root: string, path: string): boolean {
  if (path === root) return true;
  const rel = relative(root, path);
  return !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

/** The path with symbolic links of the path or its nearest existing parent resolved. */
export async function resolveRealPath(fileSystemPort: FileSystemPort, path: string, signal?: AbortSignal): Promise<string> {
  const missing: string[] = [];
  let current = path;
  for (;;) {
    try {
      const info = await fileSystemPort.stat({ path: current }, { signal });
      return join(info.realPath ?? current, ...[...missing].reverse());
    } catch (error) {
      if (!isFileSystemPortError(error) || error.code !== "not_found") throw error;
      const parent = dirname(current);
      if (parent === current) return path;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Null when every path resolves inside the workspace root or one of the project's additional
 * folders (specs/multi-folder-projects.md), after following symbolic links; otherwise the refusal
 * message naming the first path outside all of them.
 */
export async function findPathOutsideWorkspace(
  context: ToolExecutionContext,
  paths: readonly { path: string; displayPath: string; realPath?: string }[],
): Promise<string | null> {
  // Full access, or folders the user allowed outside the project (specs/tool-approvals.md, "Files
  // outside the project"), are the permission flow's decision; this is the second line of defense.
  const access = context.externalDirectoryAccess;
  if (access?.unrestricted) return null;
  const fileSystemPort = context.fileSystemPort!;
  const additional = await resolveProjectFolderRoots(context);
  const lexicalRoots = [context.workspaceRoot, ...additional];
  const realRoots = await Promise.all(
    lexicalRoots.map((root) => resolveRealPath(fileSystemPort, root, context.abortSignal)),
  );
  const allowed = await Promise.all(
    (access?.directories ?? []).map((directory) =>
      resolveRealPath(fileSystemPort, directory, context.abortSignal).catch(() => directory),
    ),
  );
  const described =
    additional.length > 0 ? `the project folders (${lexicalRoots.join(", ")})` : `the workspace (${context.workspaceRoot})`;
  for (const entry of paths) {
    const real = entry.realPath ?? await resolveRealPath(fileSystemPort, entry.path, context.abortSignal);
    if (allowed.some((directory) => isInside(directory, real))) continue;
    const lexicallyInside = [...lexicalRoots, ...realRoots].some((root) => isInside(root, entry.path));
    if (!lexicallyInside) {
      return `${entry.displayPath} is outside ${described} and its folder was not allowed. Ask the user to allow the folder, or change only files inside the project.`;
    }
    if (!realRoots.some((root) => isInside(root, real))) {
      return `${entry.displayPath} is outside ${described.replace(/ \(.*\)$/u, "")} (it resolves to ${real}) and its folder was not allowed. Ask the user to allow the folder, or change only files inside the project.`;
    }
  }
  return null;
}

/** The project's usable additional folders; none when the execution port cannot tell. */
async function resolveProjectFolderRoots(context: ToolExecutionContext): Promise<string[]> {
  const port = context.executionPort;
  if (!port?.resolveProjectFolders) return [];
  try {
    const state = await port.resolveProjectFolders({
      workspaceRoot: context.workspaceRoot,
      ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
    });
    return state.folders;
  } catch {
    return [];
  }
}

/** Reads a text file; null when it does not exist. */
export async function readExistingText(
  context: ToolExecutionContext,
  path: string,
): Promise<FileSystemReadTextResult | null> {
  try {
    return await context.fileSystemPort!.readTextFile({ path, trace: toolTrace(context) }, { signal: context.abortSignal });
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "not_found") return null;
    throw error;
  }
}

export async function pathExists(context: ToolExecutionContext, path: string): Promise<boolean> {
  try {
    await context.fileSystemPort!.stat({ path, trace: toolTrace(context) }, { signal: context.abortSignal });
    return true;
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "not_found") return false;
    throw error;
  }
}

/**
 * The stale-file message when the file was read in this task and changed on disk since; undefined
 * when it was never read (ApplyPatch does not require a Read) or is unchanged.
 */
export function staleReadMessage(context: ToolExecutionContext, path: string, current: FileSystemReadTextResult): string | undefined {
  const lastRead = findLatestReadFileState(context.readFileState, path);
  if (!lastRead || lastRead.isPartialView) return undefined;
  const currentMtime = normalizeReadFileStateMtimeMs(current.revision?.mtimeMs);
  const lastMtime = normalizeReadFileStateMtimeMs(lastRead.mtimeMs);
  const changed =
    (currentMtime !== undefined && lastMtime !== undefined && currentMtime > lastMtime) ||
    (lastRead.sizeBytes !== undefined && lastRead.sizeBytes !== current.sizeBytes);
  if (!changed) return undefined;
  if ((lastRead.offset ?? 1) <= 1 && lastRead.limit === undefined && readFileStateContentMatches(lastRead, current.content)) return undefined;
  return "File changed on disk since your last Read (for example by the user or a formatter). Read it again before writing.";
}

/** The byte hash the filesystem should produce for this text and its original write settings. */
export function plannedTextHash(content: string, read: FileSystemReadTextResult): string | undefined {
  if (!Buffer.isEncoding(read.encoding)) return undefined;
  const normalized = content.replaceAll("\r\n", "\n");
  const text = read.lineEndings === "CRLF" ? normalized.replaceAll("\n", "\r\n") : normalized;
  return `sha256:${createHash("sha256").update(Buffer.from(text, read.encoding as BufferEncoding)).digest("hex")}`;
}

type Revision = FileSystemReadTextResult["revision"];
interface CommittedChange { change: PlannedFileChange; revision?: Revision }

async function writeOne(context: ToolExecutionContext, change: PlannedFileChange, content: string, expectedRevision: Revision, signal?: AbortSignal) {
  return context.fileSystemPort!.writeTextFile(
    {
      path: change.path,
      content,
      ...(change.read?.encoding ? { encoding: change.read.encoding } : {}),
      ...(change.read?.lineEndings ? { lineEndings: change.read.lineEndings } : {}),
      createParents: change.before === null || change.after === null,
      atomic: true,
      ...(expectedRevision ? { expectedRevision } : {}),
      trace: toolTrace(context),
    },
    { signal },
  );
}

async function restore(context: ToolExecutionContext, done: readonly CommittedChange[]): Promise<string[]> {
  const failed: string[] = [];
  for (const { change, revision } of [...done].reverse()) {
    try {
      if (change.before === null) {
        await context.fileSystemPort!.removeFile({ path: change.path, missingOk: true, trace: toolTrace(context) });
      } else {
        await writeOne(context, change, change.before, revision);
      }
    } catch {
      failed.push(change.displayPath);
    }
  }
  return failed;
}

/**
 * Writes every change (new and updated files first, removals last). On the first failure the
 * files already changed are restored and the result names the failing file.
 */
export async function commitPlannedChanges(
  context: ToolExecutionContext,
  changes: readonly PlannedFileChange[],
): Promise<CommitResult> {
  const ordered = [...changes.filter((change) => change.after !== null), ...changes.filter((change) => change.after === null)];
  const done: CommittedChange[] = [];
  for (const change of ordered) {
    try {
      let revision: Revision;
      if (change.after === null) {
        await context.fileSystemPort!.removeFile({ path: change.path, trace: toolTrace(context) }, { signal: context.abortSignal });
      } else {
        // A new file (or a move destination, which carries its source's read) has no revision to expect.
        const result = await writeOne(context, change, change.after, change.before !== null ? change.read?.revision : undefined, context.abortSignal);
        revision = result.revision;
      }
      done.push({ change, revision });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // Some adapters report a failure after replacing the file (for example during the final stat).
      // Only adopt a write for recovery if the bytes still match this transaction's proposed change.
      let uncertain = false;
      if (change.before !== null && change.after !== null && !(isFileSystemPortError(error) && error.code === "stale_write")) {
        try {
          const observed = await context.fileSystemPort!.readTextFile({ path: change.path, trace: toolTrace(context) });
          const expectedHash = change.read && plannedTextHash(change.after, change.read);
          if (expectedHash && observed.revision?.hash === expectedHash && change.after !== change.before) {
            done.push({ change, revision: observed.revision });
          } else if (observed.content !== change.before || observed.revision?.hash !== change.read?.revision?.hash) {
            uncertain = true;
          }
        } catch { uncertain = true; }
      }
      const failedRestores = await restore(context, done);
      if (uncertain) failedRestores.push(change.displayPath);
      const restored =
        failedRestores.length ? `Could not safely restore: ${failedRestores.join(", ")}.` :
        done.length ? `The ${done.length} file(s) already written were restored.` : "No file was changed.";
      return { ok: false, message: `Could not write ${change.displayPath}: ${reason}. ${restored}` };
    }
  }
  for (const { change, revision } of done) {
    if (change.after !== null) recordReadState(context, change.path, change.after, revision);
  }
  return { ok: true };
}

function recordReadState(
  context: ToolExecutionContext,
  path: string,
  content: string,
  revision: FileSystemReadTextResult["revision"] | undefined,
): void {
  if (!context.readFileState) return;
  const entry = setReadFileStateEntry(context.readFileState, {
    path,
    content,
    offset: undefined,
    limit: undefined,
    isPartialView: false,
    readAt: new Date(),
    // Read-state entries name the tool family that produced them; a patch counts as an edit.
    sourceTool: "Edit",
    revisionId: revision?.id,
    mtimeMs: normalizeReadFileStateMtimeMs(revision?.mtimeMs),
    sizeBytes: revision?.sizeBytes ?? Buffer.byteLength(content, "utf8"),
  });
  if (!context.recordReadFileStateMetadata) return;
  const metadata = createReadFileStateMetadataFromEntry({
    completedAt: entry.readAt,
    entry,
    readFileState: context.readFileState,
    toolName: "Edit",
  });
  if (metadata) context.recordReadFileStateMetadata(metadata);
}

/** Checkpoint entries (before/after content and diff) of committed changes. */
export function describeChanges(changes: readonly PlannedFileChange[]): MultiFileCheckpointEntry[] {
  return changes.map((change) => ({
    filePath: change.path,
    originalFile: change.before,
    content: change.after,
    structuredPatch: createStructuredPatch({
      filePath: change.displayPath,
      oldContent: change.before ?? "",
      newContent: change.after ?? "",
    }),
  }));
}
