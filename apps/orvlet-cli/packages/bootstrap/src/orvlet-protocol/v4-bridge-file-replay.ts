import { parsePatch } from "diff";
import type { DiffHunk } from "@orvlet/contracts";
import { diffWorkspaceTreePatch } from "./workspace-snapshot.js";
import type { V4ConversationFileChangesResult, V4ConversationFileRewindPreviewResult } from "@orvlet/shared/orvlet-protocol-v4";
import { readConversationFileChangesFromEvents } from "../orvlet-protocol-v4/cold-file-change-summaries.js";
import {
  SessionEventType,
  type DynamicWorkflowRunProgressPayload,
  type EventId,
  type MessageId,
  type SessionEvent,
  type SessionId,
  type TraceId,
  type TurnId,
} from "@orvlet/contracts";
import { HYDRATION_TRACE_ID } from "../orvlet-protocol-v4/projection-state.js";
import type { OrvletProtocolAgentServerContext, OrvletProtocolSessionRecord } from "./server-types.js";

/** Hunks of one shell-origin file between a turn's start and end trees (Host-local Git, read-only). */
export async function readShellTreePatch(
  shell: { root: string; startTree: string; endTree: string },
  treePath: string,
): Promise<DiffHunk[]> {
  if (!/^[0-9a-f]{40,64}$/u.test(shell.startTree) || !/^[0-9a-f]{40,64}$/u.test(shell.endTree)) return [];
  const text = await diffWorkspaceTreePatch(shell.root, shell.startTree, shell.endTree, treePath);
  return parsePatch(text).flatMap((file) => file.hunks);
}

export async function readConversationFileChanges(
  record: OrvletProtocolSessionRecord,
  sessionId: string,
  messageIds: readonly string[],
  targetTurnId?: TurnId | null,
): Promise<V4ConversationFileChangesResult> {
  const events = await record.eventStore.getEvents(sessionId as SessionId);
  return readConversationFileChangesFromEvents({
    events,
    messageIds,
    readShellPatch: readShellTreePatch,
    readArtifact: async (snapshotRef) =>
      (await record.app.readToolResultArtifact(snapshotRef)).content,
    ...(targetTurnId ? { targetTurnId } : {}),
  });
}

/**
 * Rehydrates a cooled workflow run from the journal into a `DynamicWorkflowRunProgress` session event.
 *
 *   - Only records that land directly in the parent session are reseeded via parentID back into the parent record's child session (actor
 *     transcript) without supplementing it — the journal belongs to the parent session, so the child's projection should not grow from the parent's session run;
 *   - Memory events carry the runId handed to the CLI, excluding the process run; the event is stored in memory by RY,
 *     progress carries no turnId, is not affected by turn-window heating, and is not duplicated;
 *   - A return failure is only logged; the observation must not make the cold path fail.
 *
 * event id / traceId are synthesized per transcript hydration; sequenceNumber is uniformly reassigned by the cold merge.
 */
export async function replayDynamicWorkflowRunEvents(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  record: OrvletProtocolSessionRecord,
  memoryEvents: readonly SessionEvent[],
): Promise<SessionEvent[]> {
  if (context.sessions.get(sessionId) !== record) return [];
  const replay = record.app.replayDynamicWorkflowRuns;
  if (!replay) return [];
  const excludeRunIds = new Set<string>();
  for (const event of memoryEvents) {
    if (event.type !== SessionEventType.DynamicWorkflowRunProgress) continue;
    const runId = (event.payload as { runId?: unknown } | undefined)?.runId;
    if (typeof runId === "string") excludeRunIds.add(runId);
  }
  let payloads: DynamicWorkflowRunProgressPayload[];
  try {
    payloads = await replay({ excludeRunIds });
  } catch (error) {
    context.logger?.warn("v4 hydrate dynamic workflow replay failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "orvlet_protocol.v4.hydrate_workflow_replay_failed",
      module: "bootstrap.orvlet_protocol",
      sessionId,
    });
    return [];
  }
  return payloads.map((payload, index) => ({
    id: `dwf-replay-${index + 1}` as EventId,
    sessionId: sessionId as SessionId,
    type: SessionEventType.DynamicWorkflowRunProgress,
    timestamp: new Date(0),
    traceId: HYDRATION_TRACE_ID as TraceId,
    sequenceNumber: 0,
    payload,
  }));
}

export async function resolveConversationBackingRecord(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
): Promise<OrvletProtocolSessionRecord | undefined> {
  const direct = context.sessions.get(sessionId);
  if (direct) return direct;

  // in operation subagent There is independence child event log, No independence bootstrap record.
  // The document summary only needs to be shared event/artifact store, ♪ So through the persistence ♪ parentID Find the Father record as
  // artifact reader, It is still clearly used when reading the event childSessionId; Not just to read the query cold resume
  // The second child runtime.
  const stored = await context.deps.sessionStore?.getSession(sessionId as SessionId);
  const parentSessionId = stored?.parentID ? String(stored.parentID) : null;
  return parentSessionId ? context.sessions.get(parentSessionId) : undefined;
}

export async function previewConversationFileRewind(
  record: OrvletProtocolSessionRecord,
  messageIds: readonly string[],
  targetTurnId?: TurnId | null,
): Promise<V4ConversationFileRewindPreviewResult> {
  return record.app.runtime.previewWorkspaceFileRewind({
    targetMessageIds: messageIds as MessageId[],
    ...(targetTurnId ? { targetTurnId } : {}),
  });
}
