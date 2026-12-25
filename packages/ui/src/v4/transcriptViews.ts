// Transcript views (specs/transcript-views.md): Normal, Verbose, Summary and Thinking only change
// rendering.
// Pure helpers plus the per-task localStorage entry.
import type { ConversationRow, ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { isPinnedGeneratedMediaToolRow } from "@/lib/generatedMediaTools.js";
import { isInlineVisualReplyToolRow } from "@/lib/visualReplies.js";
import { detectRowMcpSignInPrompt } from "@/v4/McpSignInAction.js";
import { readAgentChapter } from "@/v4/sessionChapters.js";
import { getThreadRowIndex, type ThreadRowIndex } from "@/v4/threadRowIndex.js";

export type TranscriptView = "normal" | "verbose" | "summary" | "thinking";

export const TRANSCRIPT_VIEWS: readonly TranscriptView[] = ["normal", "verbose", "summary", "thinking"];
export const TRANSCRIPT_VIEW_STORAGE_KEY = "orvlet.transcriptView.v1";
export const TRANSCRIPT_VIEW_STORAGE_MAX_ENTRIES = 200;

export function isTranscriptView(value: unknown): value is TranscriptView {
  return value === "normal" || value === "verbose" || value === "summary" || value === "thinking";
}

export function normalizeTranscriptView(value: unknown): TranscriptView {
  return isTranscriptView(value) ? value : "normal";
}

export function nextTranscriptView(view: TranscriptView): TranscriptView {
  const index = TRANSCRIPT_VIEWS.indexOf(view);
  return TRANSCRIPT_VIEWS[(index + 1) % TRANSCRIPT_VIEWS.length]!;
}

function filterSummaryRows(
  rows: readonly ConversationRow[],
  lastAssistantTextRowIdByTurn: ReadonlyMap<string, number>,
): readonly ConversationRow[] {
  return rows.filter((row) => {
    switch (row.kind) {
      case "turnHeader":
      case "userInput":
        return true;
      case "assistantText":
        return lastAssistantTextRowIdByTurn.get(row.turnId) === row.rowId;
      case "toolCall":
        return readAgentChapter(row) !== null;
      default:
        return false;
    }
  });
}

function filterThinkingRows(
  rows: readonly ConversationRow[],
  lastAssistantTextRowIdByTurn: ReadonlyMap<string, number>,
): readonly ConversationRow[] {
  return rows.filter((row) => {
    switch (row.kind) {
      case "turnHeader":
      case "userInput":
      case "reasoning":
      case "toolCall":
        return true;
      case "assistantText":
        return lastAssistantTextRowIdByTurn.get(row.turnId) === row.rowId;
      default:
        return false;
    }
  });
}

/**
 * Summary keeps user messages, each turn's final assistant text and chapters (plus turn headers,
 * which carry no transcript content but anchor the turn). Thinking keeps the reasoning timeline:
 * user messages, reasoning, tool calls and each turn's final assistant text. Other views keep every
 * row.
 */
export function filterRowsForTranscriptView(
  rows: readonly ConversationRow[],
  view: TranscriptView,
  previousIndex?: ThreadRowIndex | null,
): readonly ConversationRow[] {
  if (view !== "summary" && view !== "thinking") return rows;
  const { lastAssistantTextRowIdByTurn } = getThreadRowIndex(rows, previousIndex);
  return view === "thinking"
    ? filterThinkingRows(rows, lastAssistantTextRowIdByTurn)
    : filterSummaryRows(rows, lastAssistantTextRowIdByTurn);
}

/**
 * Stateful per-pane transcript-view filter that threads the prior `ThreadRowIndex` across
 * live streaming ticks so indexing stays amortized O(1) instead of rebuilding on each tick.
 */
export function createTranscriptViewRowsFilter(): (
  rows: readonly ConversationRow[],
  view: TranscriptView,
) => readonly ConversationRow[] {
  let previousIndex: ThreadRowIndex | null = null;
  let lastRows: readonly ConversationRow[] | null = null;
  let lastView: TranscriptView | null = null;
  let lastFiltered: readonly ConversationRow[] = [];
  return (rows, view) => {
    if (lastRows === rows && lastView === view) {
      return lastFiltered;
    }
    if (view !== "summary" && view !== "thinking") {
      lastRows = rows;
      lastView = view;
      lastFiltered = rows;
      return rows;
    }
    const nextIndex = getThreadRowIndex(rows, previousIndex);
    previousIndex = nextIndex;
    const filtered =
      view === "thinking"
        ? filterThinkingRows(rows, nextIndex.lastAssistantTextRowIdByTurn)
        : filterSummaryRows(rows, nextIndex.lastAssistantTextRowIdByTurn);
    lastRows = rows;
    lastView = view;
    lastFiltered = filtered;
    return filtered;
  };
}

function isUserFacingToolRowWhenToolCallsHidden(row: ToolCallRow): boolean {
  if (row.status === "pendingApproval" || Boolean(row.approvalInteractionId)) return true;
  if (row.toolName === "AskUserQuestionAsync") return true;
  if (row.toolName === "AnswerCard" || row.toolName === "PreviewMockup") return true;
  if (isInlineVisualReplyToolRow(row)) return true;
  if (isPinnedGeneratedMediaToolRow(row)) return true;
  if (row.status === "error" && detectRowMcpSignInPrompt(row) !== null) return true;
  return false;
}

/**
 * Reading-mode "Hide tool calls" filter (specs/composer-and-thread-ergonomics.md): hides
 * intermediate tool calls and hook rows while preserving assistant replies, inline visual replies,
 * answer cards, mockup previews, pending approvals/async questions, user inputs, artifacts,
 * subagents, and timeline markers.
 */
export function filterRowsForHideToolCalls(
  rows: readonly ConversationRow[],
  hideToolCalls: boolean,
): readonly ConversationRow[] {
  if (!hideToolCalls) return rows;
  return rows.filter((row) => {
    if (row.kind === "hookInvocation") return false;
    if (row.kind === "toolCall") return isUserFacingToolRowWhenToolCallsHidden(row);
    return true;
  });
}

/** Turns whose reasoning blocks are provider summaries (specs/transcript-views.md). */
export function turnsWithReasoningSummaries(
  rows: readonly ConversationRow[],
  previousIndex?: ThreadRowIndex | null,
): ReadonlySet<string> {
  return getThreadRowIndex(rows, previousIndex).turnsWithSummaryReasoning;
}

export interface TranscriptViewStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

type StoredViews = Array<[string, TranscriptView]>;

export function transcriptViewEntryKey(workspaceKey: string, taskId: string): string {
  return `${workspaceKey}\u0000${taskId}`;
}

function readEntries(storage: TranscriptViewStorage | undefined): StoredViews {
  if (!storage) return [];
  try {
    const parsed = JSON.parse(storage.getItem(TRANSCRIPT_VIEW_STORAGE_KEY) ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is [string, TranscriptView] =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        isTranscriptView(entry[1]),
    );
  } catch {
    return [];
  }
}

export function readStoredTranscriptView(
  storage: TranscriptViewStorage | undefined,
  workspaceKey: string,
  taskId: string,
): TranscriptView | undefined {
  const key = transcriptViewEntryKey(workspaceKey, taskId);
  return readEntries(storage).find(([entryKey]) => entryKey === key)?.[1];
}

/**
 * Stores a task's view; the default removes the entry. Newest entries are kept last and the
 * oldest dropped past the cap. Returns false when storage refused the write.
 */
export function writeStoredTranscriptView(
  storage: TranscriptViewStorage | undefined,
  workspaceKey: string,
  taskId: string,
  view: TranscriptView,
  defaultView: TranscriptView,
): boolean {
  if (!storage) return false;
  const key = transcriptViewEntryKey(workspaceKey, taskId);
  const entries = readEntries(storage).filter(([entryKey]) => entryKey !== key);
  if (view !== defaultView) entries.push([key, view]);
  const capped = entries.slice(-TRANSCRIPT_VIEW_STORAGE_MAX_ENTRIES);
  try {
    storage.setItem(TRANSCRIPT_VIEW_STORAGE_KEY, JSON.stringify(capped));
    return true;
  } catch {
    return false;
  }
}

export function browserTranscriptViewStorage(): TranscriptViewStorage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}
