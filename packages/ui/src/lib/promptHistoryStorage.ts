import { MAX_PROMPT_HISTORY } from "@/lib/promptHistory.js";
import type { PromptHistoryHit } from "@/lib/promptHistorySearch.js";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface EnumerableStorage extends StorageLike {
  readonly length: number;
  key(index: number): string | null;
}

/**
 * One recalled prompt. `s` is the task (session) it was sent to, when known, so deleting that task
 * removes it from recall (specs/task-history-deletion.md). Entries saved before tagging are plain
 * strings and have no task.
 */
interface PromptHistoryRecord {
  t: string;
  s?: string;
  /** When it was sent (milliseconds); entries saved before times were kept have none. */
  a?: number;
}

const PROMPT_HISTORY_STORAGE_KEY_PREFIX = "orvlet-chat-prompt-history:";

function getBrowserStorage(): EnumerableStorage | null {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function getPromptHistoryStorageKey(workspacePath: string) {
  return `${PROMPT_HISTORY_STORAGE_KEY_PREFIX}${workspacePath}`;
}

function toRecord(entry: unknown): PromptHistoryRecord | null {
  if (typeof entry === "string") {
    const text = entry.trim();
    return text ? { t: text } : null;
  }
  if (!entry || typeof entry !== "object") return null;
  const { t, s, a } = entry as { t?: unknown; s?: unknown; a?: unknown };
  if (typeof t !== "string" || !t.trim()) return null;
  return {
    t: t.trim(),
    ...(typeof s === "string" && s ? { s } : {}),
    ...(typeof a === "number" && Number.isFinite(a) && a > 0 ? { a } : {}),
  };
}

function readRecords(storage: StorageLike | null, key: string): PromptHistoryRecord[] {
  const rawValue = storage?.getItem(key);
  if (!rawValue) {
    return [];
  }

  try {
    const parsed: unknown = JSON.parse(rawValue);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .map(toRecord)
      .filter((record): record is PromptHistoryRecord => record !== null)
      .slice(-MAX_PROMPT_HISTORY);
  } catch {
    return [];
  }
}

export function readPromptHistoryEntries(
  workspacePath: string,
  storage: StorageLike | null = getBrowserStorage(),
): string[] {
  return readRecords(storage, getPromptHistoryStorageKey(workspacePath)).map((record) => record.t);
}

/**
 * Saves the recall list. An entry already stored keeps its task; a new entry is tagged with
 * `sessionId` (the task it is sent to), when known.
 */
export function persistPromptHistoryEntries(
  workspacePath: string,
  entries: readonly string[],
  storage: StorageLike | null = getBrowserStorage(),
  sessionId?: string | null,
) {
  const key = getPromptHistoryStorageKey(workspacePath);
  const previous = readRecords(storage, key);
  const texts = entries
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .slice(-MAX_PROMPT_HISTORY);
  // Previous entries are matched in order, so a prompt already stored keeps its task.
  let cursor = 0;
  const records = texts.map((text): PromptHistoryRecord => {
    const index = previous.findIndex((record, position) => position >= cursor && record.t === text);
    if (index >= 0) {
      cursor = index + 1;
      return previous[index]!;
    }
    const sentAt = Date.now();
    return sessionId ? { t: text, s: sessionId, a: sentAt } : { t: text, a: sentAt };
  });

  // Previous articleTalk to enter history only hangs on ChatView In memory, the whole section will be lost after updating the page or re-open the window
  // The user does not get the newly sent message. here it is changed to the key workspace Writing localStorage,
  // Keep the history after re-opening and avoid the history of the clue between different items.
  storage?.setItem(key, JSON.stringify(records));
}

/**
 * Prompts sent from a new-task draft before its session existed, per project: they are tagged when
 * the draft becomes a task (`tagPromptsAwaitingTask`).
 */
const promptsAwaitingTask = new Map<string, string[]>();

export function markPromptAwaitingTask(workspacePath: string, text: string): void {
  const key = getPromptHistoryStorageKey(workspacePath);
  const trimmed = text.trim();
  if (!trimmed) return;
  promptsAwaitingTask.set(key, [...(promptsAwaitingTask.get(key) ?? []), trimmed].slice(-MAX_PROMPT_HISTORY));
}

/** Tags the newest untagged entry of each prompt awaiting a task in this project with `sessionId`. */
export function tagPromptsAwaitingTask(
  workspacePath: string,
  sessionId: string,
  storage: StorageLike | null = getBrowserStorage(),
): void {
  const key = getPromptHistoryStorageKey(workspacePath);
  const pending = promptsAwaitingTask.get(key);
  promptsAwaitingTask.delete(key);
  if (!pending?.length || !storage || !sessionId) return;
  const records = readRecords(storage, key);
  let changed = false;
  for (const text of pending) {
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const record = records[index]!;
      if (record.t === text && !record.s) {
        records[index] = { ...record, s: sessionId };
        changed = true;
        break;
      }
    }
  }
  if (changed) storage.setItem(key, JSON.stringify(records));
}

/**
 * Deleting tasks removes the prompts sent to them from recall in every project
 * (specs/task-history-deletion.md).
 */
export function forgetPromptHistoryOfTasks(
  taskIds: readonly string[],
  storage: EnumerableStorage | null = getBrowserStorage(),
): void {
  if (!storage || taskIds.length === 0) return;
  const deleted = new Set(taskIds);
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key?.startsWith(PROMPT_HISTORY_STORAGE_KEY_PREFIX)) keys.push(key);
  }
  for (const key of keys) {
    const records = readRecords(storage, key);
    const kept = records.filter((record) => !record.s || !deleted.has(record.s));
    if (kept.length !== records.length) storage.setItem(key, JSON.stringify(kept));
  }
}

/**
 * Prompt-history search (specs/composer-v508-draft-history-quote-paste.md, row 1671): saved prompts
 * containing `query` (case-insensitive), the current workspace's newest first, then every other
 * workspace's newest first. Read-only.
 */
export function searchSavedPromptHistory(
  workspacePath: string,
  query: string,
  storage: EnumerableStorage | null = getBrowserStorage(),
): string[] {
  if (!storage) return [];
  const needle = query.trim().toLowerCase();
  const currentKey = getPromptHistoryStorageKey(workspacePath);
  const otherKeys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key?.startsWith(PROMPT_HISTORY_STORAGE_KEY_PREFIX) && key !== currentKey) otherKeys.push(key);
  }
  const result: string[] = [];
  for (const key of [currentKey, ...otherKeys.sort()]) {
    const records = readRecords(storage, key);
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const text = records[index]!.t;
      if (!needle || text.toLowerCase().includes(needle)) result.push(text);
    }
  }
  return result;
}

/** The workspace path a history storage key belongs to. */
function workspacePathOfKey(key: string): string {
  return key.slice(PROMPT_HISTORY_STORAGE_KEY_PREFIX.length);
}

/**
 * Every saved prompt of every workspace for the richer search (row 2062): the current workspace's
 * newest first, then each other workspace's newest first. Read-only.
 */
export function listSavedPromptHistoryHits(
  workspacePath: string,
  storage: EnumerableStorage | null = getBrowserStorage(),
): PromptHistoryHit[] {
  if (!storage) return [];
  const currentKey = getPromptHistoryStorageKey(workspacePath);
  const otherKeys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key?.startsWith(PROMPT_HISTORY_STORAGE_KEY_PREFIX) && key !== currentKey) otherKeys.push(key);
  }
  const hits: PromptHistoryHit[] = [];
  for (const key of [currentKey, ...otherKeys.sort()]) {
    const records = readRecords(storage, key);
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const record = records[index]!;
      hits.push({
        text: record.t,
        workspacePath: workspacePathOfKey(key),
        ...(record.s ? { taskId: record.s } : {}),
        ...(record.a ? { sentAt: record.a } : {}),
        source: "saved",
      });
    }
  }
  return hits;
}
