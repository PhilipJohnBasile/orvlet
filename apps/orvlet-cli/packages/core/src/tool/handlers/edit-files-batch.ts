import { posix, resolve, win32 } from "node:path";
import { z } from "zod";
import { batchEditPaths } from "../batch-edit-paths.js";
import { editFilesBatch } from "@orvlet/shared/agent-harness-guards";
import { isSecretFilePath } from "@orvlet/shared";
import { massDeletionRefusal } from "../edit-deletion-guard.js";
import { loadBatchEditSyntax } from "../batch-edit-syntax.js";
import { resolveFileRulePolicy } from "../apply-patch/rule-policy.js";
import {
  commitPlannedChanges, describeChanges, findPathOutsideWorkspace, plannedTextHash, staleReadMessage, toolTrace,
  type PlannedFileChange,
} from "../multi-file-change.js";
import { MultiFileCheckpointEntrySchema, type FileSystemReadTextResult } from "@orvlet/contracts";
import type { ToolEntry, ToolHandler, ToolHandlerFailure } from "../types.js";
import { applyPatchToolEntry } from "./apply-patch.js";

const inputSchema = z.strictObject({
  edits: z.array(z.strictObject({
    path: z.string().min(1).max(512),
    search: z.string().min(1).max(2 * 1024 * 1024),
    replace: z.string().max(2 * 1024 * 1024),
  })).min(1).max(256),
});

const outputSchema = z.strictObject({
  changedPaths: z.array(z.string()),
  checkpointFiles: z.array(MultiFileCheckpointEntrySchema),
});

function failure(message: string): ToolHandlerFailure {
  return { result: false, errorCode: 1, message };
}

const handler: ToolHandler = async (input, context) => {
  const { edits } = inputSchema.parse(input);
  const port = context.fileSystemPort;
  if (!port?.supportsConditionalMutations) return failure("Batch editing requires revision-checked filesystem writes.");
  const paths = batchEditPaths({ edits });
  if (paths.some(path => win32.isAbsolute(path) || posix.normalize(path) !== path || path.includes("\\") || path.split("/").some(part => part === ".." || part.toLowerCase() === ".git"))) {
    return failure("Batch edits require relative, normalized file paths.");
  }
  const trace = toolTrace(context);
  const options = { signal: context.abortSignal };
  const reads = new Map<string, FileSystemReadTextResult>();
  const identities = new Set<string>();
  let totalBytes = 0;
  const targets = [];
  let physicalDirectory: string | undefined;
  for (const displayPath of paths) {
    const path = resolve(context.workingDirectory, displayPath);
    const info = await port.stat({ path, trace }, options);
    const realPath = info.realPath ?? path;
    if (info.kind !== "file" || isSecretFilePath(path) || isSecretFilePath(realPath) || (info.linkCount ?? 1) > 1) {
      return failure(`Cannot batch edit ${displayPath}.`);
    }
    if (realPath !== path) {
      physicalDirectory ??= (await port.stat({ path: context.workingDirectory, trace }, options)).realPath;
      if (!physicalDirectory || resolve(physicalDirectory, displayPath) !== realPath) {
        return failure(`Cannot batch edit a symbolic alias: ${displayPath}.`);
      }
    }
    const identity = info.fileId ?? realPath;
    if (identities.has(identity)) return failure("Multiple edit paths identify the same file.");
    identities.add(identity);
    totalBytes += info.sizeBytes;
    if (totalBytes > 8 * 1024 * 1024 || info.sizeBytes > 2 * 1024 * 1024) return failure("Batch input is too large.");
    targets.push({ path, realPath, displayPath });
  }
  const outside = await findPathOutsideWorkspace(context, targets);
  if (outside) return failure(outside);
  for (const { realPath, displayPath } of targets) {
    const read = await port.readTextFile({ path: realPath, trace, maxBytes: 2 * 1024 * 1024 }, options);
    if (read.truncated || !read.revision) return failure(`Cannot read a complete revision of ${displayPath}.`);
    // A text adapter can normalize mixed line endings. Refuse a snapshot that cannot restore the exact bytes.
    const hash = plannedTextHash(read.content, read);
    if (!hash || read.revision.hash !== hash) return failure(`Cannot restore byte-identical content for ${displayPath}.`);
    const stale = staleReadMessage(context, realPath, read);
    if (stale) return failure(stale);
    reads.set(displayPath, read);
  }
  const originals = new Map(Array.from(reads, ([path, read]) => [path, read.content]));
  const staged = editFilesBatch(originals, edits, await loadBatchEditSyntax(paths));
  if (!staged.ok) return failure(`Batch edit refused: ${staged.reason}.`);
  const changes: PlannedFileChange[] = staged.changedPaths.map(displayPath => {
    const read = reads.get(displayPath)!;
    return { path: read.path, displayPath, before: read.content, after: staged.files.get(displayPath)!, read };
  });
  for (const change of changes) {
    const refusal = massDeletionRefusal(change.before!, change.after!);
    if (refusal) return failure(refusal);
  }
  const checkpointFiles = describeChanges(changes);
  const commit = await commitPlannedChanges(context, changes);
  if (!commit.ok) return failure(commit.message);
  return { changedPaths: staged.changedPaths, checkpointFiles };
};

export const editFilesBatchEntry: ToolEntry = {
  ...applyPatchToolEntry,
  capability: "Apply exact replacements to existing workspace files as a batch",
  metadata: {
    ...applyPatchToolEntry.metadata, name: "edit_files_batch",
    description: "Apply unique search/replace edits to existing JS, TS, JSON, Python or text files. Every edited file must pass validation before any write.",
  },
  handler, inputSchema: z.toJSONSchema(inputSchema), runtimeInputSchema: inputSchema,
  outputSchema: z.toJSONSchema(outputSchema), runtimeOutputSchema: outputSchema, validateInput: undefined,
  permission: { ...applyPatchToolEntry.permission, reason: "Batch edit changes existing workspace files" },
  cancellation: { ...applyPatchToolEntry.cancellation, userVisibleMessage: "Batch edit was cancelled" },
  formatModelContent: output => JSON.stringify({ changedPaths: (output as { changedPaths: string[] }).changedPaths }),
  resolvePermissionRulePolicy: (input, context) => {
    return resolveFileRulePolicy(batchEditPaths(input), context?.workingDirectory, "edit_files_batch");
  },
};
