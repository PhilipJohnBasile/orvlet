// Files and command output of interrupted turns (specs/interrupted-turns.md, "Working-tree
// snapshots and Restore files" and "Command output of unknown-outcome calls").
//
// Event order (in the agent that owns the session):
//   TurnStarted          → capture snapshot (next to the first model request) → session entry
//   ToolCallStarted      → a capture still running is marked late
//   detection            → snapshot of the files now → diff → interruption.files; Bash output tails
//   restoreInterruptedFiles → snapshot (undo point) → restore → entry.restoredAt/undoCommit → publish

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  SessionEventType,
  type MessageWithParts,
  type SessionEvent,
  type SessionId,
  type SessionStorePort,
} from "@orvlet/contracts";
import { redactSecretText } from "@orvlet/shared";
import type { TurnInterruptionSnapshotState } from "@orvlet/shared/orvlet-protocol-v4";
import { findUnfinishedBackgroundCommands, lastTurnAnchorMessageId } from "../orvlet-protocol-v4/turn-interruption.js";
import type { OrvletProtocolAgentServerContext, OrvletProtocolSessionRecord } from "./server-types.js";
import { resolveInterruptedTerminalReceipt } from "./interrupted-terminal-receipt.js";
import {
  WorkspaceRestoreRefusedError,
  captureWorkspaceSnapshot,
  diffWorkspaceSnapshots,
  readUncapturedPaths,
  applyWorkspaceRestore,
  pinWorkspaceSnapshot,
  planWorkspaceRestore,
  pruneWorkspaceSnapshotRefs,
  unpinWorkspaceSnapshots,
} from "./workspace-snapshot.js";

export const SESSION_ENTRY_WORKSPACE_SNAPSHOT = "runtime/workspace_snapshot";
const MAX_LISTED_PATHS = 50;
const OUTPUT_TAIL_LINES = 20;
const OUTPUT_TAIL_CHARS = 4000;
const OUTPUT_TAIL_READ_BYTES = 64 * 1024;
const ANCHOR_WAIT_MS = 3_000;
/** Local command turns change no files: no snapshot. */
const LOCAL_COMMAND_PATTERN = /^\/(cd|pwd|reload|compact|rewind|fork)(\s|$)/u;

export interface WorkspaceSnapshotEntryData {
  anchorMessageId: string;
  commit: string;
  /** The project folder (the only part of the repository snapshotted and restored). */
  folder: string;
  /** The Git work tree's top folder and the project folder relative to it. */
  root: string;
  scope: string;
  takenAt: number;
  late: boolean;
  skippedFiles: string[];
  restoredAt?: number;
  undoCommit?: string;
}

function parseEntry(data: unknown): WorkspaceSnapshotEntryData | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const record = data as Record<string, unknown>;
  const text = (key: string) => (typeof record[key] === "string" && record[key] ? (record[key] as string) : undefined);
  const anchorMessageId = text("anchorMessageId");
  const commit = text("commit");
  const root = text("root");
  const folder = text("folder");
  const scope = typeof record.scope === "string" ? record.scope : undefined;
  // Entries without a folder scope (an earlier format) are never used for a restore.
  if (!anchorMessageId || !commit || !/^[0-9a-f]{7,64}$/u.test(commit) || !root || !folder || scope === undefined) {
    return undefined;
  }
  const undoCommit = text("undoCommit");
  return {
    anchorMessageId,
    commit,
    folder,
    root,
    scope,
    takenAt: typeof record.takenAt === "number" ? record.takenAt : 0,
    late: record.late === true,
    skippedFiles: Array.isArray(record.skippedFiles) ? record.skippedFiles.filter((path) => typeof path === "string") : [],
    ...(typeof record.restoredAt === "number" ? { restoredAt: record.restoredAt } : {}),
    ...(undoCommit && /^[0-9a-f]{7,64}$/u.test(undoCommit) ? { undoCommit } : {}),
  };
}

export async function readWorkspaceSnapshotEntry(
  store: Pick<SessionStorePort, "sessionEntries"> | undefined,
  sessionId: string,
): Promise<WorkspaceSnapshotEntryData | undefined> {
  if (!store?.sessionEntries) return undefined;
  const entries = await store.sessionEntries({ sessionID: sessionId as SessionId, type: SESSION_ENTRY_WORKSPACE_SNAPSHOT });
  return entries.map((entry) => parseEntry(entry.data)).find((entry) => entry !== undefined);
}

async function saveWorkspaceSnapshotEntry(
  store: Pick<SessionStorePort, "saveSessionEntry"> | undefined,
  sessionId: string,
  data: WorkspaceSnapshotEntryData,
): Promise<void> {
  if (!store?.saveSessionEntry) return;
  const now = Date.now();
  await store.saveSessionEntry({
    // One entry per session: the latest turn's snapshot replaces the previous one.
    id: `${sessionId}:workspace_snapshot`,
    sessionID: sessionId as SessionId,
    type: SESSION_ENTRY_WORKSPACE_SNAPSHOT,
    touchSession: false,
    time: { created: now, updated: now },
    data,
  });
}

// ── Refs that keep snapshots alive ──

const refSegment = (sessionId: string) => sessionId.replace(/[^a-zA-Z0-9._-]/gu, "_");
export const turnStartRef = (sessionId: string) => `refs/orvlet/snapshots/${refSegment(sessionId)}/turn-start`;
export const undoRef = (sessionId: string) => `refs/orvlet/snapshots/${refSegment(sessionId)}/undo`;

/**
 * Drops the session's snapshot refs (after a turn completed, or after Resume or Discard). The
 * commits then follow Git's normal garbage collection.
 */
export async function releaseWorkspaceSnapshot(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
): Promise<void> {
  try {
    const entry = await readWorkspaceSnapshotEntry(context.deps.sessionStore, sessionId);
    if (!entry) return;
    await unpinWorkspaceSnapshots(entry.root, [turnStartRef(sessionId), undoRef(sessionId)]);
  } catch (error) {
    context.logger?.warn("Snapshot refs could not be removed", {
      event: "turn_interruption.snapshot_release_failed",
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// ── Snapshot at turn start ──────────────────────────────────────────────────────────────────

interface PendingCapture {
  toolStarted: boolean;
  completed: boolean;
}

const pendingByContext = new WeakMap<OrvletProtocolAgentServerContext, Map<string, PendingCapture>>();

function pendingOf(context: OrvletProtocolAgentServerContext): Map<string, PendingCapture> {
  let pending = pendingByContext.get(context);
  if (!pending) {
    pending = new Map();
    pendingByContext.set(context, pending);
  }
  return pending;
}

async function anchorAfter(
  store: Pick<SessionStorePort, "messages">,
  sessionId: string,
  startedAt: number,
): Promise<string | undefined> {
  const deadline = Date.now() + ANCHOR_WAIT_MS;
  for (;;) {
    const messages: MessageWithParts[] = await store.messages({ sessionID: sessionId as SessionId });
    const anchor = lastTurnAnchorMessageId(messages);
    const anchorMessage = anchor ? messages.find((message) => String(message.info.id) === anchor) : undefined;
    const created = (anchorMessage?.info.time as { created?: number } | undefined)?.created ?? 0;
    // The turn's own starting message, not the previous turn's.
    if (anchor && created >= startedAt - 5_000) return anchor;
    if (Date.now() > deadline) return undefined;
    await new Promise((done) => setTimeout(done, 100));
  }
}

async function captureAtTurnStart(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  startedAt: number,
): Promise<void> {
  const sessionId = record.app.sessionId;
  const store = context.deps.sessionStore;
  const pending = pendingOf(context);
  if (!store || pending.has(sessionId)) return;
  const state: PendingCapture = { toolStarted: false, completed: false };
  pending.set(sessionId, state);
  try {
    const snapshot = await captureWorkspaceSnapshot(record.workspace.workspacePath, "Orvlet snapshot at turn start");
    if (!snapshot) return;
    const late = state.toolStarted;
    const anchorMessageId = await anchorAfter(store, sessionId, startedAt);
    if (!anchorMessageId) return;
    // A turn that already completed cannot be interrupted: nothing to keep.
    if (state.completed) return;
    const previous = await readWorkspaceSnapshotEntry(store, sessionId).catch(() => undefined);
    // The previous turn's refs go, also when the project now lives in another repository.
    if (previous) {
      await unpinWorkspaceSnapshots(previous.root, [turnStartRef(sessionId), undoRef(sessionId)]).catch(() => undefined);
    }
    // Snapshots nobody resumed, discarded or replaced (for example of deleted tasks) expire.
    await pruneWorkspaceSnapshotRefs(snapshot.root).catch(() => undefined);
    await pinWorkspaceSnapshot(snapshot.root, turnStartRef(sessionId), snapshot.commit);
    await saveWorkspaceSnapshotEntry(store, sessionId, {
      anchorMessageId,
      commit: snapshot.commit,
      folder: record.workspace.workspacePath,
      root: snapshot.root,
      scope: snapshot.scope,
      takenAt: Date.now(),
      late,
      // Credential-looking files are left out too (workspace-snapshot-credentials.ts).
      skippedFiles: [...snapshot.skippedCredentialFiles, ...snapshot.skippedFiles].slice(0, MAX_LISTED_PATHS),
    });
  } catch (error) {
    context.logger?.warn("The working-tree snapshot of a turn failed", {
      event: "turn_interruption.snapshot_failed",
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    pending.delete(sessionId);
  }
}

/** Called for every runtime event of a session. */
export function observeWorkspaceSnapshotEvent(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  event: SessionEvent,
): void {
  if (record.temporary) return;
  if (event.type === SessionEventType.ToolCallStarted) {
    const pending = pendingByContext.get(context)?.get(record.app.sessionId);
    if (pending) pending.toolStarted = true;
    return;
  }
  if (event.type === SessionEventType.TurnComplete) {
    // Only a turn that finished normally releases its snapshot; a stopped or failed one may be
    // shown as Interrupted (sleep, lost connection) and keeps it until Resume or Discard.
    if ((event.payload as { resultType?: unknown }).resultType !== "success") return;
    const pending = pendingByContext.get(context)?.get(record.app.sessionId);
    if (pending) pending.completed = true;
    void releaseWorkspaceSnapshot(context, record.app.sessionId);
    return;
  }
  if (event.type !== SessionEventType.TurnStarted) return;
  const input = (event.payload as { input?: unknown }).input;
  if (typeof input === "string" && LOCAL_COMMAND_PATTERN.test(input.trim())) return;
  void captureAtTurnStart(context, record, event.timestamp.getTime());
}

// ── Detection ───────────────────────────────────────────────────────────────────────────────

function outputRootDir(env: NodeJS.ProcessEnv): string {
  const storage = env.ORVLET_STORAGE_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".orvlet");
  return join(storage, "cli", "exec");
}

const sanitize = (value: string) => value.replace(/[^a-zA-Z0-9._-]/gu, "_");

/** The last lines of a Bash call's output file, when it exists. */
export async function readCommandOutputTail(
  sessionId: string,
  toolCallId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const path = join(outputRootDir(env), sanitize(sessionId), `${sanitize(toolCallId)}-stdout.log`);
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size === 0) return undefined;
    const buffer = await readFile(path);
    const text = buffer.subarray(Math.max(0, buffer.length - OUTPUT_TAIL_READ_BYTES)).toString("utf8");
    // Secrets a command printed never reach the banner (the shared secret redaction).
    const tail = redactSecretText(text.replace(/\s+$/u, "").split("\n").slice(-OUTPUT_TAIL_LINES).join("\n"));
    return tail.length > OUTPUT_TAIL_CHARS ? tail.slice(-OUTPUT_TAIL_CHARS) : tail || undefined;
  } catch {
    return undefined;
  }
}

/** Background task status by tool call id from the live agent of this session, if it has one. */
async function liveBackgroundCommandStates(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
): Promise<Map<string, string>> {
  const runtime = context.sessions.get(sessionId)?.app.runtime;
  const states = new Map<string, string>();
  if (!runtime) return states;
  const projection = await runtime.getProjection().catch(() => null);
  for (const task of projection?.backgroundTasks ?? []) {
    if (task.toolCallId) states.set(String(task.toolCallId), String(task.status));
  }
  return states;
}

/** Adds output tails and the files changed since the turn started to a detected interruption. */
export async function describeInterruptedTurnFiles(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  interruption: TurnInterruptionSnapshotState,
  messages?: readonly MessageWithParts[],
): Promise<TurnInterruptionSnapshotState> {
  const env = context.deps.env ?? process.env;
  const unknownToolCalls = await Promise.all(
    interruption.unknownToolCalls.map(async (call) => {
      if (call.toolName !== "Bash") return call;
      const outputTail = await readCommandOutputTail(sessionId, call.toolCallId, env);
      return outputTail ? { ...call, outputTail } : call;
    }),
  );
  // Background commands the interrupted turn started and that did not report a result. The agent
  // running this session knows their real state: a finished one is left out, a running one is
  // "running". Without it (the agent that started them has ended) the state is "unknown".
  const stored =
    messages ?? (await context.deps.sessionStore?.messages({ sessionID: sessionId as SessionId }).catch(() => [])) ?? [];
  const live = await liveBackgroundCommandStates(context, sessionId);
  type BackgroundCommand = { toolCallId: string; title?: string; state: "running" | "unknown" };
  const candidates = findUnfinishedBackgroundCommands(stored, interruption.anchorMessageId).flatMap(
    (call): BackgroundCommand[] => {
      const status = live.get(call.toolCallId);
      // "lost": the agent no longer tracks it, so its outcome is as unknown as an untracked one.
      if (status === undefined || status === "lost") return [{ ...call, state: "unknown" }];
      return status === "running" ? [{ ...call, state: "running" }] : [];
    },
  );
  const backgroundCommands = await Promise.all(
    candidates.map(async (call) => {
      const outputTail = await readCommandOutputTail(sessionId, call.toolCallId, env);
      return outputTail ? { ...call, outputTail } : call;
    }),
  );
  // The window's integrated terminals of this project, once per anchor from the owning Host.
  const terminals = await resolveInterruptedTerminalReceipt(context, sessionId, interruption.anchorMessageId);
  const described: TurnInterruptionSnapshotState = {
    ...interruption,
    unknownToolCalls,
    ...(backgroundCommands.length > 0 ? { backgroundCommands } : {}),
    ...(terminals ? { terminals } : {}),
  };
  try {
    const entry = await readWorkspaceSnapshotEntry(context.deps.sessionStore, sessionId);
    if (!entry || entry.anchorMessageId !== interruption.anchorMessageId) return described;
    const now = await captureWorkspaceSnapshot(entry.folder, "Orvlet snapshot of an interrupted turn");
    if (!now || now.root !== entry.root || now.scope !== entry.scope) return described;
    const changes = await diffWorkspaceSnapshots(entry.root, entry.commit, now.commit, entry.scope);
    if (changes.length === 0 && entry.restoredAt === undefined) return described;
    return {
      ...described,
      files: {
        takenAt: entry.takenAt,
        late: entry.late,
        changedCount: changes.length,
        changedPaths: changes.slice(0, MAX_LISTED_PATHS).map((change) => change.path),
        ...(entry.restoredAt !== undefined ? { restoredAt: entry.restoredAt } : {}),
      },
    };
  } catch (error) {
    context.logger?.warn("The files of an interrupted turn could not be compared", {
      event: "turn_interruption.files_failed",
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return described;
  }
}

// ── Restore ─────────────────────────────────────────────────────────────────────────────────

export class InterruptedFilesRestoreError extends Error {}

/** Restores the files of an interrupted turn to its start, or undoes that restore. */
export async function restoreInterruptedTurnFiles(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  anchorMessageId: string,
  target: "turnStart" | "undo",
): Promise<{ changedCount: number }> {
  const store = context.deps.sessionStore;
  const entry = await readWorkspaceSnapshotEntry(store, sessionId);
  if (!entry || entry.anchorMessageId !== anchorMessageId) {
    throw new InterruptedFilesRestoreError("This turn has no snapshot of its files.");
  }
  const commit = target === "turnStart" ? entry.commit : entry.undoCommit;
  if (!commit) throw new InterruptedFilesRestoreError("There is no restore to undo.");
  if (!store?.saveSessionEntry) throw new InterruptedFilesRestoreError("The session store cannot record an undo point.");
  try {
    // Plan first: the undo point is captured and every path checked; nothing is written yet.
    const plan = await planWorkspaceRestore(entry.folder, commit, { root: entry.root, scope: entry.scope });
    if (target === "turnStart") {
      // The undo point is pinned and recorded before any file is written, so Undo stays available
      // even when writing stops halfway (or the process is killed). A failure here writes nothing.
      // An undo point that already exists (an earlier Restore that did not finish) is kept: it holds
      // the files as the crash left them, which a second Restore must not replace.
      if (!entry.undoCommit) {
        await pinWorkspaceSnapshot(entry.root, undoRef(sessionId), plan.undo.commit);
        await saveWorkspaceSnapshotEntry(store, sessionId, { ...entry, restoredAt: Date.now(), undoCommit: plan.undo.commit });
      } else if (entry.restoredAt === undefined) {
        await saveWorkspaceSnapshotEntry(store, sessionId, { ...entry, restoredAt: Date.now() });
      }
      await applyWorkspaceRestore(plan);
    } else {
      // Undo puts back only what Restore replaced. A path that is now in neither its turn-start
      // state nor its undo-point state was changed by someone after (or during) the restore: Undo
      // would overwrite that change, so it is refused. Paths still in either state are fine, which
      // also covers a restore that stopped halfway.
      const leftOut = (await readUncapturedPaths(entry.root, entry.commit)) ?? [];
      const fold = (path: string) => path.normalize("NFC").toLowerCase();
      const isLeftOut = (path: string) =>
        leftOut.some((entryPath) =>
          entryPath.endsWith("/") ? fold(path).startsWith(fold(entryPath)) : fold(path) === fold(entryPath),
        );
      const fromTurnStart = new Set(
        (await diffWorkspaceSnapshots(entry.root, entry.commit, plan.undo.commit, entry.scope))
          .filter((change) => !(change.status === "added" && isLeftOut(change.path)))
          .map((change) => change.path),
      );
      const conflicts = plan.changes.map((change) => change.path).filter((path) => fromTurnStart.has(path));
      if (conflicts.length > 0) {
        throw new InterruptedFilesRestoreError(
          `Undo was not done: ${conflicts.length} file(s) changed since the restore (${conflicts
            .slice(0, 5)
            .join(", ")}${conflicts.length > 5 ? ", …" : ""}). Undo would overwrite them.`,
        );
      }
      // Undo keeps its record until the files are back, so a failed Undo can be tried again.
      await applyWorkspaceRestore(plan);
      const { restoredAt: _restoredAt, undoCommit: _undoCommit, ...rest } = entry;
      await saveWorkspaceSnapshotEntry(store, sessionId, rest);
      // The files are back; a ref that cannot be removed now expires later.
      await unpinWorkspaceSnapshots(entry.root, [undoRef(sessionId)]).catch(() => undefined);
    }
    const result = plan;
    context.logger?.info("Interrupted turn files restored", {
      event: "turn_interruption.files_restored",
      sessionId,
      target,
      changedCount: result.changes.length,
    });
    return { changedCount: result.changes.length };
  } catch (error) {
    if (error instanceof WorkspaceRestoreRefusedError) throw new InterruptedFilesRestoreError(error.message);
    throw error;
  }
}
