// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { SessionId, SessionStorePort } from "@orvlet/contracts";
import {
  UNSTARTED_RUN_RETRY_COMMAND_TYPE,
  UNSTARTED_RUN_RETRY_VERSION,
  unstartedRunRetryCandidate,
} from "@orvlet/core";
import type {
  UnstartedRunIdentity,
  UnstartedRunRetry,
  UnstartedRunRetryClaim,
  UnstartedRunRetryRefusal,
} from "../orvlet-protocol-v4/command-inbox-types.js";
import { detectTurnInterruption } from "../orvlet-protocol-v4/turn-interruption.js";
import { readTurnInterruptionEntries } from "./turn-interruption-host.js";

/**
 * The session owner's side of the retry-once rule for accepted runs that never started
 * (specs/interrupted-turns.md, "Accepted runs that never started", row 3177): which durable inputs
 * are candidates, the durable claim of the one retry, and the visible discard of a run that is not
 * retried. The CommandInbox decides when these are called; this module owns the stored facts.
 */

/** Session entry type of the retry marker. Written once per durable input, never changed. */
export const UNSTARTED_RUN_RETRY_ENTRY = "runtime/admission_retry";

export function unstartedRunRetryMarkerId(sessionId: string, queueItemId: string): string {
  return `admission-retry:${sessionId}:${queueItemId}`;
}

export interface UnstartedRunRetryOwner {
  store: SessionStorePort | undefined;
  /** Throws unless this agent is serving and still holds the task it proposed the retry for. */
  assertOwner(sessionId: string): void;
  /** Rejects while another agent drives the task (the terminal's driver lease). */
  assertNotDrivenElsewhere?(sessionId: string): Promise<void>;
  /** The agent's workspace for the task, or null when it has none. */
  workspaceOf(sessionId: string): { workspacePath: string; workspaceIdentity?: string } | null;
  /** True while a turn of the task runs in this agent. */
  isTurnRunning?(sessionId: string): boolean;
  now?(): number;
}

function refuse(reasonCode: UnstartedRunRetryRefusal, message: string): UnstartedRunRetryClaim {
  return { verdict: "refused", reasonCode, message };
}

/** Workspace identity is `workspaceIdentity?.trim() || workspacePath`; a path alone is not one. */
function workspaceKeyOf(workspace: { workspacePath: string; workspaceIdentity?: string }): string {
  return workspace.workspaceIdentity?.trim() || workspace.workspacePath;
}

/**
 * The accepted runs of a task that never started, in admission order, as retry proposals of the
 * run of the task named by `logEpoch`. Reads the durable input records; writes nothing.
 */
export async function listUnstartedRunRetries(
  owner: UnstartedRunRetryOwner,
  sessionId: string,
  logEpoch: string,
): Promise<UnstartedRunRetry[]> {
  const admitted =
    (await owner.store?.listSessionInputs?.({ sessionID: sessionId as SessionId, status: "admitted" })) ?? [];
  const retries: UnstartedRunRetry[] = [];
  for (const record of admitted) {
    const candidate = unstartedRunRetryCandidate(record);
    if (!candidate) continue;
    retries.push({
      sessionId,
      commandId: candidate.commandId,
      queueItemId: candidate.queueItemId,
      admittedSequence: candidate.admittedSequence,
      admittedAt: candidate.admittedAt,
      logEpoch,
      command: {
        commandId: candidate.commandId,
        clientId: candidate.clientId,
        sessionId,
        type: UNSTARTED_RUN_RETRY_COMMAND_TYPE,
        payload: candidate.payload,
        issuedAt: candidate.admittedAt,
      },
    });
  }
  return retries.sort((left, right) => left.admittedSequence - right.admittedSequence);
}

/**
 * Spends the one retry of a run, or refuses. `claimed` means this call appended the marker. The
 * checks run in the order of the specification; `retry.notOwner` and `retry.identityMismatch` are
 * decided before anything about the run itself, so an agent that is not the owner learns nothing
 * and writes nothing.
 */
export async function claimUnstartedRunRetry(
  owner: UnstartedRunRetryOwner,
  retry: UnstartedRunRetry,
): Promise<UnstartedRunRetryClaim> {
  const store = owner.store;
  if (!store?.getSessionInputById || !store.listSessionInputs || !store.sessionEntries || !store.appendSessionEntryOnce) {
    return refuse("retry.notOwner", "The task store cannot record a retry.");
  }
  const sessionID = retry.sessionId as SessionId;

  // 1. Ownership: this agent serves, holds the task, nobody else drives it, and the stored task is
  //    in this agent's workspace.
  const workspace = owner.workspaceOf(retry.sessionId);
  try {
    owner.assertOwner(retry.sessionId);
    await owner.assertNotDrivenElsewhere?.(retry.sessionId);
  } catch (error) {
    return refuse("retry.notOwner", error instanceof Error ? error.message : String(error));
  }
  if (!workspace) return refuse("retry.notOwner", "This agent has no workspace for the task.");
  const workspaceKey = workspaceKeyOf(workspace);
  const session = await store.getSession(sessionID);
  if (
    !session ||
    session.directory !== workspace.workspacePath ||
    (String(session.workspaceID ?? "").trim() || session.directory) !== workspaceKey
  ) {
    return refuse("retry.notOwner", "The stored task is not in this agent's workspace.");
  }

  // 2. Identity: the record is still the run that was accepted.
  const record = await store.getSessionInputById(retry.queueItemId);
  const candidate = record ? unstartedRunRetryCandidate(record) : null;
  if (
    !record ||
    !candidate ||
    record.sessionID !== sessionID ||
    candidate.commandId !== retry.commandId ||
    candidate.admittedSequence !== retry.admittedSequence ||
    candidate.admittedAt !== retry.admittedAt
  ) {
    return refuse("retry.identityMismatch", "The durable input is not the accepted run.");
  }

  // 3. Never started.
  const messages = await store.messages({ sessionID });
  if (messages.some((message) => message.info.anchor?.sourceCommandId === retry.commandId)) {
    return refuse("retry.started", "The run already started.");
  }

  // 4. Not superseded: the retry would still be the next thing to happen in this task.
  if (owner.isTurnRunning?.(retry.sessionId)) return refuse("retry.superseded", "A turn of the task is running.");
  if (messages.some((message) => message.info.time.created > retry.admittedAt)) {
    return refuse("retry.superseded", "The task has later messages.");
  }
  const promoted = await store.listSessionInputs({ sessionID, status: "promoted" });
  if (promoted.some((input) => input.admittedSequence > retry.admittedSequence)) {
    return refuse("retry.superseded", "A later input already started.");
  }
  const interruptionEntries = await readTurnInterruptionEntries(store, retry.sessionId);
  if (detectTurnInterruption({ messages, entries: interruptionEntries })) {
    return refuse("retry.superseded", "The last turn is Interrupted; the user decides with Resume or Discard.");
  }
  if ((session.revert?.branchGeneration ?? 0) !== candidate.branchGeneration) {
    return refuse("retry.superseded", "The conversation moved to another branch since the run was accepted.");
  }
  if (candidate.workspaceKey !== workspaceKey) {
    return refuse("retry.superseded", "The task moved to another workspace since the run was accepted.");
  }

  // 5. At most once: the marker.
  const markerId = unstartedRunRetryMarkerId(retry.sessionId, retry.queueItemId);
  const markers = await store.sessionEntries({ sessionID, type: UNSTARTED_RUN_RETRY_ENTRY });
  if (markers.some((entry) => entry.id === markerId)) {
    return refuse("retry.alreadyRetried", "The run was already retried once.");
  }
  const now = owner.now?.() ?? Date.now();
  try {
    // One transaction: the owner predicate (directory, workspace key, branch generation) and the
    // insert-if-absent. The store runs assertCurrent directly before it, with no await between.
    const inserted = await store.appendSessionEntryOnce(
      {
        entry: {
          id: markerId,
          sessionID,
          type: UNSTARTED_RUN_RETRY_ENTRY,
          touchSession: false,
          time: { created: now, updated: now },
          data: {
            v: UNSTARTED_RUN_RETRY_VERSION,
            commandId: retry.commandId,
            queueItemId: retry.queueItemId,
            admittedSequence: retry.admittedSequence,
            admittedAt: retry.admittedAt,
            logEpoch: retry.logEpoch,
            claimedAt: now,
          },
        },
        expectedDirectory: workspace.workspacePath,
        expectedWorkspaceKey: workspaceKey,
        expectedBranchGeneration: candidate.branchGeneration,
      },
      { assertCurrent: () => owner.assertOwner(retry.sessionId) },
    );
    return inserted ? { verdict: "claimed" } : refuse("retry.alreadyRetried", "The run was already retried once.");
  } catch (error) {
    // Ownership or the branch changed between the checks and the append, or another agent wrote a
    // marker first. Fail closed and write nothing.
    return refuse("retry.notOwner", error instanceof Error ? error.message : String(error));
  }
}

/**
 * Settles a run that is not retried as discarded on restart. Only the record of that exact run is
 * settled, and only while it is still admitted (the store's own precondition).
 */
export async function discardUnstartedRun(owner: UnstartedRunRetryOwner, run: UnstartedRunIdentity): Promise<void> {
  const store = owner.store;
  if (!store?.getSessionInputById || !store.settleSessionInput) return;
  const record = await store.getSessionInputById(run.queueItemId);
  if (
    !record ||
    record.sessionID !== run.sessionId ||
    record.admittedSequence !== run.admittedSequence ||
    record.time.created !== run.admittedAt
  ) {
    return;
  }
  await store.settleSessionInput({
    id: run.queueItemId,
    sessionID: run.sessionId as SessionId,
    status: "discarded",
    reason: "session_resumed",
  });
}
