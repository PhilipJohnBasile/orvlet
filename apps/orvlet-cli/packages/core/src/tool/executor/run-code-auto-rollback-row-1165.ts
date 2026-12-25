import {
  isFileSystemPortError,
  type FileSystemPort,
  type FileSystemRevision,
} from "@orvlet/contracts";
import { createStructuredPatch } from "../diff.js";
import type {
  NestedToolCallResult,
  NestedToolFileMutation,
  ToolCheckpointHistoryEntry,
} from "../types.js";
import {
  groupMutations,
  toCheckpointMutation,
  parseMutation,
  isRecord,
} from "./run-code-mutation-projection.js";

export type RunCodeFileMutation = NestedToolFileMutation;
export type RunCodeCheckpointHistoryEntry = ToolCheckpointHistoryEntry;

export interface RunCodeAutoRollbackResult {
  checkpointHistory: RunCodeCheckpointHistoryEntry[];
  restoredFileCount: number;
  skippedFileCount: number;
  failedFileCount: number;
  summary: string;
}

export function captureRunCodeFileMutationHistory(input: {
  calls: readonly NestedToolCallResult[];
  workingDirectory: string;
  workspaceRoot: string;
}): { checkpointHistory: RunCodeCheckpointHistoryEntry[]; skippedFileCount: number } {
  const { grouped, invalidPathCount } = groupMutations(input.calls, input.workingDirectory, input.workspaceRoot);
  const valid = grouped.filter((mutation) => mutation.chainValid && mutation.originalFile !== mutation.content);
  return {
    checkpointHistory:
      valid.length > 0
        ? [{ reason: "nested_tool_mutations", checkpointFiles: valid.map(toCheckpointMutation) }]
        : [],
    skippedFileCount: invalidPathCount + grouped.filter((mutation) => !mutation.chainValid).length,
  };
}

interface AppliedRollback {
  absolutePath: string;
  filePath: string;
  failedContent: string | null;
  restoredContent: string | null;
  encoding?: Awaited<ReturnType<FileSystemPort["readTextFile"]>>["encoding"];
  lineEndings?: Awaited<ReturnType<FileSystemPort["readTextFile"]>>["lineEndings"];
  operation: "replace" | "remove" | "create";
  resultingRevision?: FileSystemRevision;
}

/** Extract only the file snapshots understood by the existing workspace checkpoint format. */
export function nestedRunCodeFileMutations(output: unknown): RunCodeFileMutation[] {
  if (!isRecord(output)) return [];
  const multi = output.checkpointFiles;
  if (Array.isArray(multi)) {
    const parsed = multi.map(parseMutation);
    return parsed.every((entry): entry is RunCodeFileMutation => entry !== undefined) ? parsed : [];
  }
  const single = parseMutation(output);
  return single ? [single] : [];
}

/**
 * Reverses only this RunCode call's successful, checkpoint-shaped nested file mutations. Paths
 * with a broken change chain, unreadable content, or content that no longer matches are preserved.
 */
export async function rollbackRunCodeFileMutations(input: {
  calls: readonly NestedToolCallResult[];
  fileSystemPort?: FileSystemPort;
  workingDirectory: string;
  workspaceRoot: string;
  signal?: AbortSignal;
}): Promise<RunCodeAutoRollbackResult> {
  const empty: RunCodeAutoRollbackResult = {
    checkpointHistory: [],
    restoredFileCount: 0,
    skippedFileCount: 0,
    failedFileCount: 0,
    summary: "",
  };
  const { grouped, invalidPathCount } = groupMutations(input.calls, input.workingDirectory, input.workspaceRoot);
  const invalidChainCount = grouped.filter((mutation) => !mutation.chainValid).length;
  const validMutations = grouped.filter((mutation) => mutation.chainValid && mutation.originalFile !== mutation.content);
  if (validMutations.length === 0) {
    const skippedFileCount = invalidPathCount + invalidChainCount;
    return {
      ...empty,
      skippedFileCount,
      ...(skippedFileCount > 0
        ? { summary: `Automatic rollback skipped ${skippedFileCount} file mutation${skippedFileCount === 1 ? "" : "s"} because its file history could not be verified.` }
        : {}),
    };
  }

  const mutations = validMutations.map(toCheckpointMutation);
  if (!input.fileSystemPort) {
    return {
      checkpointHistory: [{ reason: "nested_tool_mutations", checkpointFiles: mutations }],
      restoredFileCount: 0,
      skippedFileCount: invalidPathCount + invalidChainCount + validMutations.length,
      failedFileCount: 0,
      summary: `Automatic rollback could not run; ${validMutations.length} changed file${validMutations.length === 1 ? " was" : "s were"} preserved because file access is unavailable.`,
    };
  }
  if (input.fileSystemPort.supportsConditionalMutations !== true) {
    return {
      checkpointHistory: [{ reason: "nested_tool_mutations", checkpointFiles: mutations }],
      restoredFileCount: 0,
      skippedFileCount: invalidPathCount + invalidChainCount + validMutations.length,
      failedFileCount: 0,
      summary: `Automatic rollback was skipped; ${validMutations.length} changed file${validMutations.length === 1 ? " was" : "s were"} preserved because this filesystem does not guarantee conditional writes and removes.`,
    };
  }

  const rollbackCandidates = validMutations;
  const applied: AppliedRollback[] = [];
  let skippedFileCount = invalidPathCount + invalidChainCount;
  let failedFileCount = 0;
  let writeFailed = false;
  let conditionalRemoveUnavailableCount = 0;

  for (const mutation of rollbackCandidates) {
    // Removing a nested create needs a conditional unlink. Restoring a nested delete
    // also needs one if a later rollback step fails and must be compensated.
    if (
      input.fileSystemPort.supportsConditionalRemove !== true &&
      (mutation.originalFile === null || mutation.content === null)
    ) {
      skippedFileCount += 1;
      conditionalRemoveUnavailableCount += 1;
      continue;
    }
    try {
      const current = await readCurrent(input.fileSystemPort, mutation.absolutePath, input.signal);
      if (!current.ok) {
        if (current.reason === "missing" && mutation.content === null) {
          // A nested delete is already in its expected state. Restoring its previous contents is
          // still safe, but only an exclusive create may bring that file back.
          const created = await writeFile(
            input.fileSystemPort,
            mutation.absolutePath,
            mutation.originalFile,
            undefined,
            input.signal,
          );
          applied.push({
            absolutePath: mutation.absolutePath,
            filePath: mutation.filePath,
            failedContent: null,
            restoredContent: mutation.originalFile,
            operation: "create",
            ...(created ? { resultingRevision: created } : {}),
          });
          continue;
        }
        skippedFileCount += 1;
        continue;
      }
      if (current.content !== mutation.content) {
        skippedFileCount += 1;
        continue;
      }
      if (mutation.originalFile === null) {
        if (!current.revision) {
          skippedFileCount += 1;
          continue;
        }
        await input.fileSystemPort.removeFile(
          { path: mutation.absolutePath, expectedRevision: current.revision, missingOk: false },
          { signal: input.signal },
        );
        applied.push({
          absolutePath: mutation.absolutePath,
          filePath: mutation.filePath,
          failedContent: mutation.content,
          restoredContent: null,
          encoding: current.encoding,
          lineEndings: current.lineEndings,
          operation: "remove",
        });
      } else {
        if (!current.revision) {
          skippedFileCount += 1;
          continue;
        }
        const written = await input.fileSystemPort.writeTextFile(
          {
            path: mutation.absolutePath,
            content: mutation.originalFile,
            atomic: true,
            expectedRevision: current.revision,
            encoding: current.encoding,
            lineEndings: current.lineEndings,
          },
          { signal: input.signal },
        );
        applied.push({
          absolutePath: mutation.absolutePath,
          filePath: mutation.filePath,
          failedContent: mutation.content,
          restoredContent: mutation.originalFile,
          encoding: current.encoding,
          lineEndings: current.lineEndings,
          operation: "replace",
          ...(written.revision ? { resultingRevision: written.revision } : {}),
        });
      }
    } catch {
      failedFileCount += 1;
      writeFailed = true;
      break;
    }
  }

  if (writeFailed) {
    for (const entry of [...applied].reverse()) {
      try {
      await compensateRollback(input.fileSystemPort, entry, input.signal);
      } catch {
        failedFileCount += 1;
      }
    }
  }

  const rollbackCheckpointFiles: RunCodeFileMutation[] = [];
  for (const entry of applied) {
    const current = await readCurrent(input.fileSystemPort, entry.absolutePath, input.signal);
    if (
      (current.ok && current.content === entry.restoredContent) ||
      (!current.ok && current.reason === "missing" && entry.restoredContent === null)
    ) {
      rollbackCheckpointFiles.push({
        filePath: entry.filePath,
        originalFile: entry.failedContent,
        content: entry.restoredContent,
        structuredPatch: createStructuredPatch({
          filePath: entry.filePath,
          oldContent: entry.failedContent ?? "",
          newContent: entry.restoredContent ?? "",
        }),
      });
    } else if (!writeFailed) {
      skippedFileCount += 1;
    }
  }

  const restoredFileCount = rollbackCheckpointFiles.length;
  const checkpointHistory: RunCodeCheckpointHistoryEntry[] = [
    { reason: "nested_tool_mutations", checkpointFiles: mutations },
    ...(rollbackCheckpointFiles.length > 0
      ? [{ reason: "automatic_rollback" as const, checkpointFiles: rollbackCheckpointFiles }]
      : []),
  ];
  const total = mutations.length;
  const manualRecovery =
    conditionalRemoveUnavailableCount > 0
      ? ` ${conditionalRemoveUnavailableCount} file${conditionalRemoveUnavailableCount === 1 ? " was" : "s were"} preserved because conditional deletion is unavailable; use the workspace checkpoint for manual recovery.`
      : "";
  const summary = writeFailed
    ? `Automatic rollback restored ${restoredFileCount} of ${total} changed file${total === 1 ? "" : "s"}; ${failedFileCount} filesystem operation${failedFileCount === 1 ? "" : "s"} failed.`
    : `Automatic rollback restored ${restoredFileCount} of ${total} changed file${total === 1 ? "" : "s"}; ${skippedFileCount} file${skippedFileCount === 1 ? " was" : "s were"} preserved because the current state could not be verified.`;

  return {
    checkpointHistory,
    restoredFileCount,
    skippedFileCount,
    failedFileCount,
    summary: summary + manualRecovery,
  };
}

async function readCurrent(
  fileSystemPort: FileSystemPort,
  path: string,
  signal?: AbortSignal,
): Promise<
  | {
      ok: true;
      content: string;
      revision?: FileSystemRevision;
      encoding?: Awaited<ReturnType<FileSystemPort["readTextFile"]>>["encoding"];
      lineEndings?: Awaited<ReturnType<FileSystemPort["readTextFile"]>>["lineEndings"];
    }
  | { ok: false; reason: "missing" | "unreadable" }
> {
  try {
    const current = await fileSystemPort.readTextFile({ path }, { signal });
    return {
      ok: true,
      content: current.content,
      ...(current.revision ? { revision: current.revision } : {}),
      encoding: current.encoding,
      lineEndings: current.lineEndings,
    };
  } catch (error) {
    return {
      ok: false,
      reason: isFileSystemPortError(error) && error.code === "not_found" ? "missing" : "unreadable",
    };
  }
}

async function writeFile(
  fileSystemPort: FileSystemPort,
  path: string,
  content: string | null,
  revision: FileSystemRevision | undefined,
  signal?: AbortSignal,
): Promise<FileSystemRevision | undefined> {
  if (content === null) {
    if (!revision) throw new Error("The file changed before it could be removed safely.");
    await fileSystemPort.removeFile({ path, expectedRevision: revision }, { signal });
    return undefined;
  }
  const result = await fileSystemPort.writeTextFile(
    {
      path,
      content,
      atomic: true,
      ...(revision ? { expectedRevision: revision } : { exclusive: true }),
    },
    { signal },
  );
  return result.revision;
}

async function compensateRollback(
  fileSystemPort: FileSystemPort,
  entry: AppliedRollback,
  signal?: AbortSignal,
): Promise<void> {
  if (entry.operation === "remove") {
    if (entry.failedContent === null) return;
    await fileSystemPort.writeTextFile(
      {
        path: entry.absolutePath,
        content: entry.failedContent,
        atomic: true,
        exclusive: true,
        encoding: entry.encoding,
        lineEndings: entry.lineEndings,
      },
      { signal },
    );
    return;
  }
  if (entry.operation === "create") {
    if (!entry.resultingRevision) throw new Error("The restored file revision is unavailable.");
    await fileSystemPort.removeFile(
      { path: entry.absolutePath, expectedRevision: entry.resultingRevision },
      { signal },
    );
    return;
  }
  if (!entry.resultingRevision || entry.failedContent === null) {
    throw new Error("The restored file revision is unavailable.");
  }
  await fileSystemPort.writeTextFile(
    {
      path: entry.absolutePath,
      content: entry.failedContent,
      atomic: true,
      expectedRevision: entry.resultingRevision,
      encoding: entry.encoding,
      lineEndings: entry.lineEndings,
    },
    { signal },
  );
}
