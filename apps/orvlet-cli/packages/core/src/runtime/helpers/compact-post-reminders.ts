import { join, resolve } from "node:path";
import type { TraceContext } from "@orvlet/contracts";
import { ESTIMATED_TOKEN_CHAR_DIVISOR } from "@orvlet/shared";
import type { ReadFileStateEntry, ReadFileStateMap } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  systemReminderAttachmentEntry,
  type RuntimeAttachmentEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { normalizedInstructionSources } from "../../context/sections/request-user-context.js";
import { estimateTokens } from "../../context/utils.js";
import type { PostCompactFileRead } from "../../tool/handlers/read-compact-restore.js";
import { formatReadTextOutput } from "../../tool/handlers/read-text.js";
import {
  createReadFileStatePathKey,
  requestedPathField,
  setReadFileStateEntry,
} from "../../tool/read-file-state.js";
import {
  readFreshMemoryIndexReadFileStateEntry,
  readPostCompactFiles,
} from "./compact-post-restore-guards.js";
import { resolveApprovedPlanFilePath } from "./plan-file-continuity.js";

export type { PostCompactFileRead } from "../../tool/handlers/read-compact-restore.js";
export { readFreshMemoryIndexReadFileStateEntry } from "./compact-post-restore-guards.js";

const MEMORY_INDEX_FILE_NAME = "MEMORY.md";
const READ_FILE_UNCHANGED_STUB =
  "Wasted call — file unchanged since your last Read. Refer to that earlier tool_result instead.";
const POST_COMPACT_RESTORE_SOURCE_TOOLS = new Set(["Read", "Write", "Edit"]);

export interface PostCompactFileRestoreBudget {
  maxFiles: number;
  maxFileTokens: number;
  maxTotalTokens: number;
}

export interface PostCompactFileRestore {
  /** Post-compaction attachment entries (freshly read file contents or reference notes). */
  entries: RuntimeAttachmentEntry[];
  /** Live ReadFileState entries to install after compaction persistence commits (newest first). */
  readFileStateEntries: ReadFileStateEntry[];
}

/**
 * Resolves the post-compact file restore budget for the active model's context window:
 * - `<= 16,384`: up to 2 ref-only entries (0 inline file tokens)
 * - `<= 32,768`: up to 3 files, 1,500 tokens/file, 3,000 tokens total
 * - larger / unknown: up to 5 files, 5,000 tokens/file, 50,000 tokens total
 */
export function resolvePostCompactFileRestoreBudget(
  contextWindow?: number,
): PostCompactFileRestoreBudget {
  const window =
    contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0
      ? contextWindow
      : undefined;
  if (window !== undefined && window <= 16_384) {
    return { maxFiles: 2, maxFileTokens: 0, maxTotalTokens: 1_000 };
  }
  if (window !== undefined && window <= 32_768) {
    return { maxFiles: 3, maxFileTokens: 1_500, maxTotalTokens: 3_000 };
  }
  return { maxFiles: 5, maxFileTokens: 5_000, maxTotalTokens: 50_000 };
}

/**
 * Selects recently accessed files and re-reads fresh disk contents via `readFiles` so compaction
 * never injects stale cached memory text. Returns both attachment entries and live `ReadFileState`
 * entries to install once compaction persistence commits.
 */
export async function buildPostCompactFileRestore(input: {
  contextWindow?: number;
  excludedPaths?: readonly string[];
  maxFileTokens?: number;
  maxFiles?: number;
  maxTotalTokens?: number;
  preservedEntries?: readonly RuntimeMessageEntry[];
  readFiles: (
    filePaths: readonly string[],
    requestedPaths: readonly (string | undefined)[],
  ) => Promise<PostCompactFileRead[]>;
  readFileState?: ReadFileStateMap;
  workingDirectory?: string;
}): Promise<PostCompactFileRestore> {
  const defaults = resolvePostCompactFileRestoreBudget(input.contextWindow);
  const maxFiles = input.maxFiles ?? defaults.maxFiles;
  const maxFileTokens = input.maxFileTokens ?? defaults.maxFileTokens;
  const maxTotalTokens = input.maxTotalTokens ?? defaults.maxTotalTokens;

  const excludedKeys = new Set(
    [
      ...(input.excludedPaths ?? []),
      ...collectPreservedReadFilePaths(input.preservedEntries ?? [], input.workingDirectory),
    ].map((filePath) => createReadFileStatePathKey(filePath)),
  );

  // Deduplicate by canonical path so multiple range entries for one file occupy a single slot.
  const latestByPath = new Map<string, ReadFileStateEntry>();
  for (const entry of input.readFileState?.values() ?? []) {
    if (entry.seededFromContext) continue;
    if (entry.sourceTool !== undefined && !POST_COMPACT_RESTORE_SOURCE_TOOLS.has(entry.sourceTool)) {
      continue;
    }
    if (shouldSkipPostCompactReadStatePath(entry.path)) continue;
    const pathKey = createReadFileStatePathKey(entry.path);
    if (excludedKeys.has(pathKey)) continue;
    const existing = latestByPath.get(pathKey);
    if (!existing || compareRestoreRecency(entry, existing) > 0) {
      latestByPath.set(pathKey, entry);
    }
  }

  const candidates = Array.from(latestByPath.values())
    .sort((left, right) => compareRestoreRecency(right, left))
    .slice(0, maxFiles);

  const restore: PostCompactFileRestore = { entries: [], readFileStateEntries: [] };
  if (candidates.length === 0) return restore;

  const reads = await input.readFiles(
    candidates.map((entry) => entry.path),
    candidates.map((entry) => entry.requestedPath),
  );

  let totalTokens = 0;
  candidates.forEach((candidate, index) => {
    const read = reads[index];
    if (!read) return;
    const restored = toRestoredFile(candidate.path, read, maxFileTokens);
    if (!restored) return;
    const tokens = restored.entries.reduce((sum, entry) => sum + estimateTokens(entry.content), 0);
    if (totalTokens + tokens > maxTotalTokens) return;
    totalTokens += tokens;
    restore.entries.push(...restored.entries);
    if (restored.readFileStateEntry) {
      restore.readFileStateEntries.push({
        ...restored.readFileStateEntry,
        ...requestedPathField(candidate.requestedPath, restored.readFileStateEntry.path),
      });
    }
  });
  return restore;
}

/**
 * Runtime post-compact fresh file restore: excludes the approved plan file, instruction sources,
 * `MEMORY.md`, and preserved non-unchanged Read targets; enforces symlink-escape, deny-read,
 * project Read deny, secret-file, private-state, and `O_NOFOLLOW` guards against BOTH canonical
 * `realpath` and raw `requestedPath`.
 */
export function restorePostCompactFiles(
  runtime: AgentRuntimeInternal,
  input: {
    abortSignal?: AbortSignal;
    contextWindow?: number;
    preservedEntries: readonly RuntimeMessageEntry[];
    traceContext: TraceContext;
  },
): Promise<PostCompactFileRestore> {
  const instructions = runtime.contextSourceSnapshot?.userInstructions;
  const excludedPaths: string[] = [
    ...(runtime.memoryRoot ? [join(runtime.memoryRoot, MEMORY_INDEX_FILE_NAME)] : []),
    ...(instructions
      ? normalizedInstructionSources(instructions).map((source) => source.filePath)
      : []),
  ];
  try {
    excludedPaths.push(
      resolveApprovedPlanFilePath({
        sessionId: runtime.sessionId,
        workspaceRoot: runtime.workspaceRoot,
      }),
    );
  } catch {
    // Non-standard session ids without a valid plan file name simply have no plan file to exclude.
  }

  return buildPostCompactFileRestore({
    contextWindow: input.contextWindow,
    excludedPaths,
    preservedEntries: input.preservedEntries,
    readFiles: (filePaths, requestedPaths) =>
      readPostCompactFiles(runtime, filePaths, requestedPaths, input),
    readFileState: runtime.readFileState,
    workingDirectory: runtime.workingDirectory,
  });
}

/**
 * Replaces the shared live `ReadFileStateMap` in place after compaction persistence commits,
 * installing restored entries oldest-to-newest so recency matches live writes.
 */
export function replaceReadFileStateAfterCompact(
  readFileState: ReadFileStateMap,
  entries: readonly ReadFileStateEntry[],
): void {
  readFileState.clear();
  for (const entry of [...entries].reverse()) {
    setReadFileStateEntry(readFileState, entry, { replacePathEntries: true });
  }
}

/**
 * Synchronous reminder builder retained for unit-level small-window checks and legacy callers.
 * Safely emits file references for hash-only entries whose raw `content` is absent.
 */
export function buildPostCompactReadStateReminderEntries(input: {
  contextWindow?: number;
  maxFileApproxTokens?: number;
  maxFiles?: number;
  maxTotalApproxTokens?: number;
  preservedEntries?: readonly RuntimeMessageEntry[];
  readFileState?: ReadFileStateMap;
}): RuntimeMessageEntry[] {
  const readFileState = input.readFileState;
  if (!readFileState || readFileState.size === 0) return [];

  const window =
    input.contextWindow !== undefined && Number.isFinite(input.contextWindow) && input.contextWindow > 0
      ? input.contextWindow
      : undefined;
  const defaults =
    window !== undefined && window <= 16_384
      ? { maxFiles: 2, maxFileApproxTokens: 0, maxTotalApproxTokens: 0 }
      : window !== undefined && window <= 32_768
        ? { maxFiles: 3, maxFileApproxTokens: 1_500, maxTotalApproxTokens: 3_000 }
        : { maxFiles: 5, maxFileApproxTokens: 5_000, maxTotalApproxTokens: 50_000 };

  const maxFiles = input.maxFiles ?? defaults.maxFiles;
  const maxFileApproxTokens = input.maxFileApproxTokens ?? defaults.maxFileApproxTokens;
  const maxTotalApproxTokens = input.maxTotalApproxTokens ?? defaults.maxTotalApproxTokens;
  const selected: RuntimeMessageEntry[] = [];
  let totalApproxTokens = 0;
  const preservedReadFilePaths = new Set(
    collectPreservedReadFilePaths(input.preservedEntries ?? [], undefined).map((p) =>
      normalizePostCompactReadStatePath(p),
    ),
  );

  const candidates = Array.from(readFileState.values())
    .filter(isPostCompactReadReminderCandidate)
    .filter((entry) => !shouldSkipPostCompactReadStatePath(entry.path))
    .filter((entry) => !preservedReadFilePaths.has(normalizePostCompactReadStatePath(entry.path)))
    .sort((left, right) => right.readAt.getTime() - left.readAt.getTime());

  for (const entry of candidates) {
    if (selected.length >= maxFiles) break;

    if (entry.content === undefined) {
      selected.push(buildPostCompactReadStateEntry(formatCompactFileReference(entry.path)));
      continue;
    }

    const approxTokens = Math.ceil(entry.content.length / ESTIMATED_TOKEN_CHAR_DIVISOR);
    if (approxTokens > maxFileApproxTokens || totalApproxTokens + approxTokens > maxTotalApproxTokens) {
      selected.push(buildPostCompactReadStateEntry(formatCompactFileReference(entry.path)));
      continue;
    }

    totalApproxTokens += approxTokens;
    selected.push(buildPostCompactReadStateEntry(formatReadStateProjection(entry, entry.content)));
  }

  return selected;
}

function toRestoredFile(
  filePath: string,
  read: PostCompactFileRead,
  maxFileTokens: number,
): { entries: RuntimeAttachmentEntry[]; readFileStateEntry?: ReadFileStateEntry } | undefined {
  if (read.type === "skipped") return undefined;
  if (read.type === "too_large") {
    return { entries: [compactFileReferenceEntry(filePath)] };
  }
  if (
    maxFileTokens <= 0 ||
    read.output.truncatedByTokenCap ||
    estimateTokens(read.output.content) > maxFileTokens
  ) {
    // Only a reference note reaches the model: record isPartialView=true so Read returns fresh
    // content and Edit/Write refuses until a full Read succeeds.
    return {
      entries: [compactFileReferenceEntry(filePath)],
      readFileStateEntry: { ...read.readFileStateEntry, isPartialView: true },
    };
  }
  return {
    entries: [
      buildPostCompactReadStateEntry(
        [
          `Called the Read tool with the following input: ${JSON.stringify({ file_path: filePath })}`,
          "Result of calling the Read tool:",
          formatReadTextOutput(read.output),
        ].join("\n"),
      ),
    ],
    readFileStateEntry: read.readFileStateEntry,
  };
}

function compareRestoreRecency(left: ReadFileStateEntry, right: ReadFileStateEntry): number {
  const recencyDiff = restoreRecency(left) - restoreRecency(right);
  if (recencyDiff !== 0) return recencyDiff;
  const readAtDiff = left.readAt.getTime() - right.readAt.getTime();
  if (readAtDiff !== 0) return readAtDiff;
  return (left.snapshotIndex ?? 0) - (right.snapshotIndex ?? 0);
}

function restoreRecency(entry: ReadFileStateEntry): number {
  if (entry.restoredFromSession) return entry.readAt.getTime();
  return entry.mtimeMs ?? entry.readAt.getTime();
}

function buildPostCompactReadStateEntry(content: string): RuntimeAttachmentEntry {
  return systemReminderAttachmentEntry("resume_referenced_session_context", content);
}

function compactFileReferenceEntry(filePath: string): RuntimeAttachmentEntry {
  return buildPostCompactReadStateEntry(formatCompactFileReference(filePath));
}

function formatCompactFileReference(filePath: string): string {
  return `Note: ${filePath} was inspected prior to compaction, but its body exceeded the carry-over budget; call Read if you need it again.`;
}

function formatReadStateProjection(entry: ReadFileStateEntry, rawContent: string): string {
  const content = addReadLineNumbers(rawContent, readStateStartLine(entry.offset));
  return [
    `Called the Read tool with the following input: ${formatFileStateInput(entry)}`,
    "Result of calling the Read tool:",
    content,
  ].join("\n");
}

function isPostCompactReadReminderCandidate(entry: ReadFileStateEntry): boolean {
  return entry.sourceTool === undefined || entry.sourceTool === "Read";
}

function collectPreservedReadFilePaths(
  entries: readonly RuntimeMessageEntry[],
  workingDirectory: string | undefined,
): string[] {
  const unchangedToolCallIds = new Set<string>();
  for (const entry of entries) {
    if (!("message" in entry) || entry.message.role !== "tool") continue;
    const { content, toolCallId } = entry.message;
    if (toolCallId && content === READ_FILE_UNCHANGED_STUB) unchangedToolCallIds.add(toolCallId);
  }
  const paths: string[] = [];
  for (const entry of entries) {
    if (!("message" in entry)) continue;
    if (entry.message.role !== "assistant" || !entry.message.toolCalls) continue;
    for (const toolCall of entry.message.toolCalls) {
      if (toolCall.name !== "Read" || unchangedToolCallIds.has(toolCall.id)) continue;
      const filePath = readToolCallFilePath(toolCall.input);
      if (filePath) paths.push(workingDirectory ? resolve(workingDirectory, filePath) : filePath);
    }
  }
  return paths;
}

function readToolCallFilePath(input: unknown): string | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const filePath = (input as { file_path?: unknown }).file_path;
  return typeof filePath === "string" && filePath.length > 0 ? filePath : undefined;
}

function formatFileStateInput(entry: ReadFileStateEntry): string {
  return JSON.stringify({
    file_path: entry.path,
    ...(entry.offset === undefined ? {} : { offset: entry.offset }),
    ...(entry.limit === undefined ? {} : { limit: entry.limit }),
  });
}

function readStateStartLine(offset: number | undefined): number {
  if (offset === 0) return 0;
  if (offset !== undefined && offset > 1) return Math.trunc(offset);
  return 1;
}

function addReadLineNumbers(content: string, startLine: number): string {
  return content
    .split(/\r?\n/u)
    .map((line, index) => `${index + startLine}\t${line}`)
    .join("\n");
}

function shouldSkipPostCompactReadStatePath(filePath: string): boolean {
  const normalized = normalizePostCompactReadStatePath(filePath);
  return (
    normalized.includes("/.git/") ||
    normalized.includes("/.codex/memories/") ||
    normalized.includes("/docs/superpowers/plans/")
  );
}

function normalizePostCompactReadStatePath(filePath: string): string {
  return filePath.replace(/\\/gu, "/");
}
