// Session chapters (specs/session-chapters.md): derived from the conversation rows (MarkChapter tool
// calls) and the pins the Host stores with the task. Pure; the rail and the pin action consume it.
import type { ChapterPinRecord } from "@orvlet/shared";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";

export const MARK_CHAPTER_TOOL_NAME = "MarkChapter";
export const CHAPTER_TITLE_MAX_CHARS = 80;
/** Chapters the expanded rail lists before "Show all N chapters". */
export const CHAPTER_RAIL_PREVIEW_COUNT = 6;
/** Ticks the collapsed rail draws; it stays short so it never reaches the prompt navigator. */
export const CHAPTER_RAIL_TICK_COUNT = 4;

export interface SessionChapter {
  key: string;
  source: "agent" | "pinned";
  title: string;
  summary?: string;
  rowId: number;
  rowKey: string;
  turnId: string;
}

/** The stable key a pin refers to: the canonical entity id, else the deterministic row id. */
export function chapterRowKey(row: Pick<ConversationRow, "rowId" | "entityId">): string {
  return row.entityId?.trim() || `row:${row.rowId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readMarkChapterInput(input: unknown, inputText: string): { title?: string; summary?: string } {
  let value = input;
  if (!isRecord(value) && inputText.trim().startsWith("{")) {
    try {
      value = JSON.parse(inputText) as unknown;
    } catch {
      // A partial stream is not a chapter yet.
      return {};
    }
  }
  if (!isRecord(value)) return {};
  const title = typeof value.title === "string" ? value.title.trim() : "";
  const summary = typeof value.summary === "string" ? value.summary.trim() : "";
  return {
    ...(title ? { title: title.slice(0, CHAPTER_TITLE_MAX_CHARS) } : {}),
    ...(summary ? { summary } : {}),
  };
}

/** A MarkChapter call that counts as a chapter: named, and neither failed nor cancelled. */
export function readAgentChapter(
  row: ConversationRow,
): { title: string; summary?: string } | null {
  if (row.kind !== "toolCall" || row.toolName !== MARK_CHAPTER_TOOL_NAME) return null;
  if (row.status === "error" || row.status === "cancelled") return null;
  const { title, summary } = readMarkChapterInput(row.input, row.inputText);
  if (!title) return null;
  return { title, ...(summary ? { summary } : {}) };
}

/** The default title of a pinned message: its first non-empty line, trimmed. */
export function pinnedChapterTitle(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((entry) => entry.replace(/^#+\s*/, "").trim())
      .find((entry) => entry.length > 0) ?? "";
  if (line.length <= CHAPTER_TITLE_MAX_CHARS) return line || "Pinned message";
  return `${line.slice(0, CHAPTER_TITLE_MAX_CHARS - 1).trimEnd()}…`;
}

export interface SessionChapterList {
  chapters: SessionChapter[];
  /** Pins whose message is not in the loaded rows (earlier history). */
  unresolvedPinCount: number;
}

export function buildSessionChapters(
  rows: readonly ConversationRow[],
  pins: readonly ChapterPinRecord[],
): SessionChapterList {
  const pinByKey = new Map(pins.map((pin) => [pin.rowKey, pin]));
  const resolved = new Set<string>();
  const chapters: SessionChapter[] = [];
  for (const row of rows) {
    const agent = readAgentChapter(row);
    if (agent) {
      chapters.push({
        key: `agent:${row.rowId}`,
        source: "agent",
        title: agent.title,
        ...(agent.summary ? { summary: agent.summary } : {}),
        rowId: row.rowId,
        rowKey: chapterRowKey(row),
        turnId: row.turnId,
      });
      continue;
    }
    if (row.kind !== "userInput" && row.kind !== "assistantText") continue;
    const rowKey = chapterRowKey(row);
    const pin = pinByKey.get(rowKey);
    if (!pin || resolved.has(rowKey)) continue;
    resolved.add(rowKey);
    chapters.push({
      key: `pin:${rowKey}`,
      source: "pinned",
      title: pin.title,
      rowId: row.rowId,
      rowKey,
      turnId: row.turnId,
    });
  }
  chapters.sort((left, right) => left.rowId - right.rowId);
  return { chapters, unresolvedPinCount: pins.length - resolved.size };
}

/**
 * The Bookmarks view of the rail (specs/app-ui-refresh-2026-10.md §6, row 1803): the messages the
 * user pinned, in conversation order, each with its first line as the title.
 */
export function listBookmarks(chapters: readonly SessionChapter[]): SessionChapter[] {
  return chapters.filter((chapter) => chapter.source === "pinned");
}

/** The chapter the reader is in: the last one at or above the first visible row. */
export function resolveActiveChapterIndex(
  chapters: readonly SessionChapter[],
  firstVisibleRowId: number | undefined,
): number {
  if (firstVisibleRowId === undefined) return -1;
  let active = -1;
  for (let index = 0; index < chapters.length; index++) {
    if (chapters[index]!.rowId <= firstVisibleRowId) active = index;
    else break;
  }
  return active;
}
