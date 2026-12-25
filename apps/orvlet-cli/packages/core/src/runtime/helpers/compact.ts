import { isAbsolute, resolve } from "node:path";
import { markSummaryDerivedFromExternalContent } from "./memory-extraction-entries.js";
import {
  createReadFileStatePathKey,
  IndexedReadFileStateMap,
} from "../../tool/read-file-state.js";
import type { ReadFileStateMap } from "../../tool/types.js";
import {
  CompactPhase,
  CompactReason,
  CompactTrigger,
  countContextPrefixMessages,
  estimateMessageTokens,
  isCoreError,
  maybeLocalMicrocompactMessages,
} from "../deps.js";
import type { LocalMicrocompactPolicyConfig } from "../deps.js";
import type { ModelMessageContent } from "@orvlet/contracts";
import {
  cloneModelMessageContent,
  cloneRuntimeMessageEntry,
  invalidateRuntimeTokenUsage,
  isRuntimeAttachmentEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { buildProviderRequestMessages } from "./provider-request-messages.js";
import { reduceRuntimeTokenUsageAfterMicrocompact } from "./compact-progressive-shedding.js";

export {
  shedRuntimeEntriesBeforeAutoCompact,
  type RuntimeProgressiveSheddingResult,
} from "./compact-progressive-shedding.js";

export {
  buildPostCompactFileRestore,
  buildPostCompactReadStateReminderEntries,
  readFreshMemoryIndexReadFileStateEntry,
  replaceReadFileStateAfterCompact,
  resolvePostCompactFileRestoreBudget,
  restorePostCompactFiles,
} from "./compact-post-reminders.js";
export type {
  PostCompactFileRead,
  PostCompactFileRestore,
  PostCompactFileRestoreBudget,
} from "./compact-post-reminders.js";
export { buildCompactTaskStatusEntries } from "./compact-task-status.js";
export type { CompactTaskStatusSnapshot } from "./compact-task-status.js";
export { countCompactPreservedRuntimeMessages } from "./compact-preservation.js";
export {
  estimateCompactPrefixTokens,
  estimateRuntimeEntryTokens,
  getRuntimeEntriesToSummarize,
  hasEnoughRuntimeEntriesToCompact,
  selectCompactEntries,
  selectCompactEntriesAfterPromptTooLong,
  selectCompactEntriesForInitialPromptTooLong,
  truncateCompactSummaryRequestEntriesAfterPromptTooLong,
} from "./compact-selection.js";
export type { CompactEntrySelection } from "./compact-selection.js";

interface RuntimeMicrocompactResult {
  decision: ReturnType<typeof maybeLocalMicrocompactMessages>["decision"];
  entries: readonly RuntimeMessageEntry[];
  payload?: ReturnType<typeof maybeLocalMicrocompactMessages>["payload"];
}

export function defaultCompactPhaseForTrigger(trigger: CompactTrigger): CompactPhase {
  switch (trigger) {
    case CompactTrigger.Auto:
      return CompactPhase.PreRequest;
    case CompactTrigger.Reactive:
      return CompactPhase.Reactive;
    case CompactTrigger.Manual:
    case CompactTrigger.Partial:
    case CompactTrigger.SessionMemory:
      return CompactPhase.StandaloneTurn;
  }
}

export function defaultCompactReasonForTrigger(trigger: CompactTrigger): CompactReason {
  switch (trigger) {
    case CompactTrigger.Auto:
      return CompactReason.ContextLimit;
    case CompactTrigger.Reactive:
      return CompactReason.ProviderOverflow;
    case CompactTrigger.Manual:
    case CompactTrigger.Partial:
      return CompactReason.UserRequested;
    case CompactTrigger.SessionMemory:
      return CompactReason.ContextLimit;
  }
}

export function compactFailureReasonFromError(error: unknown): string {
  if (isCoreError(error)) {
    return error.type;
  }
  return error instanceof Error && error.message.length > 0 ? error.message : "unknown";
}

export function buildPostCompactRuntimeEntries(
  activeEntries: readonly RuntimeMessageEntry[],
  summaryEntry: RuntimeMessageEntry,
  options: {
    postCompactReminderEntries?: readonly RuntimeMessageEntry[];
    preservedEntries?: readonly RuntimeMessageEntry[];
  } = {},
): RuntimeMessageEntry[] {
  // compact retains only metadata with the Signed-by prefix, avoiding user literal <system-reminder> being misread by the text rules.
  const prefixCount = countContextPrefixMessages(activeEntries);
  return [
    ...activeEntries.slice(0, prefixCount).map(cloneRuntimeEntry),
    cloneRuntimeEntry(markSummaryDerivedFromExternalContent(summaryEntry, activeEntries)),
    ...(options.preservedEntries ?? []).map(cloneCompactPreservedRuntimeEntry),
    ...(options.postCompactReminderEntries ?? []).map(cloneRuntimeEntry),
  ];
}

const FILE_STATE_TOOLS = new Set(["Read", "Edit", "Write", "HashlineEdit", "ApplyPatch"]);

export function maybeLocalMicrocompactRuntimeEntries(input: {
  config?: LocalMicrocompactPolicyConfig;
  currentTokenCount?: number;
  entries: readonly RuntimeMessageEntry[];
  lastAssistantCompletedAtMs?: number;
  nowMs?: number;
  readFileState?: ReadFileStateMap;
  workingDirectory?: string;
  useMidConversationSystem?: boolean;
}): RuntimeMicrocompactResult {
  const projection = buildProviderRequestMessages({
    entries: input.entries,
    applyCacheControl: false,
    useMidConversationSystem: input.useMidConversationSystem,
  });
  const providerMessages = projection.messages;
  const result = maybeLocalMicrocompactMessages({
    config: input.config,
    ...(input.currentTokenCount === undefined ? {} : { currentTokenCount: input.currentTokenCount }),
    lastAssistantCompletedAtMs: input.lastAssistantCompletedAtMs,
    messages: providerMessages,
    nowMs: input.nowMs,
  });

  if (!result.payload) {
    return {
      decision: result.decision,
      entries: input.entries,
    };
  }

  if (input.readFileState) {
    disarmReadFileStateForClearedToolCalls({
      entries: input.entries,
      clearedToolCallIds: result.payload.clearedToolCallIds,
      keptToolCallIds: result.payload.keptToolCallIds,
      readFileState: input.readFileState,
      workingDirectory: input.workingDirectory,
    });
  }

  const entries = [...input.entries];
  const clearedToolCallIds = new Set<string>(result.payload.clearedToolCallIds);
  const clearedContentByToolCallId = new Map(
    result.messages
      .filter(
        (message) =>
          message.role === "tool" &&
          message.toolCallId &&
          clearedToolCallIds.has(message.toolCallId),
      )
      .map((message) => [message.toolCallId!, cloneModelMessageContent(message.content)]),
  );

  // Stage-1 reasoning shedding updates older assistant entries in `result.messages`; map them
  // back to their exact source runtime entries so copy-on-write preserves them in history.
  const shedAssistantContentByEntry = new Map<RuntimeMessageEntry, ModelMessageContent>();
  for (let msgIndex = 0; msgIndex < result.messages.length; msgIndex += 1) {
    const before = providerMessages[msgIndex];
    const after = result.messages[msgIndex];
    const sourceEntry = projection.sourceEntries[msgIndex];
    if (
      !before ||
      !after ||
      !sourceEntry ||
      isRuntimeAttachmentEntry(sourceEntry) ||
      before.role !== "assistant" ||
      after.role !== "assistant"
    ) {
      continue;
    }
    if (countReasoningBlocks(after.content) < countReasoningBlocks(before.content)) {
      shedAssistantContentByEntry.set(sourceEntry, cloneModelMessageContent(after.content));
    }
  }

  let cumulativeSavedTokens = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (isRuntimeAttachmentEntry(entry)) continue;
    const shedContent = shedAssistantContentByEntry.get(entry);
    if (shedContent !== undefined) {
      const beforeTokens = estimateMessageTokens([entry.message]);
      const updatedMessage = { ...entry.message, content: shedContent };
      const afterTokens = estimateMessageTokens([updatedMessage]);
      const adjustedTokens =
        entry.tokens && cumulativeSavedTokens > 0
          ? reduceRuntimeTokenUsageAfterMicrocompact(entry.tokens, cumulativeSavedTokens)
          : entry.tokens;
      entries[index] = {
        ...entry,
        message: updatedMessage,
        ...(adjustedTokens ? { tokens: adjustedTokens } : {}),
      };
      cumulativeSavedTokens += Math.max(0, beforeTokens - afterTokens);
      continue;
    }
    if (entry.message.role === "assistant" && entry.tokens && cumulativeSavedTokens > 0) {
      // Earlier reasoning or tool results were shortened or cleared; reduce the runtime copy of
      // subsequent provider usage baselines by the tokens saved before this step so auto-compact
      // evaluates the post-microcompact size rather than stale pre-clear provider usage.
      entries[index] = {
        ...entry,
        tokens: reduceRuntimeTokenUsageAfterMicrocompact(entry.tokens, cumulativeSavedTokens),
      };
      continue;
    }
    if (entry.message.role !== "tool" || !entry.message.toolCallId) continue;
    const clearedContent = clearedContentByToolCallId.get(entry.message.toolCallId);
    if (!clearedContent) continue;
    const beforeTokens = estimateMessageTokens([entry.message]);
    const clearedMessage = {
      ...entry.message,
      content: clearedContent,
    };
    const afterTokens = estimateMessageTokens([clearedMessage]);
    cumulativeSavedTokens += Math.max(0, beforeTokens - afterTokens);
    // microcompact only changes the cleaned tool result; for that entry it does copy-on-write,
    // Avoid a deep copy of the entire history when preserving MessageHistory's read-only borrow.
    entries[index] = {
      ...entry,
      message: clearedMessage,
    };
  }

  return {
    decision: result.decision,
    entries,
    payload: result.payload,
  };
}

function countReasoningBlocks(content: ModelMessageContent): number {
  if (!Array.isArray(content)) return 0;
  let count = 0;
  for (const block of content) {
    if (block.type === "reasoning") count += 1;
  }
  return count;
}

function cloneRuntimeEntry(entry: RuntimeMessageEntry): RuntimeMessageEntry {
  return cloneRuntimeMessageEntry(entry);
}

function cloneCompactPreservedRuntimeEntry(entry: RuntimeMessageEntry): RuntimeMessageEntry {
  const cloned = cloneRuntimeEntry(entry);
  if (cloned.kind === "attachment" || cloned.message.role !== "assistant" || !cloned.tokens) {
    return cloned;
  }
  return {
    ...cloned,
    tokens: invalidateRuntimeTokenUsage(cloned.tokens),
  };
}

/**
 * Evicts `ReadFileState` entries for files whose `Read`/`Edit`/`Write` tool results were cleared
 * by microcompaction and are not still resident in `keptToolCallIds` (`specs/qwen-execution-hardening.md`),
 * preventing deterministic `file_unchanged` deadlocks when the model re-reads a cleared file.
 */
export function disarmReadFileStateForClearedToolCalls(input: {
  entries: readonly RuntimeMessageEntry[];
  clearedToolCallIds: readonly string[];
  keptToolCallIds: readonly string[];
  readFileState: ReadFileStateMap;
  workingDirectory?: string;
}): string[] {
  const clearedSet = new Set(input.clearedToolCallIds);
  if (clearedSet.size === 0 || input.readFileState.size === 0) return [];
  const keptSet = new Set(input.keptToolCallIds);
  const clearedPaths = new Set<string>();
  const keptPaths = new Set<string>();

  for (const entry of input.entries) {
    if (isRuntimeAttachmentEntry(entry) || entry.message.role !== "assistant") continue;
    for (const call of entry.message.toolCalls ?? []) {
      if (!FILE_STATE_TOOLS.has(call.name)) continue;
      const filePath = extractToolCallFilePath(call.input);
      if (!filePath) continue;
      const candidates = expandCandidatePaths(filePath, input.workingDirectory);
      if (keptSet.has(call.id)) {
        for (const p of candidates) keptPaths.add(p);
      } else if (clearedSet.has(call.id)) {
        for (const p of candidates) clearedPaths.add(p);
      }
    }
  }

  const evicted: string[] = [];
  for (const filePath of clearedPaths) {
    if (keptPaths.has(filePath)) continue;
    if (deleteReadFileStateEntriesForPath(input.readFileState, filePath)) {
      evicted.push(filePath);
    }
  }
  return evicted;
}

function extractToolCallFilePath(input: unknown): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const raw = record.file_path ?? record.path;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

function expandCandidatePaths(filePath: string, workingDirectory?: string): string[] {
  if (!workingDirectory || isAbsolute(filePath)) return [filePath];
  return [filePath, resolve(workingDirectory, filePath)];
}

function deleteReadFileStateEntriesForPath(
  readFileState: ReadFileStateMap,
  filePath: string,
): boolean {
  if (readFileState.size === 0) return false;
  if (readFileState instanceof IndexedReadFileStateMap) {
    const had = readFileState.rangeCountForPath(filePath) > 0;
    readFileState.deleteEntriesForPath(filePath);
    return had;
  }
  const targetPathKey = createReadFileStatePathKey(filePath);
  let removed = false;
  for (const [key, entry] of [...readFileState.entries()]) {
    if (createReadFileStatePathKey(entry.path) === targetPathKey) {
      readFileState.delete(key);
      removed = true;
    }
  }
  return removed;
}
