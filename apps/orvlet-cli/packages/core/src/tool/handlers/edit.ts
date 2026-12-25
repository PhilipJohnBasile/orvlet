/* eslint-disable max-lines -- Edit The tools need to concentrate on keeping text match, read-before-edit With the status of writing, avoid bugfix Distribution of extended behavior. */
// ============================================================
// Edit Tool Handler
// ============================================================

import { basename, dirname, extname } from "node:path";
import type {
  ReadFileStateEntry,
  ReadFileStateMap,
  ToolExecutionContext,
  ToolHandler,
  ToolHandlerFailure,
  ToolEntry,
} from "../types.js";
import {
  CoreErrorType,
  EditInputJsonSchema,
  EditInputSchema,
  EditOutputJsonSchema,
  EditOutputSchema,
  EditErrorCode,
  createCoreError,
  isFileSystemPortError,
  type EditInput,
  type EditOutput,
  type FileSystemReadTextResult,
  type FileSystemStatResult,
  type TraceContext,
} from "@orvlet/contracts";
import { createStructuredPatch } from "../diff.js";
import { massDeletionRefusal } from "../edit-deletion-guard.js";
import { stampMemoryOriginSessionId } from "../../memory/origin-session.js";
import {
  findEditMatch,
  normalizeLineEndings,
  normalizeReplacementForMatch,
  preserveQuoteStyle,
} from "../edit-matchers.js";
import {
  formatEditConfirmationSnippet,
  maybeAugmentOldStringForDeletion,
} from "../edit-qwen-helpers.js";
import { levenshteinDistance } from "../levenshtein.js";
import { resolveWorkspacePath } from "../path-policy.js";
import { formatFileSize } from "./read-pdf.js";
import {
  findEditableReadFileState,
  normalizeReadFileStateMtimeMs,
  readFileStateContentMatches,
  requestedPathField,
  setReadFileStateEntry,
} from "../read-file-state.js";
import { createReadFileStateMetadataFromEntry } from "../read-file-state-metadata.js";
import {
  attachToolExecutionTelemetry,
  elapsedMsSince,
  fileByteCount,
  workspaceKind,
} from "./tool-perf.js";

const EDIT_PROVIDER_DESCRIPTION = [
  "Performs exact string replacement in a file.",
  "",
  "- You must Read the file in this conversation before editing, or the call will fail.",
  "- `old_string` must match the file exactly, including indentation, and be unique — the edit fails otherwise. Strip the Read line prefix (line number + tab) before matching.",
  "- `replace_all: true` replaces every occurrence instead.",
].join("\n");
const NON_UNIQUE_OLD_STRING_MESSAGE =
  "old_string is not unique in the file. Provide more surrounding context or set replace_all to true.";
const MAX_EDIT_FILE_SIZE_BYTES = 1024 * 1024 * 1024;
const EDIT_NOT_READ_MESSAGE = "Cannot edit before reading the file; call Read first.";
const EDIT_STALE_MESSAGE =
  "File changed on disk since your last Read (for example by the user or a formatter). Read it again before editing.";
const EDIT_FRESHNESS_SUFFIX = " (file state is current in your context — no need to Read it back)";
const EDIT_NOTEBOOK_MESSAGE =
  "File is a Jupyter Notebook. Edit does not change .ipynb files; change the notebook JSON with a shell command or script instead.";
const EDIT_ESCAPE_NOTE =
  "\n(note: Edit also tried swapping \\uXXXX escapes and their characters; neither form matched, so the mismatch is likely elsewhere in old_string. Re-read the file and copy the exact surrounding text.)";
const UNICODE_ESCAPE_PATTERN = /\\u[0-9a-fA-F]{4}/u;

function formatEditModelContent(output: unknown): string {
  const filePath =
    isRecord(output) && typeof output.filePath === "string" ? output.filePath : "the file";
  const userModified = isRecord(output) && output.userModified === true;
  const replaceAll = isRecord(output) && output.replaceAll === true;
  const modifiedNote = userModified
    ? ".  The user modified your proposed changes before accepting them. "
    : "";
  const freshnessSuffix = userModified ? "" : EDIT_FRESHNESS_SUFFIX;
  const snippet = buildPostEditSnippetSuffix(output);

  if (replaceAll) {
    return `The file ${filePath} has been updated${modifiedNote}. All occurrences were successfully replaced.${freshnessSuffix}${snippet}`;
  }

  return `The file ${filePath} has been updated successfully${modifiedNote}.${freshnessSuffix}${snippet}`;
}

function buildPostEditSnippetSuffix(output: unknown): string {
  if (!isRecord(output) || typeof output.originalFile !== "string") return "";
  const oldStr = typeof output.oldString === "string" ? output.oldString : "";
  const newStr = typeof output.newString === "string" ? output.newString : "";
  const replaceAll = output.replaceAll === true;
  if (oldStr.length === 0 && newStr.length === 0) return "";
  const updated = applyEditToContent(output.originalFile, oldStr, newStr, replaceAll);
  const firstPatch = Array.isArray(output.structuredPatch)
    ? (output.structuredPatch[0] as { newStart?: unknown } | undefined)
    : undefined;
  const startLineHint = typeof firstPatch?.newStart === "number" ? firstPatch.newStart : undefined;
  const snippet = formatEditConfirmationSnippet({
    newContent: updated,
    editedText: newStr,
    startLineHint,
  });
  return snippet ? `\n\nUpdated snippet:\n${snippet}` : "";
}

export const editHandler: ToolHandler = async (input, context) => {
  const { file_path, old_string, new_string, replace_all } = EditInputSchema.parse(
    input,
  ) as EditInput;
  const fileSystemPort = context.fileSystemPort;

  if (!fileSystemPort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "FileSystemPort is not configured for Edit tool",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: "Edit",
        },
        recoverable: false,
      },
    );
  }

  if (old_string === new_string) {
    return editFailure(
      EditErrorCode.NO_CHANGE,
      "Edit rejected: old_string and new_string are identical.",
    );
  }

  if (!file_path) {
    // The empty route is shared path-policy Remove the usual unusual, and overcome it Edit Protecting yourself
    // code + message The failure of the contract, which leads to provider-visible The content is lost tool_use_error envelope.
    return editFailure(EditErrorCode.INVALID_PATH, "Tool path must not be empty");
  }

  const filePath = resolveWorkspacePath({
    inputPath: file_path,
    operation: "write",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });

  const stat = await statEditableFile(filePath, context);
  if (!stat) {
    if (old_string === "") {
      return writeEditResult({
        context,
        filePath,
        inputFilePath: file_path,
        originalFile: "",
        actualOldString: "",
        actualNewString: new_string,
        newContent: new_string,
        replaceAll: replace_all,
        fsReadMs: 0,
        patchMatchMs: 0,
        matchAttempts: 0,
      });
    }

    return editFailure(
      EditErrorCode.FILE_NOT_EXIST,
      await createMissingEditFileMessage(filePath, context),
    );
  }

  if (stat.sizeBytes > MAX_EDIT_FILE_SIZE_BYTES) {
    // Report the actual file size and configured limit; when the rounded display equals the limit,
    // show exact byte count so the failure clearly explains why the file exceeded the threshold.
    const maxSize = formatFileSize(MAX_EDIT_FILE_SIZE_BYTES);
    const size = formatFileSize(stat.sizeBytes);
    return editFailure(
      EditErrorCode.FILE_TOO_LARGE,
      `File is too large to edit (${size === maxSize ? `${stat.sizeBytes} bytes` : size}). Maximum editable file size is ${maxSize}.`,
    );
  }

  const readStartedAt = Date.now();
  let read: Awaited<ReturnType<typeof fileSystemPort.readTextFile>>;
  try {
    read = await fileSystemPort.readTextFile(
      {
        path: filePath,
        trace: createEditTrace(context),
      },
      { signal: context.abortSignal },
    );
  } catch (error) {
    // A binary file is refused plainly and left unchanged (specs/document-reading.md,
    // "Other binary files").
    if (isFileSystemPortError(error) && error.code === "binary") {
      return editFailure(
        EditErrorCode.BINARY_FILE,
        "File is binary. Edit only changes text files, and the file was left unchanged.",
      );
    }
    throw error;
  }
  const fsReadMs = elapsedMsSince(readStartedAt);
  const content = normalizeLineEndings(read.content);
  const oldString = normalizeLineEndings(old_string);
  const requestedNewString = normalizeLineEndings(new_string);

  if (old_string === "") {
    if (content.trim() !== "") {
      return editFailure(
        EditErrorCode.FILE_EXISTS_NO_OLD_STRING,
        "Cannot create new file - file already exists.",
      );
    }
    const readStateFailure = getEditableReadStateFailure(filePath, read, context.readFileState);
    if (readStateFailure) return readStateFailure;
    return writeEditResult({
      context,
      filePath,
      inputFilePath: file_path,
      originalFile: content,
      actualOldString: "",
      actualNewString: requestedNewString,
      newContent: requestedNewString,
      read,
      replaceAll: replace_all,
      fsReadMs,
      patchMatchMs: 0,
      matchAttempts: 0,
    });
  }

  if (filePath.endsWith(".ipynb")) {
    return editFailure(EditErrorCode.NOTEBOOK_FILE, EDIT_NOTEBOOK_MESSAGE);
  }

  const readStateFailure = getEditableReadStateFailure(filePath, read, context.readFileState, {
    currentContent: content,
    oldString,
    replaceAll: replace_all,
  });
  if (readStateFailure) return readStateFailure;

  const patchMatchStartedAt = Date.now();
  const match = findEditMatch({
    content,
    search: oldString,
    replaceAll: replace_all,
  });
  const patchMatchMs = elapsedMsSince(patchMatchStartedAt);
  if (match.status === "not_found") {
    const escapeNote = UNICODE_ESCAPE_PATTERN.test(old_string) ? EDIT_ESCAPE_NOTE : "";
    return editFailure(
      EditErrorCode.OLD_STRING_NOT_FOUND,
      `String to replace not found in file.\nString: ${old_string}${escapeNote}`,
    );
  }
  if (match.status === "ambiguous") {
    return editFailure(
      EditErrorCode.AMBIGUOUS_REPLACE,
      createAmbiguousEditMessage(match.candidateCount, old_string),
    );
  }

  const actualOldString = match.actualString;
  const matchCount = countOccurrences(content, actualOldString);
  if (!replace_all && matchCount > 1) {
    return editFailure(
      EditErrorCode.AMBIGUOUS_REPLACE,
      createAmbiguousEditMessage(matchCount, old_string),
    );
  }

  const normalizedNewString = normalizeReplacementForMatch(match.strategy, requestedNewString);
  const actualNewString = preserveQuoteStyle(oldString, actualOldString, normalizedNewString);
  const newContent = applyEditToContent(content, actualOldString, actualNewString, replace_all);
  const massDeletion = massDeletionRefusal(content, newContent);
  if (massDeletion) return editFailure(EditErrorCode.MASS_DELETION, massDeletion);

  return writeEditResult({
    context,
    filePath,
    inputFilePath: file_path,
    originalFile: content,
    actualOldString,
    actualNewString,
    newContent,
    read,
    replaceAll: replace_all,
    matchStrategy: match.strategy,
    matchCandidateCount: match.candidateCount,
    fsReadMs,
    patchMatchMs,
    matchAttempts: 1,
  });
};

export const editToolEntry: ToolEntry = {
  capability: "Replace exact text in a file through the file-system adapter",
  metadata: {
    name: "Edit",
    description: EDIT_PROVIDER_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 30000,
    maxOutputBytes: 1_000_000,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
  },
  handler: editHandler,
  formatModelContent: formatEditModelContent,
  inputSchema: EditInputJsonSchema,
  outputSchema: EditOutputJsonSchema,
  runtimeInputSchema: EditInputSchema,
  runtimeOutputSchema: EditOutputSchema,
  permission: {
    permission: "edit",
    reason: "Edit modifies file contents through the file-system adapter",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["path"],
    alwaysAllowPatternSources: ["path"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: 1_000_000,
    maxModelBytes: 100_000,
    strategy: "truncate",
    preview: {
      maxBytes: 100_000,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: 30000,
    maxMs: 30000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "bestEffort",
    userVisibleMessage: "Edit was cancelled before the file operation completed",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

function editFailure(errorCode: number, message: string): ToolHandlerFailure {
  return { result: false, errorCode, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function countOccurrences(content: string, needle: string): number {
  let count = 0;
  let position = 0;
  while (position < content.length) {
    const index = content.indexOf(needle, position);
    if (index === -1) break;
    count += 1;
    position = index + needle.length;
  }
  return count;
}

function createEditTrace(context: ToolExecutionContext): TraceContext {
  return {
    traceId: context.traceId,
    spanId: context.spanId,
    parentSpanId: context.parentSpanId,
    sessionId: context.sessionId,
    turnId: context.turnId,
  } as unknown as TraceContext;
}

async function statEditableFile(
  filePath: string,
  context: ToolExecutionContext,
): Promise<FileSystemStatResult | null> {
  const fileSystemPort = context.fileSystemPort;
  if (!fileSystemPort) return null;
  try {
    return await fileSystemPort.stat(
      { path: filePath, trace: createEditTrace(context) },
      { signal: context.abortSignal },
    );
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "not_found") return null;
    throw error;
  }
}

async function createMissingEditFileMessage(
  filePath: string,
  context: ToolExecutionContext,
): Promise<string> {
  const suggestion = await findSimilarFilename(filePath, context);
  return [
    `File does not exist. Note: your current working directory is ${context.workingDirectory}.`,
    suggestion ? ` Did you mean ${suggestion}?` : "",
  ].join("");
}

async function findSimilarFilename(
  filePath: string,
  context: ToolExecutionContext,
): Promise<string | undefined> {
  const fileSystemPort = context.fileSystemPort;
  if (!fileSystemPort) return undefined;

  try {
    const parent = dirname(filePath);
    const targetName = basename(filePath);
    const targetStem = basename(filePath, extname(filePath));
    const listed = await fileSystemPort.listDirectory(
      { path: parent, trace: createEditTrace(context) },
      { signal: context.abortSignal },
    );
    const entries = listed.entries
      .filter((entry) => entry.kind === "file" || entry.kind === "symlink")
      .map((entry) => entry.name)
      .filter((name) => name !== targetName)
      .sort();

    const sameStem = entries.find((name) => basename(name, extname(name)) === targetStem);
    if (sameStem) return sameStem;

    return entries.find((name) => levenshteinDistance(name, targetName) <= 3);
  } catch {
    return undefined;
  }
}

function getEditableReadStateFailure(
  filePath: string,
  currentRead: FileSystemReadTextResult,
  readFileState: ReadFileStateMap | undefined,
  literalRecovery?: {
    readonly currentContent: string;
    readonly oldString: string;
    readonly replaceAll: boolean;
  },
): ToolHandlerFailure | undefined {
  if (!readFileState) return undefined;

  const lastRead = findEditableReadFileState(readFileState, filePath);
  if (!lastRead) {
    return editFailure(EditErrorCode.FILE_NOT_READ, EDIT_NOT_READ_MESSAGE);
  }
  if (lastRead.sourceTool === "Grep") {
    // Narrow Grep (`output_mode: "content"`) read credit for literal unique Edit only (never Write).
    if (
      literalRecovery &&
      !literalRecovery.replaceAll &&
      literalRecovery.oldString.length > 0 &&
      countOccurrences(literalRecovery.currentContent, literalRecovery.oldString) === 1
    ) {
      return undefined;
    }
    return editFailure(EditErrorCode.FILE_NOT_READ, EDIT_NOT_READ_MESSAGE);
  }
  if (lastRead.isPartialView) {
    return editFailure(EditErrorCode.FILE_NOT_READ, EDIT_NOT_READ_MESSAGE);
  }

  if (!hasReadStateChanged(lastRead, currentRead)) return undefined;
  if (isStrictFullRead(lastRead) && readFileStateContentMatches(lastRead, currentRead.content)) return undefined;
  // Literal-only stale-read auto-recovery when live in-session content and current file both contain
  // the exact target hunk uniquely (hash-only hydrated session entries stay fail-closed).
  if (
    lastRead.content !== undefined &&
    literalRecovery &&
    !literalRecovery.replaceAll &&
    literalRecovery.oldString.length > 0 &&
    countOccurrences(normalizeLineEndings(lastRead.content), literalRecovery.oldString) === 1 &&
    countOccurrences(literalRecovery.currentContent, literalRecovery.oldString) === 1
  ) {
    return undefined;
  }

  return editFailure(EditErrorCode.STALE_FILE, EDIT_STALE_MESSAGE);
}

function isStrictFullRead(entry: ReadFileStateEntry): boolean {
  if (entry.isPartialView) return false;
  return (entry.offset ?? 1) <= 1 && entry.limit === undefined;
}

function hasReadStateChanged(
  lastRead: ReadFileStateEntry,
  currentRead: FileSystemReadTextResult,
): boolean {
  const currentMtimeMs = currentRead.revision?.mtimeMs;
  if (lastRead.mtimeMs !== undefined && currentMtimeMs !== undefined) {
    // A millisecond accuracy, only at the full number of current files milliseconds later than Read Record or size change stale, Reduce the errors.
    const normalizedCurrentMtimeMs = normalizeReadFileStateMtimeMs(currentMtimeMs);
    const normalizedLastReadMtimeMs = normalizeReadFileStateMtimeMs(lastRead.mtimeMs);
    const mtimeAdvanced =
      normalizedCurrentMtimeMs !== undefined &&
      normalizedLastReadMtimeMs !== undefined &&
      normalizedCurrentMtimeMs > normalizedLastReadMtimeMs;
    return mtimeAdvanced || lastRead.sizeBytes !== currentRead.sizeBytes;
  }

  if (lastRead.sizeBytes !== undefined && lastRead.sizeBytes !== currentRead.sizeBytes) {
    return true;
  }

  const currentRevisionId = currentRead.revision?.id;
  return Boolean(
    lastRead.revisionId && currentRevisionId && lastRead.revisionId !== currentRevisionId,
  );
}

async function writeEditResult(input: {
  context: ToolExecutionContext;
  filePath: string;
  inputFilePath: string;
  originalFile: string;
  actualOldString: string;
  actualNewString: string;
  newContent: string;
  read?: FileSystemReadTextResult;
  replaceAll: boolean;
  fsReadMs: number;
  patchMatchMs: number;
  matchAttempts: number;
  matchStrategy?: string;
  matchCandidateCount?: number;
}): Promise<EditOutput> {
  const fileSystemPort = input.context.fileSystemPort;
  if (!fileSystemPort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "FileSystemPort is not configured for Edit tool",
      {
        context: {
          toolCallId: input.context.toolCallId,
          toolName: "Edit",
        },
        recoverable: false,
      },
    );
  }

  const contentToWrite = stampMemoryOriginSessionId({
    content: input.newContent,
    filePath: input.filePath,
    memoryRoot: input.context.memoryRoot,
    sessionId: input.context.sessionId,
  });
  const writeStartedAt = Date.now();
  const writeResult = await fileSystemPort.writeTextFile(
    {
      path: input.filePath,
      content: contentToWrite,
      encoding: input.read?.encoding,
      lineEndings: input.read?.lineEndings ?? detectLineEndings(input.originalFile),
      createParents: true,
      atomic: true,
      expectedRevision: input.read?.revision,
      trace: createEditTrace(input.context),
    },
    { signal: input.context.abortSignal },
  );
  const fsWriteMs = elapsedMsSince(writeStartedAt);

  const readFileStateEntry = updateReadFileStateAfterEdit(
    input.context.readFileState,
    input.filePath,
    input.inputFilePath,
    contentToWrite,
    writeResult.revision,
  );
  recordReadFileStateMetadata(input.context, readFileStateEntry);

  const structuredPatch = createStructuredPatch({
    filePath: input.inputFilePath,
    oldContent: input.originalFile,
    newContent: contentToWrite,
  });
  // perf by R totalBytes/maxFileBytes In the same sense, cache results avoid repeated scanning of new content when editing big files.
  const newContentBytes = fileByteCount(contentToWrite);

  return attachToolExecutionTelemetry(
    {
      filePath: input.inputFilePath,
      oldString: input.actualOldString,
      newString: input.actualNewString,
      originalFile: input.originalFile,
      structuredPatch,
      userModified: false,
      replaceAll: input.replaceAll,
      matchStrategy: input.matchStrategy,
      matchCandidateCount: input.matchCandidateCount,
    } satisfies EditOutput,
    {
      detail: {
        kind: "patch",
        filesystem: {
          readMs: input.fsReadMs,
          writeMs: fsWriteMs,
          fileCount: 1,
          totalBytes: newContentBytes,
          maxFileBytes: newContentBytes,
          workspaceKind: workspaceKind(input.context),
        },
        patch: {
          matchMs: input.patchMatchMs,
          hunkCount: structuredPatch.length,
          matchAttempts: input.matchAttempts,
        },
      },
    },
  );
}

function updateReadFileStateAfterEdit(
  readFileState: ReadFileStateMap | undefined,
  filePath: string,
  requestedPath: string,
  content: string,
  revision: FileSystemReadTextResult["revision"] | undefined,
): ReadFileStateEntry | undefined {
  if (!readFileState) return undefined;
  return setReadFileStateEntry(readFileState, {
    path: filePath,
    ...requestedPathField(requestedPath, filePath),
    content,
    offset: undefined,
    limit: undefined,
    isPartialView: false,
    readAt: new Date(),
    sourceTool: "Edit",
    revisionId: revision?.id,
    mtimeMs: normalizeReadFileStateMtimeMs(revision?.mtimeMs),
    sizeBytes: revision?.sizeBytes ?? Buffer.byteLength(content, "utf8"),
  });
}

function recordReadFileStateMetadata(
  context: ToolExecutionContext,
  entry: ReadFileStateEntry | undefined,
): void {
  if (!context.recordReadFileStateMetadata) return;
  const metadata = createReadFileStateMetadataFromEntry({
    completedAt: entry?.readAt ?? new Date(),
    entry,
    readFileState: context.readFileState,
    toolName: "Edit",
  });
  if (metadata) context.recordReadFileStateMetadata(metadata);
}

function applyEditToContent(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): string {
  const replacement = newString;
  if (replacement !== "") {
    return replaceLiteral(content, oldString, replacement, replaceAll);
  }

  const search = maybeAugmentOldStringForDeletion(content, oldString, replacement);
  return replaceLiteral(content, search, replacement, replaceAll);
}

function replaceLiteral(
  content: string,
  search: string,
  replacement: string,
  replaceAll: boolean,
): string {
  // String.replace The characters replacement sets $$/$& When special token;
  return replaceAll
    ? content.replaceAll(search, () => replacement)
    : content.replace(search, () => replacement);
}

function createAmbiguousEditMessage(matchCount: number, oldString: string): string {
  if (matchCount > 0) {
    return `Matched ${matchCount} occurrences while replace_all is false. Pass replace_all: true to update every match, or include more surrounding lines in old_string to target a single occurrence.\nString: ${oldString}`;
  }
  return NON_UNIQUE_OLD_STRING_MESSAGE;
}

function detectLineEndings(content: string): "LF" | "CRLF" {
  let crlfCount = 0;
  let lfCount = 0;
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] !== "\n") continue;
    if (index > 0 && content[index - 1] === "\r") {
      crlfCount += 1;
    } else {
      lfCount += 1;
    }
  }
  return crlfCount > lfCount ? "CRLF" : "LF";
}
