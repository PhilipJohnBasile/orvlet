import { commitScratchpadConversationTransition, scratchpadBoundaryForMessages } from "../helpers/scratchpad-conversation-transition.js";
import type { PipelineScratchpadCheckpoint } from "../../subagent/pipeline-scratchpad-checkpoint.js";
import { parsePipelineScratchpadCheckpoint } from "../../subagent/pipeline-scratchpad-checkpoint.js";
import type { SessionEntryInfo, SessionRevert } from "@orvlet/contracts";
import { settleTurnBriefs } from "../turn-briefs/settlement.js";
/* eslint-disable max-lines -- list, preview and apply share one loader so the preview and the applied plan never diverge. */
// Checkpoint tree: list, preview and apply restores and redo (specs/checkpoints.md).
import { isAbsolute, relative } from "node:path";
import { fileStateAtBoundary, type CheckpointPathState } from "../helpers/checkpoint-file-state.js";
import { loadGitStepCheckpoints, type GitStepCheckpointRecord } from "../helpers/git-step-checkpoint.js";
import { gitStepKey, turnStepsWithGit, withGitFileState, type GitFileStateFields } from "./checkpoint-tree-git.js";
import {
  RewindScope,
  RewindStrategy,
  SessionEventType,
  getCurrentTraceContext,
  isFileSystemPortError,
  parseCheckpointCreatedPayload,
  parseRewindTriggeredPayload,
  parseWorkspaceCheckpointArtifact,
  selectActiveConversationBranch,
  traceContextToLogContext,
} from "../deps.js";
import type {
  MessageId,
  MessageWithParts,
  SessionEvent,
  SessionId,
  TraceContext,
} from "../deps.js";
import type { WorkspaceId } from "@orvlet/contracts";
import { previewTextFromMessage } from "../helpers/index.js";
import {
  classifyPlannedPath,
  conversationKeepForTurn,
  currentContent,
  diffForPreview,
  groupConversationTurns,
  isShellToolName,
  parseCheckpointTreeId,
  planPathTargets,
  recordBelongsToTurn,
  recordsAfterBoundary,
  sameMessageIds,
  shouldWritePath,
  sortHistoryRecords,
  turnEndPosition,
  type CheckpointBoundary,
  type CheckpointExternalEditChoice,
  type CheckpointRestoreMode,
  type ConversationMessageRef,
  type ConversationTurn,
  type CurrentFileState,
  type DiffHunkLike,
  type FileHistoryRecord,
  type HistoryFileChange,
  type PlannedFileStatus,
} from "../helpers/checkpoint-tree-plan.js";
import { resolveCheckpointAfterContent, resolveCheckpointFilePath } from "./file-rewind.js";
import {
  cancelRemovedBranchBackgroundTasks,
  rebuildConversationDerivedState,
} from "./rewind-message.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  conversationKeepBeforeCompaction,
  findCompactionPoints,
  type CompactionPoint,
} from "../helpers/checkpoint-tree-compaction.js";

export const SESSION_ENTRY_CHECKPOINT_RESTORE = "runtime/checkpoint_restore" as const;
const RESTORE_SNAPSHOT_KIND = "checkpoint_restore_snapshot";
const RESTORE_SNAPSHOT_CONTENT_TYPE = "application/vnd.orvlet.checkpoint-restore+json";
const RESTORE_TOOL_NAME = "CheckpointRestore";

/**
 * Conversation side effects shared with edit/retry. A field (not a direct call) so unit tests can
 * observe the committed branch without building a full model context.
 */
export const checkpointConversationEffects = {
  cancelRemovedBranchBackgroundTasks,
  rebuildConversationDerivedState,
};
const ARTIFACT_CACHE_LIMIT = 512;

// ── Public result types (structurally equal to the v4 protocol schemas) ─────

export interface CheckpointTreeFile {
  path: string;
  additions?: number;
  deletions?: number;
}

export type CheckpointTreeItem =
  | { kind: "start"; id: "start"; depth: 0 }
  | {
      kind: "turn";
      id: string;
      depth: 0;
      turnIndex: number;
      preview: string;
      createdAt: number;
      files: CheckpointTreeFile[];
      unreadableFileCount: number;
      latest: boolean;
      /** Row 3408: the turn's message ids, to find its tool calls in the conversation. */
      messageIds?: string[];
    }
  | {
      kind: "step";
      id: string;
      depth: 1;
      turnIndex: number;
      stepIndex: number;
      createdAt: number;
      toolNames: string[];
      files: CheckpointTreeFile[];
      unreadableFileCount: number;
      /** Row 3408: the assistant message id(s) that called the step's tools, to find its tool calls. */
      messageIds?: string[];
    }
  | {
      kind: "branch";
      id: string;
      depth: 1;
      restoredAt: number;
      targetId: string;
      mode: CheckpointRestoreMode;
      undoneTurns: Array<{ turnIndex: number; preview: string }>;
      files: CheckpointTreeFile[];
      conversationChanged: boolean;
      /** Set when this restore was a redo: it names the branch that was re-applied. */
      redoOf?: string;
    }
  | { kind: "fork"; id: string; depth: 1; sessionId: string; title: string; createdAt: number }
  | {
      kind: "compaction";
      id: string;
      depth: 1;
      createdAt: number;
      automatic: boolean;
      tokensBefore?: number;
      tokensAfter?: number;
      /** The turn the conversation goes back to; absent means before the first turn. */
      restoresToTurnIndex?: number;
    };

export interface CheckpointTreeResult {
  items: CheckpointTreeItem[];
  forkedFrom?: { sessionId: string; title: string };
  running: boolean;
  /** Row 3136: this runtime can restore an earlier conversation state (checkpoint restore). */
  canRewindConversation?: boolean;
}

export interface CheckpointRestorePreviewFile {
  path: string;
  status: PlannedFileStatus;
  message?: string;
  additions: number;
  deletions: number;
  hunks: DiffHunkLike[];
  diffOmitted: boolean;
}

export interface CheckpointModeAvailability {
  available: boolean;
  reason?: CheckpointModeUnavailableReason;
}

export type CheckpointModeUnavailableReason =
  | "conversationInsideTurn"
  | "conversationUnchanged"
  | "conversationNotChangedByRestore"
  | "conversationEditedLater"
  | "conversationUnavailable"
  | "filesUnchanged"
  | "filesUnreadable"
  | "compactionConversationOnly";

/** Row 3408: file state at a checkpoint (specs/trajectory-time-travel-row3408.md). */
export interface CheckpointFileStateResult extends GitFileStateFields {
  checkpointId: string;
  files: CheckpointPathState[];
  notTracked: Array<{ path: string; toolNames: string[] }>;
  unreadable: Array<{ id: string; message: string }>;
}

/** Largest file content a checkpoint file state carries (the workspace text-file limit). */
const CHECKPOINT_FILE_STATE_MAX_BYTES = 2 * 1024 * 1024;

export interface CheckpointRestorePreview {
  checkpointId: string;
  modes: Record<CheckpointRestoreMode, CheckpointModeAvailability>;
  conversation: { changed: boolean; removedTurnCount: number; restoredTurnCount: number } | null;
  files: CheckpointRestorePreviewFile[];
  notTracked: Array<{ path: string; toolNames: string[] }>;
  externalEditCount: number;
}

export type CheckpointRestoreBlockReason =
  | "checkpointNotFound"
  | "modeUnavailable"
  | "externalEdits"
  | "unreadableFiles"
  | "running"
  | "writeFailed";

export type CheckpointRestoreApplyResult =
  | {
      applied: true;
      restoreId: string;
      conversationChanged: boolean;
      writtenFileCount: number;
      preview: CheckpointRestorePreview;
      response: string;
    }
  | {
      applied: false;
      reason: CheckpointRestoreBlockReason;
      preview?: CheckpointRestorePreview;
      response: string;
    };

// ── Restore records ─────────────────────────────────────────────────────────

interface RestoreRecordData {
  version: 1;
  restoreId: string;
  createdAt: number;
  sequence: number;
  targetCheckpointId: string;
  mode: CheckpointRestoreMode;
  snapshotRef?: string;
  paths: string[];
  conversation?: {
    priorActiveMessageIds: string[];
    activeMessageIds: string[];
    scratchpad?: { prior: PipelineScratchpadCheckpoint; target: PipelineScratchpadCheckpoint };
  };
  undoneTurns: Array<{ turnIndex: number; preview: string }>;
}

const memoryRestoreRecords = new WeakMap<object, RestoreRecordData[]>();
interface CachedArtifact {
  changes: HistoryFileChange[];
  toolName?: string;
}

const artifactCache = new WeakMap<object, Map<string, CachedArtifact>>();

function readRestoreRecordData(value: unknown): RestoreRecordData | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const data = value as Partial<RestoreRecordData>;
  if (
    data.version !== 1 ||
    typeof data.restoreId !== "string" ||
    typeof data.createdAt !== "number" ||
    typeof data.sequence !== "number" ||
    typeof data.targetCheckpointId !== "string" ||
    (data.mode !== "both" && data.mode !== "files" && data.mode !== "conversation") ||
    !Array.isArray(data.paths) ||
    !Array.isArray(data.undoneTurns)
  ) {
    return null;
  }
  if (data.snapshotRef !== undefined && typeof data.snapshotRef !== "string") return null;
  if (data.conversation !== undefined) {
    const conversation = data.conversation as Partial<RestoreRecordData["conversation"]>;
    if (
      !conversation ||
      !Array.isArray(conversation.priorActiveMessageIds) ||
      !Array.isArray(conversation.activeMessageIds)
    ) {
      return null;
    }
  }
  if (data.conversation?.scratchpad) {
    try {
      const owner = data.conversation.scratchpad.prior.ownerSessionId;
      const prior = parsePipelineScratchpadCheckpoint(data.conversation.scratchpad.prior, owner);
      parsePipelineScratchpadCheckpoint(data.conversation.scratchpad.target, prior.ownerSessionId);
    } catch { return null; }
  }
  return data as RestoreRecordData;
}

async function loadRestoreRecords(this: AgentRuntimeInternal, snapshot?: SessionEntryInfo[]): Promise<RestoreRecordData[]> {
  const memory = memoryRestoreRecords.get(this) ?? [];
  if (!this.sessionStore?.sessionEntries) return [...memory];
  const entries = snapshot ?? await this.sessionStore.sessionEntries({
    sessionID: this.sessionId,
    type: SESSION_ENTRY_CHECKPOINT_RESTORE,
  });
  const byId = new Map<string, RestoreRecordData>();
  for (const entry of entries) {
    const data = readRestoreRecordData(entry.data);
    if (data) byId.set(data.restoreId, data);
  }
  for (const record of memory) byId.set(record.restoreId, record);
  return sortHistoryRecords(
    [...byId.values()].map((record) => ({
      ...record,
      time: record.createdAt,
    })),
  );
}

async function saveRestoreRecord(
  this: AgentRuntimeInternal,
  record: RestoreRecordData,
): Promise<void> {
  const memory = memoryRestoreRecords.get(this) ?? [];
  memory.push(record);
  memoryRestoreRecords.set(this, memory);
  if (!this.sessionStore?.saveSessionEntry) return;
  await this.sessionStore.saveSessionEntry({
    id: `checkpoint-restore:${record.restoreId}`,
    sessionID: this.sessionId,
    type: SESSION_ENTRY_CHECKPOINT_RESTORE,
    touchSession: false,
    time: { created: record.createdAt, updated: record.createdAt },
    data: record,
  });
}

// ── Loading ─────────────────────────────────────────────────────────────────

interface CheckpointTreeState {
  expectedRevert: SessionRevert | null;
  expectedRestoreEntries: SessionEntryInfo[];
  traceContext: TraceContext;
  persistedMessages: MessageWithParts[];
  active: ConversationMessageRef[];
  activeMessages: MessageWithParts[];
  turns: ConversationTurn[];
  records: FileHistoryRecord[];
  restoreRecords: RestoreRecordData[];
  events: SessionEvent[];
  /** Git step checkpoints (row 3408), oldest first. */
  gitRecords: GitStepCheckpointRecord[];
}

async function loadState(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
  signal?: AbortSignal,
): Promise<CheckpointTreeState> {
  const events = await this.eventStore.getEvents(this.sessionId);
  const session = this.sessionStore ? await this.sessionStore.getSession(this.sessionId) : null;
  const persistedMessages = this.sessionStore
    ? await this.sessionStore.messages({ sessionID: this.sessionId })
    : [];
  const activeMessages = selectActiveConversationBranch(persistedMessages, {
    branchCutAfterMessageId: session?.revert?.branchCutAfterMessageID,
    rewindCreatedMessageId: session?.revert?.createdMessageID,
    rewindKeptMessageIds: session?.revert?.keptMessageIDs,
    rewindTargetMessageId: session?.revert?.targetMessageID,
  });
  const active = activeMessages.map(toConversationRef);
  const expectedRestoreEntries = await this.sessionStore?.sessionEntries?.({sessionID: this.sessionId, type: SESSION_ENTRY_CHECKPOINT_RESTORE}) ?? [];
  const restoreRecords = await loadRestoreRecords.call(this, expectedRestoreEntries);
  const records: FileHistoryRecord[] = [];
  for (const event of events) {
    if (event.type !== SessionEventType.CheckpointCreated) continue;
    let checkpoint;
    try {
      checkpoint = parseCheckpointCreatedPayload(event.payload);
    } catch {
      continue;
    }
    if (checkpoint.scope !== RewindScope.Workspace && checkpoint.scope !== RewindScope.Both) {
      continue;
    }
    const loaded = await readToolRecordChanges.call(this, checkpoint.snapshotRef, traceContext, signal);
    records.push({
      id: checkpoint.checkpointId,
      kind: "tool",
      time: event.timestamp.getTime(),
      sequence: event.sequenceNumber,
      toolName: loaded.toolName ?? "unknown",
      ...(event.turnId ? { turnId: String(event.turnId) } : {}),
      messageId: String(checkpoint.messageId),
      ...(checkpoint.toolMessageId ? { toolMessageId: String(checkpoint.toolMessageId) } : {}),
      shell: isShellToolName(loaded.toolName ?? ""),
      changes: loaded.changes,
      ...(loaded.error ? { readError: loaded.error } : {}),
    });
  }
  for (const restore of restoreRecords) {
    if (!restore.snapshotRef) continue;
    const loaded = await readRestoreSnapshotChanges.call(
      this,
      restore.snapshotRef,
      traceContext,
      signal,
    );
    records.push({
      id: restore.restoreId,
      kind: "restore",
      time: restore.createdAt,
      sequence: restore.sequence,
      toolName: RESTORE_TOOL_NAME,
      shell: false,
      changes: loaded.changes,
      ...(loaded.error ? { readError: loaded.error } : {}),
    });
  }
  return {
    traceContext,
    persistedMessages,
    expectedRevert: session?.revert ?? null,
    expectedRestoreEntries,
    active,
    activeMessages,
    turns: groupConversationTurns(active),
    records: sortHistoryRecords(records),
    restoreRecords,
    events,
    gitRecords: await loadGitStepCheckpoints(this),
  };
}

function toConversationRef(message: MessageWithParts): ConversationMessageRef {
  const info = message.info;
  const startsTurn = info.role === "user" && !info.summary && info.synthetic !== true;
  const preview = startsTurn ? previewTextFromMessage(message) : undefined;
  return {
    id: String(info.id),
    startsTurn,
    ...(info.anchor?.turnId ? { turnId: String(info.anchor.turnId) } : {}),
    createdAt: info.time.created,
    ...(preview ? { preview } : {}),
  };
}

async function readToolRecordChanges(
  this: AgentRuntimeInternal,
  snapshotRef: string,
  traceContext: TraceContext,
  signal?: AbortSignal,
): Promise<{ changes?: HistoryFileChange[]; toolName?: string; error?: string }> {
  if (!this.artifactStore) return { error: "Checkpoint storage is not available." };
  const cache = cacheFor(this);
  const cached = cache.get(`tool:${snapshotRef}`);
  if (cached) return cached;
  try {
    const read = await this.artifactStore.readToolResultArtifact(
      { uri: snapshotRef, trace: traceContext },
      { signal },
    );
    const artifact = parseWorkspaceCheckpointArtifact(JSON.parse(read.content));
    const changes = artifact.files.map((file) => ({
      path: resolveCheckpointFilePath(this.workspaceRoot, file.path),
      before: file.existedBefore ? file.beforeContent : null,
      after: resolveCheckpointAfterContent(file),
    }));
    const loaded = { changes, toolName: artifact.toolName };
    remember(cache, `tool:${snapshotRef}`, loaded);
    return loaded;
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

async function readRestoreSnapshotChanges(
  this: AgentRuntimeInternal,
  snapshotRef: string,
  traceContext: TraceContext,
  signal?: AbortSignal,
): Promise<{ changes?: HistoryFileChange[]; error?: string }> {
  if (!this.artifactStore) return { error: "Checkpoint storage is not available." };
  const cache = cacheFor(this);
  const cached = cache.get(`restore:${snapshotRef}`);
  if (cached) return { changes: cached.changes };
  try {
    const read = await this.artifactStore.readToolResultArtifact(
      { uri: snapshotRef, trace: traceContext },
      { signal },
    );
    const parsed = JSON.parse(read.content) as {
      kind?: unknown;
      files?: Array<{ path?: unknown; before?: unknown; after?: unknown }>;
    };
    if (parsed.kind !== RESTORE_SNAPSHOT_KIND || !Array.isArray(parsed.files)) {
      return { error: "The restore snapshot has an unknown format." };
    }
    const changes: HistoryFileChange[] = [];
    for (const file of parsed.files) {
      if (
        typeof file.path !== "string" ||
        (file.before !== null && typeof file.before !== "string") ||
        (file.after !== null && typeof file.after !== "string")
      ) {
        return { error: "The restore snapshot has an unknown format." };
      }
      changes.push({ path: file.path, before: file.before, after: file.after });
    }
    remember(cache, `restore:${snapshotRef}`, { changes });
    return { changes };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function cacheFor(runtime: object): Map<string, CachedArtifact> {
  let cache = artifactCache.get(runtime);
  if (!cache) {
    cache = new Map();
    artifactCache.set(runtime, cache);
  }
  return cache;
}

function remember(cache: Map<string, CachedArtifact>, key: string, value: CachedArtifact): void {
  cache.set(key, value);
  while (cache.size > ARTIFACT_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function readCurrentState(
  this: AgentRuntimeInternal,
  path: string,
  traceContext: TraceContext,
  signal?: AbortSignal,
): Promise<CurrentFileState> {
  if (!this.fileSystemPort) return { error: "File access is not available." };
  try {
    const read = await this.fileSystemPort.readTextFile({ path, trace: traceContext }, { signal });
    return { exists: true, content: read.content };
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "not_found") {
      return { exists: false, content: null };
    }
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function displayPath(workspaceRoot: string, path: string): string {
  if (!isAbsolute(path)) return path;
  const relativePath = relative(workspaceRoot, path);
  return relativePath && !relativePath.startsWith("..") && !isAbsolute(relativePath)
    ? relativePath
    : path;
}

// ── Target resolution ───────────────────────────────────────────────────────

interface ResolvedTarget {
  checkpointId: string;
  boundary: CheckpointBoundary;
  /** Active message ids to keep, or an unavailable reason. */
  conversation:
    | { kind: "keep"; messageIds: string[] }
    | { kind: "unavailable"; reason: CheckpointModeUnavailableReason };
  restoreRecord?: RestoreRecordData;
  /** Files cannot go back to this checkpoint (a compaction is conversation-only). */
  filesUnavailableReason?: CheckpointModeUnavailableReason;
}

function resolveTarget(state: CheckpointTreeState, checkpointId: string): ResolvedTarget | null {
  const parsed = parseCheckpointTreeId(checkpointId);
  if (!parsed) return null;
  if (parsed.kind === "start") {
    return {
      checkpointId,
      boundary: { kind: "all" },
      conversation: { kind: "keep", messageIds: conversationKeepForTurn(state.active, null) ?? [] },
    };
  }
  if (parsed.kind === "turn") {
    const turn = state.turns.find((candidate) => candidate.userMessageId === parsed.userMessageId);
    const keep = conversationKeepForTurn(state.active, parsed.userMessageId);
    if (!turn || !keep) return null;
    const turnRecords = state.records.filter((record) => recordBelongsToTurn(record, turn));
    return {
      checkpointId,
      boundary: { kind: "after", position: turnEndPosition(turn, turnRecords) },
      conversation: { kind: "keep", messageIds: keep },
    };
  }
  const gitKey = gitStepKey(checkpointId);
  if (gitKey) {
    // A shell-only step (row 3408): after everything recorded up to its Git checkpoint.
    const record = state.gitRecords.find((candidate) => candidate.key === gitKey && candidate.git);
    if (!record) return null;
    return {
      checkpointId,
      boundary: { kind: "after", position: { time: record.createdAt, sequence: Number.MAX_SAFE_INTEGER } },
      conversation: { kind: "unavailable", reason: "conversationInsideTurn" },
    };
  }
  if (parsed.kind === "step") {
    const record = state.records.find(
      (candidate) => candidate.kind === "tool" && candidate.id === parsed.checkpointId,
    );
    if (!record) return null;
    return {
      checkpointId,
      boundary: { kind: "after", position: { time: record.time, sequence: record.sequence } },
      conversation: { kind: "unavailable", reason: "conversationInsideTurn" },
    };
  }
  if (parsed.kind === "compaction") {
    const point = findCompactionPoints(state.activeMessages, state.turns).find(
      (candidate) => candidate.boundaryId === parsed.boundaryId,
    );
    if (!point) return null;
    return {
      checkpointId,
      boundary: { kind: "after", position: { time: Number.MAX_SAFE_INTEGER, sequence: Number.MAX_SAFE_INTEGER } },
      conversation: { kind: "keep", messageIds: conversationKeepBeforeCompaction(state.active, point) },
      filesUnavailableReason: "compactionConversationOnly",
    };
  }
  const restore = state.restoreRecords.find((record) => record.restoreId === parsed.restoreId);
  if (!restore) return null;
  return {
    checkpointId,
    boundary: {
      kind: "from",
      position: { time: restore.createdAt, sequence: restore.sequence },
    },
    conversation: redoConversation(state, restore),
    restoreRecord: restore,
  };
}

function redoConversation(
  state: CheckpointTreeState,
  restore: RestoreRecordData,
): ResolvedTarget["conversation"] {
  if (!restore.conversation) {
    return { kind: "unavailable", reason: "conversationNotChangedByRestore" };
  }
  const persisted = new Set(state.persistedMessages.map((message) => String(message.info.id)));
  const keep = restore.conversation.priorActiveMessageIds.filter((id) => persisted.has(id));
  if (keep.length !== restore.conversation.priorActiveMessageIds.length) {
    return { kind: "unavailable", reason: "conversationUnavailable" };
  }
  const keepSet = new Set(keep);
  // A later edit/retry cut (applied RewindTriggered) would cut the same rows again on rebuild.
  for (const event of state.events) {
    if (event.type !== SessionEventType.RewindTriggered) continue;
    if (event.timestamp.getTime() < restore.createdAt) continue;
    let payload;
    try {
      payload = parseRewindTriggeredPayload(event.payload);
    } catch {
      continue;
    }
    const applied =
      (payload.branchGeneration !== undefined && payload.branchCutAfterMessageId !== undefined) ||
      payload.createdMessageId !== undefined;
    if (applied && payload.targetMessageId && keepSet.has(String(payload.targetMessageId))) {
      return { kind: "unavailable", reason: "conversationEditedLater" };
    }
  }
  return { kind: "keep", messageIds: keep };
}

// ── Planning ────────────────────────────────────────────────────────────────

interface PlannedPath {
  path: string;
  target: string | null;
  current: string | null | undefined;
  status: PlannedFileStatus;
  message?: string;
}

interface RestorePlan {
  target: ResolvedTarget;
  paths: PlannedPath[];
  preview: CheckpointRestorePreview;
  keepMessageIds?: string[];
}

async function buildPlan(
  this: AgentRuntimeInternal,
  state: CheckpointTreeState,
  target: ResolvedTarget,
  signal?: AbortSignal,
): Promise<RestorePlan> {
  const undo = recordsAfterBoundary(state.records, target.boundary);
  const targets = planPathTargets(undo);
  const paths: PlannedPath[] = [];
  for (const planned of targets.paths.values()) {
    const current = await readCurrentState.call(this, planned.path, state.traceContext, signal);
    const classified = classifyPlannedPath(planned, current);
    paths.push({
      path: planned.path,
      target: planned.target,
      current: currentContent(current),
      status: classified.status,
      ...(classified.message ? { message: classified.message } : {}),
    });
  }
  for (const unreadable of targets.unreadableRecords) {
    paths.push({
      path: `checkpoint:${unreadable.id}`,
      target: null,
      current: undefined,
      status: "unreadable",
      message: unreadable.message,
    });
  }
  paths.sort((left, right) => left.path.localeCompare(right.path));

  const files: CheckpointRestorePreviewFile[] = paths.map((planned) => {
    const diff =
      planned.status === "unreadable" || planned.status === "unchanged"
        ? { hunks: [], additions: 0, deletions: 0, omitted: false }
        : diffForPreview(planned.path, planned.current ?? null, planned.target);
    return {
      path: planned.path.startsWith("checkpoint:")
        ? planned.path
        : displayPath(this.workspaceRoot, planned.path),
      status: planned.status,
      ...(planned.message ? { message: planned.message } : {}),
      additions: diff.additions,
      deletions: diff.deletions,
      hunks: diff.hunks,
      diffOmitted: diff.omitted,
    };
  });
  const changing = paths.filter((planned) => planned.status !== "unchanged");
  const unreadable = paths.some((planned) => planned.status === "unreadable");
  const filesAvailability: CheckpointModeAvailability = target.filesUnavailableReason
    ? { available: false, reason: target.filesUnavailableReason }
    : unreadable
    ? { available: false, reason: "filesUnreadable" as const }
    : changing.length === 0
      ? { available: false, reason: "filesUnchanged" as const }
      : { available: true };

  let conversation: CheckpointRestorePreview["conversation"] = null;
  let conversationAvailability: CheckpointModeAvailability;
  let keepMessageIds: string[] | undefined;
  if (target.conversation.kind === "keep") {
    const currentIds = state.active.map((message) => message.id);
    const changed = !sameMessageIds(currentIds, target.conversation.messageIds);
    const keepSet = new Set(target.conversation.messageIds);
    const currentSet = new Set(currentIds);
    conversation = {
      changed,
      removedTurnCount: state.active.filter(
        (message) => message.startsTurn && !keepSet.has(message.id),
      ).length,
      restoredTurnCount: redoTurnCount(state, target.conversation.messageIds, currentSet),
    };
    conversationAvailability = changed
      ? { available: true }
      : { available: false, reason: "conversationUnchanged" };
    if (changed) keepMessageIds = target.conversation.messageIds;
  } else {
    conversationAvailability = { available: false, reason: target.conversation.reason };
  }
  const bothAvailability: CheckpointModeAvailability =
    filesAvailability.available && conversationAvailability.available
      ? { available: true }
      : !filesAvailability.available
        ? filesAvailability
        : conversationAvailability;

  const notTracked = [...targets.notTracked.entries()]
    .map(([path, tools]) => ({
      path: displayPath(this.workspaceRoot, path),
      toolNames: [...tools].sort(),
    }))
    .sort((left, right) => left.path.localeCompare(right.path));

  return {
    target,
    paths,
    ...(keepMessageIds ? { keepMessageIds } : {}),
    preview: {
      checkpointId: target.checkpointId,
      modes: {
        both: bothAvailability,
        files: filesAvailability,
        conversation: conversationAvailability,
      },
      conversation,
      files,
      notTracked,
      externalEditCount: paths.filter((planned) => planned.status === "externalEdit").length,
    },
  };
}

function redoTurnCount(
  state: CheckpointTreeState,
  keep: readonly string[],
  currentSet: ReadonlySet<string>,
): number {
  const persistedById = new Map(
    state.persistedMessages.map((message) => [String(message.info.id), message]),
  );
  return keep.filter((id) => {
    if (currentSet.has(id)) return false;
    const message = persistedById.get(id);
    return message ? toConversationRef(message).startsTurn : false;
  }).length;
}

// ── Runtime methods ─────────────────────────────────────────────────────────

export async function listCheckpointTree(
  this: AgentRuntimeInternal,
  options: { abortSignal?: AbortSignal; traceContext?: TraceContext } = {},
): Promise<CheckpointTreeResult> {
  const traceContext = options.traceContext ?? getCurrentTraceContext() ?? this.rootTraceContext;
  const state = await loadState.call(this, traceContext, options.abortSignal);
  const items: CheckpointTreeItem[] = [{ kind: "start", id: "start", depth: 0 }];
  const branchesByTarget = new Map<string, RestoreRecordData[]>();
  for (const restore of [...state.restoreRecords].reverse()) {
    const list = branchesByTarget.get(restore.targetCheckpointId) ?? [];
    list.push(restore);
    branchesByTarget.set(restore.targetCheckpointId, list);
  }
  const placedBranches = new Set<string>();
  const forks = await listForks.call(this);
  const placedForks = new Set<string>();
  const pushBranches = (targetId: string) => {
    for (const restore of branchesByTarget.get(targetId) ?? []) {
      if (placedBranches.has(restore.restoreId)) continue;
      placedBranches.add(restore.restoreId);
      items.push(branchItem(this.workspaceRoot, restore));
      // A redo of this branch is itself a branch: show it right after the branch it re-applied.
      pushBranches(`restore:${restore.restoreId}`);
    }
  };
  pushBranches("start");
  const compactionPoints = findCompactionPoints(state.activeMessages, state.turns);
  const pushCompactions = (turn: (typeof state.turns)[number] | null) => {
    for (const point of compactionPoints) {
      if (point.listedAfterTurn !== turn) continue;
      const id = `compaction:${point.boundaryId}`;
      items.push(compactionItem(point, id));
      pushBranches(id);
    }
  };
  pushCompactions(null);

  state.turns.forEach((turn, index) => {
    const turnRecords = state.records.filter((record) => recordBelongsToTurn(record, turn));
    const turnId = `turn:${turn.userMessageId}`;
    items.push({
      kind: "turn",
      id: turnId,
      depth: 0,
      turnIndex: turn.index,
      preview: turn.preview ?? "",
      createdAt: turn.createdAt,
      files: summarizeFiles(this.workspaceRoot, turnRecords),
      unreadableFileCount: turnRecords.filter((record) => !record.changes).length,
      latest: index === state.turns.length - 1,
      messageIds: [...turn.messageIds],
    });
    turnStepsWithGit(turn, turnRecords, state.gitRecords).forEach((entry, stepIndex) => {
      if (entry.kind === "git") {
        // A batch that changed files only through shell commands (row 3408).
        const stepId = `step:git:${entry.record.key}`;
        items.push({
          kind: "step", id: stepId, depth: 1, turnIndex: turn.index, stepIndex: stepIndex + 1,
          createdAt: entry.record.createdAt, toolNames: [], files: [], unreadableFileCount: 0,
          messageIds: entry.record.toolMessageId ? [entry.record.toolMessageId] : [],
        });
        pushBranches(stepId);
        return;
      }
      const step = entry.records;
      const last = step.at(-1)!;
      const stepId = `step:${last.id}`;
      items.push({
        kind: "step",
        id: stepId,
        depth: 1,
        turnIndex: turn.index,
        stepIndex: stepIndex + 1,
        createdAt: last.time,
        toolNames: [...new Set(step.map((record) => record.toolName))].sort(),
        files: summarizeFiles(this.workspaceRoot, step),
        unreadableFileCount: step.filter((record) => !record.changes).length,
        messageIds: [...new Set(step.flatMap((record) => (record.toolMessageId ? [record.toolMessageId] : [])))],
      });
      pushBranches(stepId);
    });
    pushBranches(turnId);
    pushCompactions(turn);
    const nextTurnAt = state.turns[index + 1]?.createdAt ?? Number.POSITIVE_INFINITY;
    for (const fork of forks) {
      if (placedForks.has(fork.sessionId)) continue;
      if (fork.createdAt >= turn.createdAt && fork.createdAt < nextTurnAt) {
        placedForks.add(fork.sessionId);
        items.push(fork);
      }
    }
  });
  for (const restore of [...state.restoreRecords].reverse()) {
    if (!placedBranches.has(restore.restoreId)) {
      items.push(branchItem(this.workspaceRoot, restore));
    }
  }
  for (const fork of forks) {
    if (!placedForks.has(fork.sessionId)) items.push(fork);
  }
  const forkedFrom = await readForkedFrom.call(this);
  return {
    items,
    ...(forkedFrom ? { forkedFrom } : {}),
    running: Boolean(this.activeTurn),
    // This runtime implements checkpoint restore, so Edit from here may rewind the conversation.
    canRewindConversation: true,
  };
}

function compactionItem(point: CompactionPoint, id: string): CheckpointTreeItem {
  return {
    kind: "compaction",
    id,
    depth: 1,
    createdAt: point.createdAt,
    automatic: point.trigger !== "manual",
    ...(point.tokensBefore !== undefined ? { tokensBefore: point.tokensBefore } : {}),
    ...(point.tokensAfter !== undefined ? { tokensAfter: point.tokensAfter } : {}),
    ...(point.targetTurn ? { restoresToTurnIndex: point.targetTurn.index } : {}),
  };
}

function branchItem(workspaceRoot: string, restore: RestoreRecordData): CheckpointTreeItem {
  return {
    kind: "branch",
    id: `restore:${restore.restoreId}`,
    depth: 1,
    restoredAt: restore.createdAt,
    targetId: restore.targetCheckpointId,
    mode: restore.mode,
    undoneTurns: restore.undoneTurns,
    files: restore.paths.map((path) => ({ path: displayPath(workspaceRoot, path) })),
    conversationChanged: Boolean(restore.conversation),
    ...(restore.targetCheckpointId.startsWith("restore:")
      ? { redoOf: restore.targetCheckpointId }
      : {}),
  };
}

function summarizeFiles(
  workspaceRoot: string,
  records: readonly FileHistoryRecord[],
): CheckpointTreeFile[] {
  const byPath = new Map<string, { additions: number; deletions: number }>();
  for (const record of records) {
    for (const change of record.changes ?? []) {
      const counts = byPath.get(change.path) ?? { additions: 0, deletions: 0 };
      if (change.after !== undefined) {
        const diff = diffForPreview(change.path, change.before, change.after);
        counts.additions += diff.additions;
        counts.deletions += diff.deletions;
      }
      byPath.set(change.path, counts);
    }
  }
  return [...byPath.entries()]
    .map(([path, counts]) => ({ path: displayPath(workspaceRoot, path), ...counts }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

async function listForks(
  this: AgentRuntimeInternal,
): Promise<Array<Extract<CheckpointTreeItem, { kind: "fork" }>>> {
  if (!this.sessionStore) return [];
  const session = await this.sessionStore.getSession(this.sessionId);
  if (!session) return [];
  const sessions = await this.sessionStore.listSessions({
    workspaceID: (session.workspaceID ?? null) as WorkspaceId | null,
    taskTypes: ["fork"],
  });
  return sessions
    .filter((candidate) => candidate.parentID === this.sessionId)
    .sort((left, right) => left.time.created - right.time.created)
    .map((candidate) => ({
      kind: "fork" as const,
      id: `fork:${String(candidate.id)}`,
      depth: 1 as const,
      sessionId: String(candidate.id),
      title: candidate.title,
      createdAt: candidate.time.created,
    }));
}

async function readForkedFrom(
  this: AgentRuntimeInternal,
): Promise<{ sessionId: string; title: string } | undefined> {
  if (!this.sessionStore) return undefined;
  const session = await this.sessionStore.getSession(this.sessionId);
  if (!session?.parentID || session.taskType !== "fork") return undefined;
  const parent = await this.sessionStore.getSession(session.parentID as SessionId);
  return parent ? { sessionId: String(parent.id), title: parent.title } : undefined;
}

export async function previewCheckpointRestore(
  this: AgentRuntimeInternal,
  options: { checkpointId: string; abortSignal?: AbortSignal; traceContext?: TraceContext },
): Promise<CheckpointRestorePreview | null> {
  const traceContext = options.traceContext ?? getCurrentTraceContext() ?? this.rootTraceContext;
  const state = await loadState.call(this, traceContext, options.abortSignal);
  const target = resolveTarget(state, options.checkpointId);
  if (!target) return null;
  return (await buildPlan.call(this, state, target, options.abortSignal)).preview;
}

/** Row 3408: the content of every agent-tracked path at a checkpoint (specs/trajectory-time-travel-row3408.md). */
export async function readCheckpointFileState(
  this: AgentRuntimeInternal,
  options: { checkpointId: string; abortSignal?: AbortSignal; traceContext?: TraceContext },
): Promise<CheckpointFileStateResult | null> {
  const traceContext = options.traceContext ?? getCurrentTraceContext() ?? this.rootTraceContext;
  const state = await loadState.call(this, traceContext, options.abortSignal);
  const target = resolveTarget(state, options.checkpointId);
  if (!target || target.filesUnavailableReason) return null;
  const plan = fileStateAtBoundary(state.records, target.boundary, CHECKPOINT_FILE_STATE_MAX_BYTES);
  const base = {
    checkpointId: target.checkpointId,
    files: plan.files.map((entry) => ({ ...entry, path: displayPath(this.workspaceRoot, entry.path) })),
    notTracked: plan.notTracked.map((entry) => ({ ...entry, path: displayPath(this.workspaceRoot, entry.path) })),
    unreadable: plan.unreadable,
  };
  // Git step checkpoints (row 3408): shell changes and later commits at this point, when recorded.
  return withGitFileState({
    port: this.turnWorktreeTreePort,
    checkpointId: target.checkpointId,
    turns: state.turns,
    records: state.records,
    gitRecords: state.gitRecords,
    maxBytes: CHECKPOINT_FILE_STATE_MAX_BYTES,
  }, base);
}

export async function applyCheckpointRestore(
  this: AgentRuntimeInternal,
  options: {
    checkpointId: string;
    mode: CheckpointRestoreMode;
    externalEdits?: CheckpointExternalEditChoice;
    abortSignal?: AbortSignal;
    traceContext?: TraceContext;
  },
): Promise<CheckpointRestoreApplyResult> {
  await settleTurnBriefs(this);
  const traceContext = options.traceContext ?? getCurrentTraceContext() ?? this.rootTraceContext;
  if (this.activeTurn) {
    return { applied: false, reason: "running", response: "Stop the task before restoring." };
  }
  const state = await loadState.call(this, traceContext, options.abortSignal);
  const target = resolveTarget(state, options.checkpointId);
  if (!target) {
    return {
      applied: false,
      reason: "checkpointNotFound",
      response: "This checkpoint is no longer available.",
    };
  }
  const plan = await buildPlan.call(this, state, target, options.abortSignal);
  const availability = plan.preview.modes[options.mode];
  if (!availability.available) {
    return {
      applied: false,
      reason: availability.reason === "filesUnreadable" ? "unreadableFiles" : "modeUnavailable",
      preview: plan.preview,
      response: "This restore mode is not available for this checkpoint.",
    };
  }
  const includeFiles = options.mode !== "conversation";
  const includeConversation = options.mode !== "files";
  if (includeFiles && plan.preview.externalEditCount > 0 && !options.externalEdits) {
    return {
      applied: false,
      reason: "externalEdits",
      preview: plan.preview,
      response: "Some files were changed outside the agent. Choose whether to keep or overwrite them.",
    };
  }

  const writes = includeFiles
    ? plan.paths.filter((planned) => shouldWritePath(planned.status, options.externalEdits))
    : [];
  const restoreId = `restore_${crypto.randomUUID()}`;
  const snapshotRef =
    writes.length > 0
      ? await writeRestoreSnapshot.call(this, restoreId, writes, traceContext, options.abortSignal)
      : undefined;

  const journal: Array<{ path: string; content: string | null }> = [];
  const priorActiveMessageIds = state.active.map((message) => message.id);
  let conversationChanged = false;
  let restoreRecordCommitted = false;
  const scope = includeConversation && plan.keepMessageIds
    ? (includeFiles ? RewindScope.Both : RewindScope.Conversation) : RewindScope.Workspace;
  const event = this.createEvent(SessionEventType.RewindTriggered, {
    rewindId: restoreId, scope, strategy: RewindStrategy.ActiveChain,
    targetCheckpointId: options.checkpointId,
    ...(snapshotRef ? {restoredSnapshotRef: snapshotRef} : {}), reason: "checkpoint_restore",
  }, traceContext);
  const record: RestoreRecordData = {
    version: 1, restoreId, createdAt: event.timestamp.getTime(), sequence: event.sequenceNumber,
    targetCheckpointId: options.checkpointId, mode: options.mode,
    ...(snapshotRef ? {snapshotRef} : {}), paths: writes.map(planned => planned.path),
    ...(includeConversation && plan.keepMessageIds ? {conversation: {
      priorActiveMessageIds, activeMessageIds: plan.keepMessageIds,
    }} : {}), undoneTurns: undoneTurnsFor(state, target),
  };
  const writeFiles = async () => {
    for (const planned of writes) {
      await writeTarget.call(this, planned.path, planned.target, traceContext, options.abortSignal);
      journal.push({path: planned.path, content: planned.current ?? null});
    }
  };
  try {
    if (includeConversation && plan.keepMessageIds) {
      await commitConversationBranch.call(this, {
        keep: plan.keepMessageIds, state, traceContext, record,
        targetScratchpad: target.restoreRecord?.conversation?.scratchpad?.prior,
        isRedo: target.restoreRecord !== undefined,
        beforeCommit: writeFiles, onCommitted: atomic => { conversationChanged = true; restoreRecordCommitted = atomic; },
      });
    } else await writeFiles();
  } catch (error) {
    if (conversationChanged) {
      return {applied: true, restoreId, conversationChanged: true, writtenFileCount: writes.length,
        preview: plan.preview, response: `Restore committed, but its conversation projection could not be refreshed: ${error instanceof Error ? error.message : String(error)}.`};
    }
    await compensate.call(this, journal, traceContext);
    this.logger?.warn("Checkpoint restore failed; written files were put back", {
      ...traceContextToLogContext(traceContext), errorMessage: error instanceof Error ? error.message : String(error),
      event: "checkpoint.restore.failed", module: "core.runtime", restoreId, status: "failed",
    });
    return {applied: false, reason: "writeFailed", preview: plan.preview,
      response: `Restore failed: ${error instanceof Error ? error.message : String(error)}. Files that were already written were put back.`};
  }
  try {
    // Conversation records already committed with the branch; no second persistence window.
    if (!restoreRecordCommitted) await saveRestoreRecord.call(this, record);
    await this.appendEvent(event, traceContext);
  } catch (error) {
    if (conversationChanged) return {applied: true, restoreId, conversationChanged: true, writtenFileCount: writes.length,
      preview: plan.preview, response: `Restore committed, but its notification could not be saved: ${error instanceof Error ? error.message : String(error)}.`};
    throw error;
  }

  if (writes.length > 0) {
    // The model's context may still describe the undone edits; tell it which files changed.
    this.messageHistory?.addAttachment(
      "rewind_notice",
      `The user restored workspace files to an earlier checkpoint. Changed files: ${writes
        .map((planned) => displayPath(this.workspaceRoot, planned.path))
        .join(", ")}. Read a file again before editing it.`,
    );
  }

  this.logger?.info("Checkpoint restore applied", {
    ...traceContextToLogContext(traceContext),
    conversationChanged,
    event: "checkpoint.restore.completed",
    fileCount: writes.length,
    mode: options.mode,
    module: "core.runtime",
    restoreId,
    status: "completed",
  });

  const fileText = `${writes.length} file${writes.length === 1 ? "" : "s"}`;
  return {
    applied: true,
    restoreId,
    conversationChanged,
    writtenFileCount: writes.length,
    preview: plan.preview,
    response: !conversationChanged
      ? `Restored ${fileText}.`
      : writes.length > 0
        ? `Restored the conversation and ${fileText}.`
        : "Restored the conversation.",
  };
}

function undoneTurnsFor(
  state: CheckpointTreeState,
  target: ResolvedTarget,
): Array<{ turnIndex: number; preview: string }> {
  const parsed = parseCheckpointTreeId(target.checkpointId);
  // A redo undoes no turn of its own: it returns to the state before an earlier restore.
  if (!parsed || parsed.kind === "restore") return [];
  let fromIndex = 0;
  if (parsed.kind === "turn") {
    fromIndex = state.turns.findIndex((turn) => turn.userMessageId === parsed.userMessageId) + 1;
  } else if (parsed.kind === "step") {
    const turn = state.turns.find((candidate) =>
      state.records.some(
        (record) => record.id === parsed.checkpointId && recordBelongsToTurn(record, candidate),
      ),
    );
    fromIndex = turn ? turn.index - 1 : state.turns.length;
  }
  return state.turns
    .slice(Math.max(0, fromIndex))
    .map((turn) => ({ turnIndex: turn.index, preview: turn.preview ?? "" }));
}

async function writeRestoreSnapshot(
  this: AgentRuntimeInternal,
  restoreId: string,
  writes: readonly PlannedPath[],
  traceContext: TraceContext,
  signal?: AbortSignal,
): Promise<string> {
  if (!this.artifactStore) throw new Error("Checkpoint storage is not available.");
  const content = JSON.stringify({
    version: 1,
    kind: RESTORE_SNAPSHOT_KIND,
    restoreId,
    files: writes.map((planned) => ({
      path: planned.path,
      before: planned.current ?? null,
      after: planned.target,
    })),
  });
  const artifact = await this.artifactStore.writeToolResultArtifact(
    {
      sessionId: this.sessionId,
      toolCallId: restoreId,
      toolName: RESTORE_TOOL_NAME,
      content,
      contentType: RESTORE_SNAPSHOT_CONTENT_TYPE,
      retention: "session",
      trace: traceContext,
    },
    { signal },
  );
  return artifact.uri;
}

async function writeTarget(
  this: AgentRuntimeInternal,
  path: string,
  content: string | null,
  traceContext: TraceContext,
  signal?: AbortSignal,
): Promise<void> {
  if (!this.fileSystemPort) throw new Error("File access is not available.");
  if (content === null) {
    await this.fileSystemPort.removeFile({ path, missingOk: true, trace: traceContext }, { signal });
    return;
  }
  await this.fileSystemPort.writeTextFile(
    { path, content, createParents: true, atomic: true, trace: traceContext },
    { signal },
  );
}

async function compensate(
  this: AgentRuntimeInternal,
  journal: ReadonlyArray<{ path: string; content: string | null }>,
  traceContext: TraceContext,
): Promise<void> {
  const failures: unknown[] = [];
  for (const entry of [...journal].reverse()) {
    try {
      await writeTarget.call(this, entry.path, entry.content, traceContext);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "Checkpoint restore failed and some files could not be put back");
  }
}

async function commitConversationBranch(
  this: AgentRuntimeInternal,
  options: { keep: string[]; state: CheckpointTreeState; traceContext: TraceContext;
    record: RestoreRecordData; targetScratchpad?: PipelineScratchpadCheckpoint; isRedo: boolean;
    beforeCommit: () => Promise<void>; onCommitted: (atomic: boolean) => void },
): Promise<void> {
  if (!this.sessionStore) throw new Error("Conversation storage is not available.");
  const persistedMessages = await this.sessionStore.messages({ sessionID: this.sessionId });
  const lastPersisted = persistedMessages.at(-1);
  if (!lastPersisted) throw new Error("The conversation has no messages.");
  const keepSet = new Set(options.keep);
  const removed = options.state.activeMessages.filter(
    (message) => !keepSet.has(String(message.info.id)),
  );
  await checkpointConversationEffects.cancelRemovedBranchBackgroundTasks.call(this, {
    removedTurnIds: removed.flatMap((message) =>
      message.info.anchor?.turnId ? [String(message.info.anchor.turnId)] : [],
    ),
    traceContext: options.traceContext,
  });
  const session = await this.sessionStore.getSession(this.sessionId);
  const branchCutAfterMessageId = lastPersisted.info.id as MessageId;
  const branchGeneration = (session?.revert?.branchGeneration ?? 0) + 1;
  const keptMessageIds = options.keep as MessageId[];
  const targetMessageId = (removed[0]?.info.id ?? branchCutAfterMessageId) as MessageId;
  const kept = new Set(options.keep);
  const targetScratchpad = options.isRedo ? options.targetScratchpad
    : scratchpadBoundaryForMessages(this, options.state.activeMessages.filter(message => kept.has(String(message.info.id))));
  // A legacy redo with scratchpad history is refused by the exact-boundary resolver.
  await commitScratchpadConversationTransition(this, {
    messages: options.state.persistedMessages, target: targetScratchpad, expectedRevert: options.state.expectedRevert,
    expectedRestoreEntries: options.state.expectedRestoreEntries,
    revert: {keptMessageIDs: keptMessageIds, branchCutAfterMessageID: branchCutAfterMessageId,
      branchGeneration, messageID: keptMessageIds.at(-1) ?? targetMessageId,
      kind: "conversation_rewind", scope: RewindScope.Conversation, targetMessageID: targetMessageId},
    beforeCommit: options.beforeCommit, onCommitted: options.onCommitted,
    redoEntry: references => {
      if (references) options.record.conversation!.scratchpad = references;
      return {id: `checkpoint-restore:${options.record.restoreId}`, sessionID: this.sessionId,
        type: SESSION_ENTRY_CHECKPOINT_RESTORE, touchSession: false,
        time: {created: options.record.createdAt, updated: options.record.createdAt}, data: options.record} satisfies SessionEntryInfo;
    },
  });
  await checkpointConversationEffects.rebuildConversationDerivedState.call(this, {
    branchCutAfterMessageId,
    keptMessageIds,
    persistedMessages,
    targetMessageId,
    traceContext: options.traceContext,
  });
}
