// Local per-row record of answer card interaction state (specs/intelligent-answers.md, "Card state
// across restarts and in-place revision"). One file per workspace identity in window storage, like the
// composer draft; never sent to a provider; removed with the conversation.
import { logger } from "@/logger.js";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Where a card's state lives: workspace identity, session and row. */
export interface AnswerCardStateAddress {
  workspaceKey: string;
  taskId: string;
  rowId: string;
}

type RowRecord = Record<string, unknown>;
interface StateFile {
  version: 1;
  tasks: Record<string, Record<string, RowRecord>>;
}

const KEY_PREFIX = "orvlet-answer-card-state:v1:";
export const ANSWER_CARD_STATE_MAX_BYTES = 32 * 1024;
export const ANSWER_CARD_STATE_MAX_ROWS = 64;

function browserStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const fileKey = (workspaceKey: string) => `${KEY_PREFIX}${encodeURIComponent(workspaceKey)}`;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function readFile(storage: StorageLike | null, key: string): StateFile | null {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(key) ?? null;
  } catch (error) {
    logger.warn("[answerCardStateStorage] read failed", { error: error instanceof Error ? error.message : String(error) });
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StateFile>;
    return parsed.version === 1 && isRecord(parsed.tasks) ? { version: 1, tasks: parsed.tasks as StateFile["tasks"] } : null;
  } catch {
    return null;
  }
}

function writeFile(storage: StorageLike | null, key: string, file: StateFile) {
  try {
    if (Object.keys(file.tasks).length === 0) storage?.removeItem(key);
    else storage?.setItem(key, JSON.stringify(file));
  } catch (error) {
    logger.warn("[answerCardStateStorage] write failed", { error: error instanceof Error ? error.message : String(error) });
  }
}

/** FNV-1a of the component definition, so a record stays small and a changed definition has its own state. */
export function answerCardComponentKey(definition: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < definition.length; index += 1) {
    hash ^= definition.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

export function readAnswerCardState(
  address: AnswerCardStateAddress,
  componentKey: string,
  storage: StorageLike | null = browserStorage(),
): unknown {
  const state = readFile(storage, fileKey(address.workspaceKey))?.tasks[address.taskId]?.[address.rowId]?.[componentKey];
  return isRecord(state) ? state : undefined;
}

export function writeAnswerCardState(
  address: AnswerCardStateAddress,
  componentKey: string,
  state: unknown,
  storage: StorageLike | null = browserStorage(),
): void {
  const key = fileKey(address.workspaceKey);
  const file = readFile(storage, key) ?? { version: 1 as const, tasks: {} };
  const rows = file.tasks[address.taskId] ?? {};
  const row: RowRecord = { ...rows[address.rowId] };
  const text = JSON.stringify(state);
  if (text === undefined || text === "{}" || text.length > ANSWER_CARD_STATE_MAX_BYTES) delete row[componentKey];
  else row[componentKey] = JSON.parse(text);
  delete rows[address.rowId];
  if (Object.keys(row).length > 0) rows[address.rowId] = row;
  const rowIds = Object.keys(rows);
  for (const stale of rowIds.slice(0, Math.max(0, rowIds.length - ANSWER_CARD_STATE_MAX_ROWS))) delete rows[stale];
  if (Object.keys(rows).length > 0) file.tasks[address.taskId] = rows;
  else delete file.tasks[address.taskId];
  writeFile(storage, key, file);
}

/** Removes every record of one session; called when the conversation is deleted. */
export function clearAnswerCardStateOfTask(
  workspaceKey: string,
  taskId: string,
  storage: StorageLike | null = browserStorage(),
): void {
  const key = fileKey(workspaceKey);
  const file = readFile(storage, key);
  if (!file || !(taskId in file.tasks)) return;
  delete file.tasks[taskId];
  writeFile(storage, key, file);
}

/** The address and component key of an interaction key `[scopeKey, definition]`, when its scope names a row. */
export function answerCardStateTarget(stateKey: string): { address: AnswerCardStateAddress; componentKey: string } | null {
  try {
    const [scopeKey, definition] = JSON.parse(stateKey) as [unknown, unknown];
    if (typeof scopeKey !== "string") return null;
    const scope = JSON.parse(scopeKey) as unknown;
    if (!Array.isArray(scope) || scope.length !== 3 || !scope.every((part) => typeof part === "string" && part)) return null;
    const [workspaceKey, taskId, rowId] = scope as string[];
    return { address: { workspaceKey: workspaceKey!, taskId: taskId!, rowId: rowId! }, componentKey: answerCardComponentKey(JSON.stringify(definition)) };
  } catch {
    return null;
  }
}
