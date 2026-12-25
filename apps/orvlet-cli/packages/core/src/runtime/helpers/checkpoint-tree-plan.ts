// Checkpoint tree planning (specs/checkpoints.md). Pure functions only: the runtime method module
// loads events, artifacts and file states and passes them here, so the rules are unit-testable
// without a runtime, a file system or a session store.
import { structuredPatch } from "diff";

export type CheckpointRestoreMode = "both" | "files" | "conversation";
export type CheckpointExternalEditChoice = "keep" | "overwrite";

export interface HistoryPosition {
  time: number;
  sequence: number;
}

/** One file change of a history record. `after === undefined` means the result was not recorded. */
export interface HistoryFileChange {
  path: string;
  before: string | null;
  after: string | null | undefined;
}

/** A tool checkpoint or a restore record on the task's linear file history. */
export interface FileHistoryRecord {
  id: string;
  kind: "tool" | "restore";
  time: number;
  sequence: number;
  toolName: string;
  turnId?: string;
  messageId?: string;
  /** The assistant message that called the tool (row 3408: its tool-call rows hold the step's output). */
  toolMessageId?: string;
  /** Shell tools: their changes are not restorable and are only reported. */
  shell: boolean;
  /** `undefined` when the artifact could not be read. */
  changes: HistoryFileChange[] | undefined;
  readError?: string;
}

export type CheckpointBoundary =
  | { kind: "all" }
  | { kind: "after"; position: HistoryPosition }
  | { kind: "from"; position: HistoryPosition };

export function compareHistoryPosition(left: HistoryPosition, right: HistoryPosition): number {
  return left.time - right.time || left.sequence - right.sequence;
}

export function sortHistoryRecords<T extends HistoryPosition>(records: readonly T[]): T[] {
  return [...records].sort(compareHistoryPosition);
}

/** Records a restore to `boundary` has to undo, oldest first. */
export function recordsAfterBoundary(
  records: readonly FileHistoryRecord[],
  boundary: CheckpointBoundary,
): FileHistoryRecord[] {
  return sortHistoryRecords(records).filter((record) => {
    if (boundary.kind === "all") return true;
    const order = compareHistoryPosition(record, boundary.position);
    return boundary.kind === "after" ? order > 0 : order >= 0;
  });
}

export interface PlannedPathTarget {
  path: string;
  /** Content the file must have after the restore; `null` = the file must not exist. */
  target: string | null;
  /** Content the newest record left behind; `undefined` = not recorded. */
  expected: string | null | undefined;
  toolNames: Set<string>;
  recordCount: number;
}

export interface PathTargetPlan {
  paths: Map<string, PlannedPathTarget>;
  /** Paths changed by shell tools after the checkpoint (not restorable). */
  notTracked: Map<string, Set<string>>;
  /** Records whose artifact could not be read. Any entry blocks a file restore. */
  unreadableRecords: Array<{ id: string; message: string }>;
}

/** Folds the records to undo into one target per path (earliest `before`, newest `after`). */
export function planPathTargets(recordsOldestFirst: readonly FileHistoryRecord[]): PathTargetPlan {
  const paths = new Map<string, PlannedPathTarget>();
  const notTracked = new Map<string, Set<string>>();
  const unreadableRecords: PathTargetPlan["unreadableRecords"] = [];
  for (const record of [...recordsOldestFirst].reverse()) {
    if (record.shell) {
      for (const change of record.changes ?? []) {
        const tools = notTracked.get(change.path) ?? new Set<string>();
        tools.add(record.toolName);
        notTracked.set(change.path, tools);
      }
      continue;
    }
    if (!record.changes) {
      unreadableRecords.push({
        id: record.id,
        message: record.readError ?? "The checkpoint could not be read.",
      });
      continue;
    }
    for (const change of record.changes) {
      const existing = paths.get(change.path);
      if (existing) {
        existing.target = change.before;
        existing.recordCount += 1;
        existing.toolNames.add(record.toolName);
        continue;
      }
      paths.set(change.path, {
        path: change.path,
        target: change.before,
        expected: change.after,
        toolNames: new Set([record.toolName]),
        recordCount: 1,
      });
    }
  }
  return { paths, notTracked, unreadableRecords };
}

export type CurrentFileState = { exists: boolean; content: string | null } | { error: string };

export type PlannedFileStatus =
  | "restore"
  | "create"
  | "delete"
  | "unchanged"
  | "externalEdit"
  | "unreadable";

export function currentContent(state: CurrentFileState): string | null | undefined {
  if ("error" in state) return undefined;
  return state.exists ? state.content : null;
}

/** Status of one path given what is on disk now. */
export function classifyPlannedPath(
  planned: Pick<PlannedPathTarget, "target" | "expected">,
  state: CurrentFileState,
): { status: PlannedFileStatus; message?: string } {
  if ("error" in state) return { status: "unreadable", message: state.error };
  const current = currentContent(state);
  if (current === planned.target) return { status: "unchanged" };
  if (planned.expected === undefined) {
    return {
      status: "unreadable",
      message: "The checkpoint did not record the result of this change.",
    };
  }
  if (current !== planned.expected) return { status: "externalEdit" };
  return { status: writeActionFor(planned.target, current ?? null) };
}

export function writeActionFor(
  target: string | null,
  current: string | null,
): "restore" | "create" | "delete" {
  if (target === null) return "delete";
  if (current === null) return "create";
  return "restore";
}

/** Whether a path with this status is written for the given external-edit choice. */
export function shouldWritePath(
  status: PlannedFileStatus,
  choice: CheckpointExternalEditChoice | undefined,
): boolean {
  if (status === "restore" || status === "create" || status === "delete") return true;
  return status === "externalEdit" && choice === "overwrite";
}

export interface DiffHunkLike {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

/** Content above this size is summarized without a diff to keep previews bounded. */
export const CHECKPOINT_PREVIEW_DIFF_MAX_CHARS = 200_000;

export function diffForPreview(
  path: string,
  from: string | null,
  to: string | null,
): { hunks: DiffHunkLike[]; additions: number; deletions: number; omitted: boolean } {
  const left = from ?? "";
  const right = to ?? "";
  if (left.length + right.length > CHECKPOINT_PREVIEW_DIFF_MAX_CHARS) {
    return { hunks: [], additions: 0, deletions: 0, omitted: true };
  }
  const patch = structuredPatch(path, path, left, right, undefined, undefined, { context: 3 });
  let additions = 0;
  let deletions = 0;
  const hunks = patch.hunks.map((hunk) => {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions += 1;
      else if (line.startsWith("-")) deletions += 1;
    }
    return {
      oldStart: hunk.oldStart,
      oldLines: hunk.oldLines,
      newStart: hunk.newStart,
      newLines: hunk.newLines,
      lines: [...hunk.lines],
    };
  });
  return { hunks, additions, deletions, omitted: false };
}

export function countHunkLines(hunks: readonly { lines: readonly string[] }[]): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions += 1;
      else if (line.startsWith("-")) deletions += 1;
    }
  }
  return { additions, deletions };
}

// ── Conversation ─────────────────────────────────────────────────────────────

export interface ConversationMessageRef {
  id: string;
  /** A real user prompt (not a summary, not a synthetic notice) starts a turn. */
  startsTurn: boolean;
  turnId?: string;
  createdAt: number;
  preview?: string;
}

export interface ConversationTurn {
  index: number;
  userMessageId: string;
  turnId?: string;
  createdAt: number;
  preview?: string;
  messageIds: string[];
}

/** Groups the active branch into turns; messages before the first prompt are not a turn. */
export function groupConversationTurns(
  active: readonly ConversationMessageRef[],
): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  for (const message of active) {
    if (message.startsTurn) {
      turns.push({
        index: turns.length + 1,
        userMessageId: message.id,
        ...(message.turnId ? { turnId: message.turnId } : {}),
        createdAt: message.createdAt,
        ...(message.preview ? { preview: message.preview } : {}),
        messageIds: [message.id],
      });
      continue;
    }
    turns.at(-1)?.messageIds.push(message.id);
  }
  return turns;
}

/**
 * Active message ids to keep for "state after turn <userMessageId>" (`null` = before the first
 * turn). Returns `undefined` when the turn is not on the active branch.
 */
export function conversationKeepForTurn(
  active: readonly ConversationMessageRef[],
  userMessageId: string | null,
): string[] | undefined {
  if (userMessageId === null) {
    const firstTurn = active.findIndex((message) => message.startsTurn);
    return firstTurn < 0 ? active.map((message) => message.id) : [];
  }
  const index = active.findIndex((message) => message.id === userMessageId);
  if (index < 0 || !active[index]!.startsTurn) return undefined;
  const next = active.findIndex((message, position) => position > index && message.startsTurn);
  return (next < 0 ? active : active.slice(0, next)).map((message) => message.id);
}

export function sameMessageIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

// ── Timeline ────────────────────────────────────────────────────────────────

export function recordBelongsToTurn(record: FileHistoryRecord, turn: ConversationTurn): boolean {
  if (record.kind !== "tool") return false;
  if (record.turnId && turn.turnId && record.turnId === turn.turnId) return true;
  return record.messageId !== undefined && turn.messageIds.includes(record.messageId);
}

/** Consecutive tool records of one assistant message form one step (tool batch). */
function stepKey(record: FileHistoryRecord): string {
  return record.toolMessageId ? `tool:${record.toolMessageId}` : `user:${record.messageId ?? ""}`;
}

export function groupTurnSteps(records: readonly FileHistoryRecord[]): FileHistoryRecord[][] {
  const steps: FileHistoryRecord[][] = [];
  for (const record of sortHistoryRecords(records)) {
    const last = steps.at(-1);
    // One step per assistant message's tool batch (row 3408); older records without a tool message id
    // group by their user message.
    if (last && stepKey(last.at(-1)!) === stepKey(record)) {
      last.push(record);
      continue;
    }
    steps.push([record]);
  }
  return steps;
}

/** Position of "after this turn": its newest record, or its prompt when it changed nothing. */
export function turnEndPosition(
  turn: ConversationTurn,
  turnRecords: readonly FileHistoryRecord[],
): HistoryPosition {
  const newest = sortHistoryRecords(turnRecords).at(-1);
  if (newest) return { time: newest.time, sequence: newest.sequence };
  return { time: turn.createdAt, sequence: Number.MAX_SAFE_INTEGER };
}

export type ParsedCheckpointId =
  | { kind: "start" }
  | { kind: "turn"; userMessageId: string }
  | { kind: "step"; checkpointId: string }
  | { kind: "restore"; restoreId: string }
  | { kind: "compaction"; boundaryId: string };

export function parseCheckpointTreeId(id: string): ParsedCheckpointId | null {
  if (id === "start") return { kind: "start" };
  const separator = id.indexOf(":");
  if (separator <= 0) return null;
  const prefix = id.slice(0, separator);
  const value = id.slice(separator + 1);
  if (!value) return null;
  if (prefix === "turn") return { kind: "turn", userMessageId: value };
  if (prefix === "step") return { kind: "step", checkpointId: value };
  if (prefix === "restore") return { kind: "restore", restoreId: value };
  if (prefix === "compaction") return { kind: "compaction", boundaryId: value };
  return null;
}

export function isShellToolName(toolName: string): boolean {
  const normalized = toolName.toLowerCase().replace(/[^a-z0-9]/g, "");
  return (
    normalized === "bash" ||
    normalized === "shell" ||
    normalized.includes("terminal") ||
    normalized.endsWith("shell")
  );
}
