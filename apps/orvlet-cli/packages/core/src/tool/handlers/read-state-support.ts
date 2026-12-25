import {
  basename,
  dirname,
  extname,
} from "node:path";
import type {
  ReadFileStateEntry,
  ReadFileStateMap,
  ToolExecutionContext,
  ToolInputValidationResult,
} from "../types.js";
import {
  CoreErrorType,
  ReadInputSchema,
  createCoreError,
  getReadPdfPagesValidationFailure,
  type ReadInput,
  type ReadOutput,
  type ReadTextOutput,
  type FileSystemStatResult,
  type TraceContext,
} from "@orvlet/contracts";
import {
  createReadFileStateMap,
  normalizeReadFileStateMtimeMs,
  requestedPathField,
  setReadFileStateEntry,
} from "../read-file-state.js";
import { createReadFileStateMetadata } from "../read-file-state-metadata.js";

const fallbackReadFileStates = new WeakMap<ToolExecutionContext, ReadFileStateMap>();

export function parseReadInput(input: unknown): ReadInput {
  const parsed = ReadInputSchema.safeParse(input);
  if (parsed.success) return parsed.data as ReadInput;

  const toolUseErrorMessage = getReadInputToolUseErrorMessage(parsed.error);
  if (!toolUseErrorMessage) {
    throw parsed.error;
  }

  // Read The failure of the pre-examination must <tool_use_error> The text enters provider;
  // Directly revealed ZodError JSON will give binary/device preflight and capture and distant.
  throw createCoreError(
    CoreErrorType.ToolExecutionFailed,
    `<tool_use_error>${toolUseErrorMessage}</tool_use_error>`,
    {
      cause: parsed.error,
      context: {
        code: "read_input_preflight_failed",
      },
      recoverable: true,
    },
  );
}

export function validateReadInput(input: unknown): ToolInputValidationResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { result: true };
  }

  const candidate = input as { file_path?: unknown; pages?: unknown };
  if (typeof candidate.file_path !== "string" || typeof candidate.pages !== "string") {
    return { result: true };
  }

  // PDF pages The limits exist only in runtime schema The time, JSON Schema will be arbitrary
  // string, Caused the error of calling through Hook Only after authority handler Getting out naked ZodError.
  const failure = getReadPdfPagesValidationFailure(candidate.file_path, candidate.pages);
  return failure ? { result: false, ...failure } : { result: true };
}

function getReadInputToolUseErrorMessage(error: unknown): string | undefined {
  const issues = (error as { issues?: unknown }).issues;
  if (!Array.isArray(issues)) return undefined;

  for (const issue of issues) {
    if (!isReadInputToolUseIssue(issue)) continue;
    return issue.message;
  }
  return undefined;
}

function isReadInputToolUseIssue(issue: unknown): issue is { message: string } {
  if (!issue || typeof issue !== "object") return false;
  const record = issue as { code?: unknown; message?: unknown; path?: unknown };
  if (record.code !== "custom" || typeof record.message !== "string") return false;
  if (!Array.isArray(record.path)) return false;
  return record.path.length === 1 && record.path[0] === "file_path";
}

export function createReadTrace(context: ToolExecutionContext): TraceContext {
  return {
    traceId: context.traceId,
    spanId: context.spanId,
    parentSpanId: context.parentSpanId,
    sessionId: context.sessionId,
    turnId: context.turnId,
  } as unknown as TraceContext;
}

export function getReadFileState(context: ToolExecutionContext): ReadFileStateMap {
  if (context.readFileState) return context.readFileState;
  const existing = fallbackReadFileStates.get(context);
  if (existing) return existing;
  const state: ReadFileStateMap = createReadFileStateMap();
  fallbackReadFileStates.set(context, state);
  return state;
}

export function normalizeCacheOffset(offset: number | undefined): number {
  return offset === undefined ? 1 : offset;
}

export function isCachedReadFresh(entry: ReadFileStateEntry, stat: FileSystemStatResult): boolean {
  if (entry.isPartialView) return false;

  const mtimeMs = stat.revision?.mtimeMs ?? stat.mtimeMs;
  if (entry.mtimeMs !== undefined && mtimeMs !== undefined) {
    // and before writing freshness Study keeps the same strategy mtime The total number of milliseconds.
    return (
      normalizeReadFileStateMtimeMs(entry.mtimeMs) === normalizeReadFileStateMtimeMs(mtimeMs) &&
      entry.sizeBytes === stat.sizeBytes
    );
  }

  const revisionId = stat.revision?.id;
  if (entry.revisionId && revisionId) return entry.revisionId === revisionId;

  return entry.sizeBytes !== undefined && entry.sizeBytes === stat.sizeBytes;
}

export function createReadTextFileStateEntry(input: {
  output: ReadTextOutput;
  path: string;
  requestedPath?: string;
  stat: FileSystemStatResult;
  rangeReadRevision?: FileSystemStatResult["revision"];
  offset?: number;
  limit?: number;
}): ReadFileStateEntry {
  const revision = input.stat.revision ?? input.rangeReadRevision;
  return {
    path: input.path,
    ...requestedPathField(input.requestedPath, input.path),
    content: input.output.content,
    offset: input.offset,
    limit: input.limit,
    // offset/limit is range view, not equivalent to partial view.
    // partial view indicates content truncated by the tool; Write/Edit must reject it.
    isPartialView: input.output.truncatedByTokenCap === true,
    readAt: new Date(),
    sourceTool: "Read",
    revisionId: revision?.id,
    mtimeMs: normalizeReadFileStateMtimeMs(revision?.mtimeMs ?? input.stat.mtimeMs),
    sizeBytes: input.stat.sizeBytes,
  };
}

export function updateReadFileState(
  state: ReadFileStateMap,
  _key: string,
  input: {
    output: ReadTextOutput;
    path: string;
    requestedPath?: string;
    stat: FileSystemStatResult;
    rangeReadRevision?: FileSystemStatResult["revision"];
    offset?: number;
    limit?: number;
  },
): ReadFileStateEntry {
  return setReadFileStateEntry(state, createReadTextFileStateEntry(input));
}

export function recordReadFileStateMetadata(
  context: ToolExecutionContext,
  input: {
    entry?: ReadFileStateEntry;
    output: ReadOutput;
    readFileState: ReadFileStateMap;
    toolInput: unknown;
  },
): void {
  if (!context.recordReadFileStateMetadata) return;
  const metadata = createReadFileStateMetadata({
    completedAt: input.entry?.readAt ?? new Date(),
    entry: input.entry,
    output: input.output,
    readFileState: input.readFileState,
    toolInput: input.toolInput,
    toolName: "Read",
  });
  if (metadata) context.recordReadFileStateMetadata(metadata);
}

export async function createMissingReadFileMessage(
  filePath: string,
  context: ToolExecutionContext,
): Promise<string> {
  const workspaceHint = await findWorkspaceRelativeCandidate(filePath, context);
  if (workspaceHint) {
    return `File does not exist at "${filePath}". The workspace file is at "${workspaceHint}". Call Read with file_path="${workspaceHint}".`;
  }
  const suggestion = await findSimilarFilename(filePath, context);
  return [
    `File does not exist. Note: your current working directory is ${context.workingDirectory}.`,
    suggestion ? ` Did you mean ${suggestion}?` : "",
  ].join("");
}

async function findWorkspaceRelativeCandidate(
  filePath: string,
  context: ToolExecutionContext,
): Promise<string | undefined> {
  const fileSystemPort = context.fileSystemPort;
  if (!fileSystemPort) return undefined;
  if (!filePath.startsWith("/")) return undefined;
  const bases = [context.workingDirectory, context.workspaceRoot].filter(
    (base): base is string => typeof base === "string" && base.length > 0,
  );
  const relative = filePath.replace(/^\/+/, "");
  if (!relative) return undefined;

  // Try the full stripped path first, then progressively shorter trailing suffixes (up to 4
  // segments down to basename) so a small model that mangles a long absolute workspace prefix
  // immediately receives the exact existing workspace path.
  const segments = relative.split("/").filter(Boolean);
  const suffixes: string[] = [relative];
  const maxSuffixSegments = Math.min(segments.length - 1, 4);
  for (let count = maxSuffixSegments; count >= 1; count -= 1) {
    const suffix = segments.slice(-count).join("/");
    if (!suffixes.includes(suffix)) suffixes.push(suffix);
  }

  for (const base of new Set(bases)) {
    const normalizedBase = base.endsWith("/") ? base : `${base}/`;
    if (filePath.startsWith(normalizedBase)) continue;
    for (const suffix of suffixes) {
      const candidate = `${normalizedBase}${suffix}`;
      try {
        await fileSystemPort.stat(
          { path: candidate, trace: createReadTrace(context) },
          { signal: context.abortSignal },
        );
        return candidate;
      } catch {
        // Candidate does not exist under this base.
      }
    }
  }
  return undefined;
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
      { path: parent, trace: createReadTrace(context) },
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

function levenshteinDistance(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  const current = Array.from({ length: right.length + 1 }, () => 0);

  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    current[0] = leftIndex;
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const cost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1;
      current[rightIndex] = Math.min(
        current[rightIndex - 1]! + 1,
        previous[rightIndex]! + 1,
        previous[rightIndex - 1]! + cost,
      );
    }
    for (let index = 0; index < previous.length; index += 1) {
      previous[index] = current[index]!;
    }
  }

  return previous[right.length] ?? 0;
}
