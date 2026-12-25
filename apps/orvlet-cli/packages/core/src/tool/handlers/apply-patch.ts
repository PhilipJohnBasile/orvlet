// ============================================================
// ApplyPatch Tool Handler (specs/patch-and-structural-edit-tools.md)
// ============================================================

import {
  ApplyPatchFailureCode,
  ApplyPatchInputJsonSchema,
  ApplyPatchInputSchema,
  ApplyPatchOutputJsonSchema,
  ApplyPatchOutputSchema,
  CoreErrorType,
  createCoreError,
  type ApplyPatchFileChange,
  type ApplyPatchOutput,
} from "@orvlet/contracts";
import { applyHunks } from "../apply-patch/apply.js";
import { resolvePatchRulePolicy } from "../apply-patch/rule-policy.js";
import { countPatchLines, createStructuredPatch } from "../diff.js";
import { parsePatch, PatchParseError, type PatchOperation } from "../apply-patch/parse.js";
import { createPatchJournal } from "../apply-patch/journal.js";
import { applyPatchInputLimitError, patchOperationsLimitError, patchTextLimitError } from "../apply-patch/limits.js";
import {
  commitPlannedChanges,
  describeChanges,
  findPathOutsideWorkspace,
  pathExists,
  readExistingText,
  staleReadMessage,
  type PlannedFileChange,
} from "../multi-file-change.js";
import { isSecretFilePath } from "@orvlet/shared";
import { resolveWorkspacePath } from "../path-policy.js";
import type {
  ToolEntry,
  ToolExecutionContext,
  ToolHandler,
  ToolHandlerFailure,
  ToolInputValidationResult,
} from "../types.js";

export const APPLY_PATCH_TOOL_NAME = "ApplyPatch";

const APPLY_PATCH_DESCRIPTION = [
  "Applies a patch that adds, updates, moves or deletes files. Use it for multi-file changes.",
  "",
  "Format (every patch must follow it exactly):",
  "*** Begin Patch",
  "*** Add File: path/new.txt",
  "+each line of the new file starts with +",
  "*** Update File: path/existing.py",
  "*** Move to: path/renamed.py   (optional)",
  "@@ def function_to_change():   (optional line from the file that locates the hunk)",
  " unchanged context line (starts with a space)",
  "-removed line",
  "+added line",
  "*** Delete File: path/old.txt",
  "*** End Patch",
  "",
  "- Include about 3 unchanged lines of context before and after each change; copy them exactly from the file.",
  "- Paths are relative to the working directory and must stay inside the project.",
  "- The patch is all or nothing: if any file or hunk fails, no file is changed.",
].join("\n");

const FRESHNESS_SUFFIX = " (file state is current in your context — no need to Read it back)";

function failure(errorCode: number, message: string): ToolHandlerFailure {
  return { result: false, errorCode, message };
}

interface ResolvedOperation {
  operation: PatchOperation;
  path: string;
  movePath?: string;
}

function resolvePath(context: ToolExecutionContext, inputPath: string): string {
  return resolveWorkspacePath({
    inputPath,
    operation: "write",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });
}

function fileChange(
  base: Pick<ApplyPatchFileChange, "filePath" | "type" | "movePath">,
  before: string,
  after: string,
): ApplyPatchFileChange {
  const structuredPatch = createStructuredPatch({ filePath: base.movePath ?? base.filePath, oldContent: before, newContent: after });
  return { ...base, structuredPatch, ...countPatchLines(structuredPatch) };
}

function summaryLine(change: ApplyPatchFileChange): string {
  if (change.type === "move") return `R ${change.filePath} -> ${change.movePath}`;
  const letter = change.type === "add" ? "A" : change.type === "delete" ? "D" : "M";
  return `${letter} ${change.filePath}`;
}

/** Resolves paths and rejects duplicates; a failure message or the resolved operations. */
function resolveOperations(
  context: ToolExecutionContext,
  operations: readonly PatchOperation[],
): ResolvedOperation[] | ToolHandlerFailure {
  const seen = new Set<string>();
  const resolved: ResolvedOperation[] = [];
  for (const operation of operations) {
    const path = resolvePath(context, operation.path);
    const movePath = operation.type === "update" && operation.movePath ? resolvePath(context, operation.movePath) : undefined;
    for (const [absolute, shown] of [[path, operation.path], ...(movePath ? [[movePath, (operation as { movePath: string }).movePath]] : [])] as const) {
      if (seen.has(absolute)) {
        return failure(ApplyPatchFailureCode.INVALID_PATCH, `${shown} appears more than once in the patch. Name each file once.`);
      }
      seen.add(absolute);
    }
    resolved.push({ operation, path, ...(movePath ? { movePath } : {}) });
  }
  return resolved;
}

async function planChanges(
  context: ToolExecutionContext,
  resolved: readonly ResolvedOperation[],
): Promise<{ changes: PlannedFileChange[]; files: ApplyPatchFileChange[] } | ToolHandlerFailure> {
  const changes: PlannedFileChange[] = [];
  const files: ApplyPatchFileChange[] = [];
  for (const [index, { operation, path, movePath }] of resolved.entries()) {
    // Matching is synchronous; let other work of the agent run between files.
    if (index > 0) await new Promise<void>((done) => setImmediate(done));
    if (operation.type === "add") {
      if (await pathExists(context, path)) {
        return failure(ApplyPatchFailureCode.FILE_EXISTS, `Cannot add ${operation.path}: the file already exists. Use "*** Update File:" to change it.`);
      }
      changes.push({ path, displayPath: operation.path, before: null, after: operation.content });
      files.push(fileChange({ filePath: operation.path, type: "add" }, "", operation.content));
      continue;
    }
    const read = await readExistingText(context, path);
    if (!read) {
      return failure(
        ApplyPatchFailureCode.FILE_NOT_EXIST,
        `Cannot ${operation.type === "delete" ? "delete" : "update"} ${operation.path}: the file does not exist. Note: the working directory is ${context.workingDirectory}.`,
      );
    }
    if (read.truncated) {
      return failure(ApplyPatchFailureCode.UNSUPPORTED_FILE, `${operation.path} is too large to patch.`);
    }
    const stale = staleReadMessage(context, path, read);
    if (stale) return failure(ApplyPatchFailureCode.STALE_FILE, `${operation.path}: ${stale}`);
    if (operation.type === "delete") {
      changes.push({ path, displayPath: operation.path, before: read.content, after: null, read });
      files.push(fileChange({ filePath: operation.path, type: "delete" }, read.content, ""));
      continue;
    }
    if (path.endsWith(".ipynb")) {
      return failure(ApplyPatchFailureCode.UNSUPPORTED_FILE, `${operation.path} is a Jupyter Notebook. Use NotebookEdit to change it.`);
    }
    const applied = operation.hunks.length > 0 ? applyHunks(read.content, operation.hunks, operation.path) : { ok: true as const, content: read.content };
    if (!applied.ok) return failure(ApplyPatchFailureCode.HUNK_NOT_FOUND, applied.message);
    if (movePath && operation.movePath) {
      if (await pathExists(context, movePath)) {
        return failure(ApplyPatchFailureCode.FILE_EXISTS, `Cannot move ${operation.path} to ${operation.movePath}: the destination already exists.`);
      }
      changes.push({ path: movePath, displayPath: operation.movePath, before: null, after: applied.content, read });
      changes.push({ path, displayPath: operation.path, before: read.content, after: null, read });
      files.push(fileChange({ filePath: operation.path, type: "move", movePath: operation.movePath }, read.content, applied.content));
      continue;
    }
    changes.push({ path, displayPath: operation.path, before: read.content, after: applied.content, read });
    files.push(fileChange({ filePath: operation.path, type: "update" }, read.content, applied.content));
  }
  return { changes, files };
}

const applyPatchHandler: ToolHandler = async (input, context) => {
  const { patch_text } = ApplyPatchInputSchema.parse(input);
  if (!context.fileSystemPort) {
    throw createCoreError(CoreErrorType.ConfigurationError, "FileSystemPort is not configured for ApplyPatch tool", {
      context: { toolCallId: context.toolCallId, toolName: APPLY_PATCH_TOOL_NAME },
      recoverable: false,
    });
  }
  const tooLarge = patchTextLimitError(patch_text);
  if (tooLarge) return failure(ApplyPatchFailureCode.TOO_LARGE, tooLarge);
  let operations: PatchOperation[];
  try {
    operations = parsePatch(patch_text);
  } catch (error) {
    if (error instanceof PatchParseError) return failure(ApplyPatchFailureCode.INVALID_PATCH, `Invalid patch: ${error.message}`);
    throw error;
  }
  if (operations.length === 0) return failure(ApplyPatchFailureCode.EMPTY_PATCH, "The patch contains no file changes.");
  const tooMany = patchOperationsLimitError(operations);
  if (tooMany) return failure(ApplyPatchFailureCode.TOO_LARGE, tooMany);

  const resolved = resolveOperations(context, operations);
  if (!Array.isArray(resolved)) return resolved;
  // Credentials and secret files are refused outright: the ledger copies original bytes, and a patch
  // result would show their lines to the model (row 2360). Use Edit or Write, which ask first.
  for (const { operation, path, movePath } of resolved) {
    const shown = [[path, operation.path], ...(movePath && operation.type === "update" && operation.movePath ? [[movePath, operation.movePath]] : [])];
    for (const [absolute, display] of shown as [string, string][]) {
      if (isSecretFilePath(absolute)) {
        return failure(
          ApplyPatchFailureCode.SENSITIVE_PATH,
          `ApplyPatch does not change files that may hold credentials or secrets (${display}). Nothing was changed. Use Edit or Write for that file; they ask for approval first.`,
        );
      }
    }
  }
  const outside = await findPathOutsideWorkspace(
    context,
    resolved.flatMap(({ operation, path, movePath }) => [
      { path, displayPath: operation.path },
      ...(movePath && operation.type === "update" && operation.movePath ? [{ path: movePath, displayPath: operation.movePath }] : []),
    ]),
  );
  if (outside) return failure(ApplyPatchFailureCode.OUTSIDE_WORKSPACE, outside);

  // A run killed in the middle of its writes is undone first; the same patch sent again after a
  // completed run changes nothing (specs/patch-and-structural-edit-tools.md "Effect ledger").
  const journal = createPatchJournal(context.workspaceRoot ?? context.workingDirectory, patch_text);
  await journal.recover();
  if (await journal.alreadyApplied()) {
    return {
      files: [],
      structuredPatch: [],
      summary: "Already applied: every file of this patch is already in the state the patch produces, so nothing was changed.",
      checkpointFiles: [],
    } satisfies ApplyPatchOutput;
  }

  const planned = await planChanges(context, resolved);
  if ("result" in planned) return planned;

  await journal.begin(planned.changes.map((change) => change.path));
  const committed = await commitPlannedChanges(context, planned.changes);
  if (!committed.ok) {
    await journal.abandon();
    return failure(ApplyPatchFailureCode.IO_ERROR, committed.message);
  }
  await journal.commit();

  const files = planned.files;
  const output: ApplyPatchOutput = {
    files,
    structuredPatch: files.flatMap((file) => file.structuredPatch),
    summary: files.map(summaryLine).join("\n"),
    checkpointFiles: describeChanges(planned.changes),
  };
  return output;
};

/** Refuses an oversized patch before hooks, permission checks and approvals. */
function validateApplyPatchInput(input: unknown): ToolInputValidationResult {
  const message = applyPatchInputLimitError(input);
  return message ? failure(ApplyPatchFailureCode.TOO_LARGE, message) : { result: true };
}

function formatApplyPatchModelContent(output: unknown): string {
  const summary =
    typeof output === "object" && output !== null && typeof (output as { summary?: unknown }).summary === "string"
      ? (output as { summary: string }).summary
      : "";
  return `The patch was applied.${summary ? `\n${summary}` : ""}\n${FRESHNESS_SUFFIX.trim()}`;
}

export const applyPatchToolEntry: ToolEntry = {
  capability: "Apply a multi-file structured patch through the file-system adapter",
  metadata: {
    name: APPLY_PATCH_TOOL_NAME,
    description: APPLY_PATCH_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 60000,
    maxOutputBytes: 2_000_000,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
  },
  handler: applyPatchHandler,
  validateInput: validateApplyPatchInput,
  formatModelContent: formatApplyPatchModelContent,
  inputSchema: ApplyPatchInputJsonSchema,
  outputSchema: ApplyPatchOutputJsonSchema,
  runtimeInputSchema: ApplyPatchInputSchema,
  runtimeOutputSchema: ApplyPatchOutputSchema,
  resolvePermissionRulePolicy: (input, context) => resolvePatchRulePolicy(input, context?.workingDirectory),
  permission: {
    permission: "edit",
    reason: "ApplyPatch adds, changes, moves or deletes files through the file-system adapter",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["path"],
    alwaysAllowPatternSources: ["path"],
    denyPriority: "beforeAsk",
    // Project rules written for Edit (a path, a pattern, or all files) also cover patches.
    ruleKey: "Edit",
  },
  resultBudget: {
    maxInlineBytes: 2_000_000,
    maxModelBytes: 100_000,
    strategy: "truncate",
    preview: { maxBytes: 100_000, direction: "head" },
  },
  timeout: { defaultMs: 60000, maxMs: 60000, allowCallOverride: false },
  cancellation: {
    supported: true,
    cleanup: "bestEffort",
    userVisibleMessage: "ApplyPatch was cancelled before the file operations completed",
  },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
