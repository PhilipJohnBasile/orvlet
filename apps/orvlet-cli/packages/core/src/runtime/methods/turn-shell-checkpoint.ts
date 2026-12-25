// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shell receipts run on the session owner's lane after durable settlement (specs/runtime-scaling.md).
import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { AsyncTurnCheckpointCoordinator, type AsyncCheckpointScope } from "@orvlet/shared/async-turn-checkpoint";
import { resolveWorkspaceKey } from "@orvlet/shared";
import type { TurnFileChangesCapturedPayload } from "@orvlet/contracts";
import {
  SessionEventType, createSessionEvent, type MessageWithParts, type SessionEvent, type TraceContext,
  type TraceId, type TurnFileChangeSummary, type TurnId,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { buildTurnSummaryWithShellChanges } from "../helpers/turn-shell-changes.js";

const ENTRY = "runtime/turn_file_changes";
const lanes = new WeakMap<AgentRuntimeInternal, { queue: AsyncTurnCheckpointCoordinator; scope: AsyncCheckpointScope }>();

function scopeFor(runtime: AgentRuntimeInternal): AsyncCheckpointScope {
  return {
    sessionId: runtime.sessionId,
    workspacePath: runtime.config.workspacePath ?? runtime.workspaceRoot,
    workspaceIdentity: runtime.config.workspaceIdentity,
  };
}

export function supersedeShellCheckpoint(runtime: AgentRuntimeInternal): void {
  const lane = lanes.get(runtime);
  if (lane) lane.queue.supersede(lane.scope);
}

export function disposeShellCheckpoint(runtime: AgentRuntimeInternal): void {
  lanes.get(runtime)?.queue.dispose();
  lanes.delete(runtime);
}

export function scheduleShellCheckpoint(
  runtime: AgentRuntimeInternal,
  trace: TraceContext,
  messageId: string,
  events: readonly SessionEvent[],
): void {
  const { sessionId, sessionStore, workspaceRoot, workingDirectory, turnWorktreeTreePort, currentTurnStartTree, branchGeneration } = runtime;
  if (runtime.shuttingDown || !turnWorktreeTreePort || !currentTurnStartTree || !trace.turnId) return;
  const scope = scopeFor(runtime);
  const workspaceKey = resolveWorkspaceKey(scope);
  const previous = lanes.get(runtime);
  const queue = previous?.queue ?? new AsyncTurnCheckpointCoordinator();
  lanes.set(runtime, { queue, scope });
  const snapshot = { sessionId, workspaceRoot, workingDirectory, turnWorktreeTreePort, currentTurnStartTree, config: { ...runtime.config } };
  const last = events.findLast(event => event.type === SessionEventType.ModelComplete && event.turnId === trace.turnId
    && (event.payload as { querySource?: string }).querySource === "main_turn");
  const base = (last?.payload as { fileChanges?: TurnFileChangeSummary } | undefined)?.fileChanges;
  const { done } = queue.schedule(scope, async signal => {
    const current = () => !signal.aborted && !runtime.shuttingDown && runtime.sessionId === sessionId
      && runtime.sessionStore === sessionStore && runtime.branchGeneration === branchGeneration
      && runtime.workingDirectory === workingDirectory && resolveWorkspaceKey(scopeFor(runtime)) === workspaceKey;
    if (!current()) return;
    const fileChanges = await buildTurnSummaryWithShellChanges(snapshot, base, signal);
    if (!fileChanges?.shell || !current()) return;
    const payload: TurnFileChangesCapturedPayload = { messageId, fileChanges };
    const event = runtime.createEvent(SessionEventType.TurnFileChangesCaptured, payload, trace);
    const now = event.timestamp.getTime();
    // An admitted write may finish during shutdown. Its key and payload only describe this
    // completed turn. Never consult the new turn's map or publish through a replacement owner.
    await sessionStore?.saveSessionEntry?.({
      id: ENTRY + ":" + sessionId + ":" + trace.turnId,
      sessionID: sessionId, type: ENTRY, touchSession: false, time: { created: now, updated: now },
      data: { workspaceKey, turnId: trace.turnId, traceId: trace.traceId, ...payload },
    });
    if (current()) await runtime.appendEvent(event, trace, current);
  });
  void runtime.trackResidencyBlockingWork(done).then(outcome => {
    if (outcome.status === "failed") runtime.logger?.warn("Could not capture the completed turn's shell changes", {
      event: "turn.shell_checkpoint.failed",
    });
  });
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function safeRelative(path: unknown): path is string {
  return typeof path === "string" && !path.includes("\0") && !isAbsolute(path)
    && (sep !== "\\" || !path.includes("\\"))
    && path.split("/").every(part => part && part !== "." && part !== "..");
}

// Stored input is untrusted. A shell hunk can point only into the re-opened worktree or a `/cd` subfolder.
function validSummary(raw: unknown, folder: string, openedFolder: string): raw is TurnFileChangeSummary {
  const value = raw as Partial<TurnFileChangeSummary> | null;
  if (!value || !Array.isArray(value.items) || value.files !== value.items.length
    || !count(value.additions) || !count(value.deletions)) return false;
  const shell = value.shell;
  if (!shell || typeof shell !== "object") return false;
  let scoped = folder;
  let relSubdir = "";
  if (shell.status === "tracked") {
    if (typeof shell.root !== "string" || shell.root.includes("\0") || !isAbsolute(shell.root)
      || resolve(shell.root) !== shell.root || (shell.scope !== "" && !safeRelative(shell.scope))
      || ![shell.startTree, shell.endTree].every(tree => typeof tree === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(tree))) return false;
    scoped = resolve(shell.root, shell.scope);
    relSubdir = relative(folder, scoped);
    if (relSubdir === ".." || relSubdir.startsWith(".." + sep) || isAbsolute(relSubdir)) return false;
  } else if (shell.status !== "unavailable" || typeof shell.reason !== "string") return false;
  let additions = 0;
  let deletions = 0;
  for (const item of value.items) {
    if (!item || typeof item.path !== "string" || !isAbsolute(item.path)
      || !count(item.additions) || !count(item.deletions) || !count(item.writeCount)) return false;
    additions += item.additions;
    deletions += item.deletions;
    if (item.origin === undefined) {
      if (item.toolNames !== undefined
        && (!Array.isArray(item.toolNames) || !item.toolNames.every(name => typeof name === "string"))) return false;
      continue;
    }
    if (item.origin !== "shell" || shell.status !== "tracked" || !safeRelative(item.treePath)
      || (shell.scope && !item.treePath.startsWith(shell.scope + "/"))) return false;
    // Mirror capture's open-folder spelling without requiring a deleted file to exist on disk.
    const suffix = shell.scope ? item.treePath.slice(shell.scope.length + 1) : item.treePath;
    if (item.path !== join(scoped, suffix) && item.path !== join(openedFolder, relSubdir, suffix)) return false;
  }
  return additions === value.additions && deletions === value.deletions;
}

// The final assistant segment starts at the user input selected at settlement. A background or
// guided input may have inherited a different turn anchor when it was first recorded.
function receiptOwner(active: readonly MessageWithParts[], sessionId: string) {
  const users = new Map<string, string | undefined>();
  const boundaries = new Map<string, string>();
  const parents = new Map<string, string>();
  for (const { info } of active) {
    if (info.sessionID !== sessionId) continue;
    const anchor = info.anchor;
    if (info.role === "user") {
      users.set(info.id, anchor?.turnId);
    } else if (info.role === "assistant" && !info.error && info.time.completed !== undefined && anchor?.turnId) {
      const ids = anchor.orderedMessageIds;
      if (anchor.boundaryMessageId === info.id && Array.isArray(ids) && ids.at(-1) === info.id
        && typeof ids[0] === "string") boundaries.set(anchor.turnId, ids[0]);
      parents.set(anchor.turnId, info.parentID);
    }
  }
  return (turnId: string, messageId: string): boolean => {
    if (!users.has(messageId)) return false;
    const boundary = boundaries.get(turnId);
    if (boundary !== undefined) return boundary === messageId;
    // Older transcripts may lack a completion boundary; a completed assistant's parent still proves ownership.
    const parent = parents.get(turnId);
    if (parent !== undefined) return parent === messageId;
    return users.get(messageId) === turnId;
  };
}

export async function restoreShellCheckpoints(runtime: AgentRuntimeInternal, active: readonly MessageWithParts[]): Promise<void> {
  if (!runtime.sessionStore?.sessionEntries || runtime.shuttingDown) return;
  try {
    const entries = await runtime.sessionStore.sessionEntries({ sessionID: runtime.sessionId, type: ENTRY });
    if (!entries.length) return;
    const openedFolder = resolve(runtime.workingDirectory);
    const folder = await realpath(openedFolder);
    const workspaceKey = resolveWorkspaceKey(scopeFor(runtime));
    const ownsReceipt = receiptOwner(active, runtime.sessionId);
    const seen = new Set((await runtime.eventStore.getEvents(runtime.sessionId))
      .filter(event => event.type === SessionEventType.TurnFileChangesCaptured).map(event => String(event.turnId)));
    for (const entry of entries) {
      const data = entry.data as Record<string, unknown> | null;
      if (runtime.shuttingDown || entry.sessionID !== runtime.sessionId || entry.type !== ENTRY || !data
        || data.workspaceKey !== workspaceKey || typeof data.messageId !== "string"
        || typeof data.traceId !== "string" || !data.traceId || typeof data.turnId !== "string" || !data.turnId
        || entry.id !== ENTRY + ":" + runtime.sessionId + ":" + data.turnId || seen.has(data.turnId)
        || !ownsReceipt(data.turnId, data.messageId)
        || !validSummary(data.fileChanges, folder, openedFolder)) continue;
      const event = createSessionEvent(SessionEventType.TurnFileChangesCaptured, runtime.sessionId,
        { messageId: data.messageId, fileChanges: data.fileChanges },
        { traceId: data.traceId as TraceId, turnId: data.turnId as TurnId });
      event.timestamp = new Date(entry.time.created);
      await runtime.eventStore.append(event);
      seen.add(data.turnId);
    }
  } catch {
    runtime.logger?.warn("Could not restore shell change summaries", { event: "turn.shell_checkpoint.restore_failed" });
  }
}
