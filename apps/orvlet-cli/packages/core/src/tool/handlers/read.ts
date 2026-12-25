import type { ToolHandler, ToolEntry } from "../types.js";
import {
  CoreErrorType,
  READ_DEFAULT_MAX_LINES,
  READ_MAX_FILE_SIZE_BYTES,
  ReadInputJsonSchema,
  ReadInputSchema,
  ReadOutputJsonSchema,
  ReadOutputSchema,
  createCoreError,
  isFileSystemPortError,
  type ReadOutput,
  type ReadTextOutput,
  type FileSystemStatResult,
} from "@orvlet/contracts";
import { resolveWorkspacePath } from "../path-policy.js";
import { createReadFileStateKey, findReadFileStateEntry } from "../read-file-state.js";
import { wrapUntrustedText } from "../executor/untrusted-web-content.js";
import { inferImageMimeFromPath, readImageFile } from "./read-image.js";
import { inferVideoMimeFromPath } from "../../runtime/helpers/attachment-video.js";
import { readVideoFile } from "./read-video.js";
import {
  readInternalReference,
  readInternalReferenceOf,
  resolveGitHubInternalReferenceTimeoutBudget,
  type InternalReferenceSources,
  resolveReadInternalReferenceInput,
} from "./read-internal-reference.js";
import { readTextFileForModel } from "./read-text.js";
import { usesHashlineEdits } from "@orvlet/shared/model-config";
import {
  legacyOfficeError,
  legacyOfficeReplacement,
  officeDocumentKind,
  readOfficeDocumentFile,
} from "./read-office.js";
import { archiveKind } from "./read-archive.js";
import { readArchiveFile, readSqliteFileIfDatabase } from "./read-binary-summary.js";
import { isSqliteCandidatePath } from "./read-sqlite.js";
import {
  isPdfPath,
  READ_PDF_TOOL_TIMEOUT_MS,
  readPdfFile,
  resolveReadInputSchema,
  resolveReadProviderDescription,
  resolveReadTimeoutBudgetMs as resolveReadPdfTimeoutBudgetMs,
  supportsPdfForExecution,
} from "./read-pdf.js";
import { isReadableAudioPath, readAudioFile } from "./read-audio.js";
import { readPdfTextForModel } from "./read-pdf-text.js";
import { formatReadModelContent } from "./read-output.js";
import {
  parseReadInput,
  validateReadInput,
  createReadTrace,
  getReadFileState,
  normalizeCacheOffset,
  isCachedReadFresh,
  updateReadFileState,
  recordReadFileStateMetadata,
  createMissingReadFileMessage,
} from "./read-state-support.js";

// ============================================================
// Read Tool Handler
// ============================================================


export { addReadLineNumbers } from "./read-text.js";

const READ_PROVIDER_DESCRIPTION = [
  "Inspects a local file or supported Orvlet internal reference.",
  "",
  "- Provide an absolute `file_path`.",
  `- Returns up to ${READ_DEFAULT_MAX_LINES} lines by default, numbered from line 1 in \`cat -n\` style.`,
  "- Pass `offset` and `limit` to slice large files; omit them to read normal-sized files in full.",
  "- Renders images (PNG, JPG, …) directly for visual inspection.",
  "- Passes audio files (WAV, MP3, M4A, FLAC) directly when the model supports audio input.",
  "- Reads videos (MP4, MOV, WEBM, …). Desktop Hosts analyze the full timeline into a timestamped visual report and transcript; other Hosts use their bounded video input path.",
  "- Reads PDFs: models that accept PDF input get the pages; every other model gets the extracted text in reading order with `--- Page N ---` markers, including forms flattened into the page.",
  "- Reads Word, Excel and PowerPoint files (.docx, .xlsx, .pptx) as extracted text; such text cannot be edited back into the file.",
  "- Lists the entries of archives (.zip, .jar, .tar, .tar.gz, .tgz) and summarizes SQLite databases (.sqlite, .db: schema and first rows of each table).",
  "- Also reads internal references: `task://<session id>` (another task of this workspace), `attachment://<session id>/<file name>` (a file attached in another task; the user is asked each time; `attachment://<session id>` lists them), `knowledge://<collection>/<document path>` (a document of a knowledge collection), `skill://<name>` (a skill available here), `agent://<name>` (an agent profile offered to this task), `issue://<number>` or `issue://<owner>/<repo>/<number>`, `pr://<number>` or `pr://<owner>/<repo>/<number>` (the configured GitHub repository only), and `file://<absolute path>` inside the workspace. Grep searches them too. Use these forms when you mention them so the user can click task and knowledge links.",
  "- Directories, missing paths, and empty files return diagnostic notices instead of body text.",
  "- Skip re-reading files you just modified with Edit or Write; Orvlet tracks updated file state automatically.",
].join("\n");

const readHandler = async (
  input: unknown,
  context: Parameters<ToolHandler>[1],
  sources: InternalReferenceSources = {},
): Promise<unknown> => {
  const { file_path, offset, limit, pages, detail, query } = parseReadInput(input);
  // Internal references (specs/internal-references.md); file:// was resolved to a path already.
  const internalReference = readInternalReferenceOf(file_path);
  if (internalReference) {
    const output = await readInternalReference(internalReference, file_path, context, sources);
    return internalReference.kind === "github"
      ? { ...output, content: wrapUntrustedText("Read", output.content) }
      : output;
  }
  const fileSystemPort = context.fileSystemPort;

  if (!fileSystemPort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "FileSystemPort is not configured for Read tool",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: "Read",
        },
        recoverable: false,
      },
    );
  }

  const filePath = resolveWorkspacePath({
    inputPath: file_path,
    operation: "read",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });

  try {
    const imageMime = inferImageMimeFromPath(filePath);
    if (imageMime) {
      return await readImageFile(filePath, imageMime, context, { detail });
    }

    if (isReadableAudioPath(filePath)) {
      return await readAudioFile(filePath, context);
    }

    const videoMime = inferVideoMimeFromPath(filePath);
    if (videoMime) {
      return await readVideoFile(filePath, videoMime, context);
    }

    // Office Open XML documents: extracted text, never entered into the read-file state
    // (specs/document-reading.md).
    const officeKind = officeDocumentKind(filePath);
    if (officeKind) {
      return await readOfficeDocumentFile(
        { filePath, kind: officeKind, offset, limit, trace: createReadTrace(context) },
        context,
      );
    }
    const legacyReplacement = legacyOfficeReplacement(filePath);
    if (legacyReplacement) throw legacyOfficeError(filePath, legacyReplacement);

    // Archives are listed and SQLite databases summarized; neither enters the read-file state
    // (specs/document-reading.md "Archives and SQLite databases").
    const archive = archiveKind(filePath);
    if (archive) {
      return await readArchiveFile(
        { filePath, kind: archive, offset, limit, trace: createReadTrace(context) },
        context,
      );
    }
    if (isSqliteCandidatePath(filePath)) {
      const summary = await readSqliteFileIfDatabase(
        { filePath, offset, limit, trace: createReadTrace(context) },
        context,
      );
      if (summary) return summary;
    }

    if (isPdfPath(filePath) && supportsPdfForExecution(context)) {
      return await readPdfFile({ filePath, pages }, context);
    }
    // Models without PDF input get extracted text in reading order with page markers, never the
    // raw bytes (specs/document-reading.md, "PDF text").
    if (isPdfPath(filePath)) {
      return await readPdfTextForModel({
        filePath,
        signal: context.abortSignal,
        contextWindow: context.model?.properties.contextWindow,
      });
    }

    const trace = createReadTrace(context);
    const stat = await fileSystemPort.stat(
      { path: filePath, trace },
      { signal: context.abortSignal },
    );
    const readFileState = getReadFileState(context);
    const hasQuery = typeof query === "string" && query.trim().length > 0;
    const cacheOffset = normalizeCacheOffset(offset);
    const cacheKey = createReadFileStateKey(filePath, cacheOffset, limit);
    const cached = hasQuery
      ? undefined
      : findReadFileStateEntry(readFileState, filePath, cacheOffset, limit);
    if (cached && isCachedReadFresh(cached, stat)) {
      // Returning file_unchanged leaves live ReadFileState untouched and emits no duplicate snapshot.
      return { type: "file_unchanged", filePath } satisfies ReadOutput;
    }

    let rangeReadRevision: FileSystemStatResult["revision"] | undefined;
    const textOutput = await readTextFileForModel({
      abortSignal: context.abortSignal,
      contextWindow: context.model?.properties.contextWindow,
      filePath,
      fileSystemPort,
      limit,
      onRead: (read) => {
        rangeReadRevision = read.revision;
      },
      offset,
      query,
      trace,
    });
    // Models set to hashline edits see line anchors (specs/hashline-edits.md).
    const output: ReadTextOutput =
      !hasQuery && usesHashlineEdits(context.model?.properties)
        ? { ...textOutput, display: "hashline" }
        : textOutput;
    if (!hasQuery) {
      const entry = updateReadFileState(readFileState, cacheKey, {
        output,
        path: filePath,
        requestedPath: file_path,
        stat,
        rangeReadRevision,
        offset,
        limit,
      });
      recordReadFileStateMetadata(context, {
        entry,
        output,
        readFileState,
        toolInput: input,
      });
    }
    return output;
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "not_found") {
      const message = await createMissingReadFileMessage(filePath, context);
      throw createCoreError(CoreErrorType.ToolExecutionFailed, message, {
        cause: error,
        context: {
          code: "read_file_not_found",
          filePath,
        },
        recoverable: true,
      });
    }
    if (isFileSystemPortError(error) && error.code === "too_large") {
      throw createCoreError(CoreErrorType.ToolExecutionFailed, error.message, {
        cause: error,
        context: {
          code: "read_file_too_large",
          filePath,
          maxBytes: READ_MAX_FILE_SIZE_BYTES,
        },
        recoverable: true,
      });
    }
    // A binary file is refused plainly, never decoded into context (specs/document-reading.md,
    // "Other binary files").
    if (isFileSystemPortError(error) && error.code === "binary") {
      throw createCoreError(
        CoreErrorType.ToolExecutionFailed,
        `${filePath} is a binary file, so Read cannot show it as text. Use a shell command to inspect it (for example file or xxd), or read a text file instead.`,
        {
          cause: error,
          context: {
            code: "read_file_binary",
            filePath,
          },
          recoverable: true,
        },
      );
    }
    throw error;
  }
};

export const readToolEntry: ToolEntry = {
  capability:
    "Read text files and supported images from the file-system adapter without modifying files",
  metadata: {
    name: "Read",
    description: READ_PROVIDER_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 30000,
    maxOutputBytes: READ_MAX_FILE_SIZE_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    untrustedContent: "file",
    needsApproval: false,
  },
  handler: (input, context) => readHandler(input, context),
  validateInput: validateReadInput,
  resolveInput: resolveReadInternalReferenceInput,
  resolvedHookInput: "refresh",
  resolveModelContract: (context) => ({
    description: resolveReadProviderDescription(READ_PROVIDER_DESCRIPTION, context),
    inputSchema: resolveReadInputSchema(context),
  }),
  resolveTimeoutBudgetMs: (input, context) => {
    const filePath =
      input && typeof input === "object" && !Array.isArray(input)
        ? (input as { file_path?: unknown }).file_path
        : undefined;
    return (
      resolveGitHubInternalReferenceTimeoutBudget(filePath) ??
      resolveReadPdfTimeoutBudgetMs(input, context)
    );
  },
  formatModelContent: formatReadModelContent,
  inputSchema: ReadInputJsonSchema,
  outputSchema: ReadOutputJsonSchema,
  runtimeInputSchema: ReadInputSchema,
  runtimeOutputSchema: ReadOutputSchema,
  permission: {
    permission: "read",
    reason: "Read only inspects file content and has no external side effects",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["path"],
    alwaysAllowPatternSources: ["path"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: READ_MAX_FILE_SIZE_BYTES,
    maxModelBytes: READ_MAX_FILE_SIZE_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: READ_MAX_FILE_SIZE_BYTES,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: 30000,
    maxMs: READ_PDF_TOOL_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "required",
    userVisibleMessage: "Read was cancelled before file content was returned",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

/** Read with the agent profiles this task offers, for `agent://` references (specs/internal-references.md). */
export function createReadToolEntry(sources: InternalReferenceSources = {}): ToolEntry {
  return { ...readToolEntry, handler: (input, context) => readHandler(input, context, sources) };
}

export { readFileForCompactRestore, type PostCompactFileRead } from "./read-compact-restore.js";
