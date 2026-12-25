import { parseTurnOriginStamp, type TurnOriginStamp } from "@orvlet/shared/dec2026-audit-hardening";
import {
  SessionEventType,
  createSessionEvent,
  traceContextToLogContext,
  type PendingSteerInputInfo,
  type QueryId,
  type SessionEvent,
  type SessionInputRecord,
  type TraceContext,
  type TurnId,
  type TurnInputIntentMetadata,
  type TurnSteerCommandKind,
  type TurnSteerInput,
} from "../deps.js";
import type { BackgroundResultOriginMeta } from "@orvlet/contracts";
import type { RuntimeCommandId } from "../command-queue.js";
import type { ActiveTurnSteeringState } from "../types.js";

type PendingTurnAttachment = NonNullable<TurnSteerInput["attachments"]>[number];
import type { AgentRuntimeInternal } from "../internal.js";
import { appendPendingInputDispatch } from "./steering-input-persistence.js";
import {
  orderRestoredInputs,
  persistQueueHold,
  readQueueHold,
  readQueueOrder,
  restoredQueueHoldReason,
  type DurableQueueHold,
} from "./queue-recovery-state.js";
import {
  compactExecutionEvidenceBySourceCommandId,
  type CompactExecutionEvidence,
} from "./queued-input-execution-evidence.js";
import { unstartedRunRetryCandidate } from "./unstarted-run-retry.js";

export async function discardPendingInput(
  this: AgentRuntimeInternal,
  options: {
    activeTurn: ActiveTurnSteeringState;
    events?: SessionEvent[];
    reason: "turn_cancelled" | "turn_failed" | "session_resumed";
    traceContext: TraceContext;
  },
): Promise<void> {
  if (this.activeTurn !== options.activeTurn) return;
  const pendingInputs = options.activeTurn.pendingInputs.splice(0);
  if (pendingInputs.length === 0) return;
  const pendingInputIds = pendingInputs.map((pendingInput) => pendingInput.id);

  const event = createSessionEvent(
    SessionEventType.TurnSteerDiscarded,
    this.sessionId,
    {
      pendingInputIds,
      reason: options.reason,
      targetTurnId: options.activeTurn.turnId,
    },
    {
      traceId: options.activeTurn.traceContext.traceId,
      turnId: options.activeTurn.turnId,
    },
  );
  await this.appendEvent(event, options.traceContext);
  options.events?.push(event);
  this.logger?.debug("Turn steer discarded", {
    ...traceContextToLogContext(options.traceContext),
    discardedCount: pendingInputs.length,
    event: "turn.steer.discarded",
    module: "core.runtime",
    pendingInputIds,
    reason: options.reason,
    status: "completed",
    targetTurnId: options.activeTurn.turnId,
  });
}

/** Attachment references an intent carries; null when any of them is not a complete reference. */
function durableAttachments(value: unknown): PendingTurnAttachment[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const attachments: PendingTurnAttachment[] = [];
  for (const candidate of value as unknown[]) {
    const ref = candidate as { ref?: unknown; fileName?: unknown; mime?: unknown; bytes?: unknown } | null;
    if (
      typeof ref?.ref !== "string" ||
      ref.ref.length === 0 ||
      typeof ref.fileName !== "string" ||
      typeof ref.mime !== "string" ||
      typeof ref.bytes !== "number"
    ) {
      return null;
    }
    // Only tells admission the input is not empty: promotion resolves `intent.attachmentRefs`.
    attachments.push({ type: "file", filename: ref.fileName, mimeType: ref.mime, sizeBytes: ref.bytes });
  }
  return attachments;
}

function restorableCommandKind(kind: string): TurnSteerCommandKind | null {
  return kind === "sendText" || kind === "sendGoalCommand" || kind === "compact" ? kind : null;
}

/**
 * The exceptions to "restart without queue": a queue input that was admitted to the durable queue
 * and never promoted, so no model has seen it — an ordinary queued input
 * (specs/session-auto-reconnect.md, rows 2555 and 3134) or one held for worktree setup
 * (specs/worktrees.md, "Durable readiness before submitted input"). Its record holds the text, kind,
 * attachment references and intent needed to queue it again exactly; a record that disagrees with
 * its own intent cannot be reproduced and is not restorable. The caller must still prove the prompt
 * never reached the transcript before restoring it; this predicate only reads the record itself.
 */
export function restorableQueuedInput(record: SessionInputRecord): {
  text: string;
  intent: TurnInputIntentMetadata;
  commandKind: TurnSteerCommandKind;
  holdReason?: "worktreeSetup";
  attachments?: PendingTurnAttachment[];
  toolDisallowlist?: string[];
  applicationRunId?: string;
} | null {
  if (record.status !== "admitted" || record.delivery !== "queue") return null;
  const payload = record.payload as {
    text?: unknown;
    holdReason?: unknown;
    intent?: unknown;
    conversationInputIntent?: { attachments?: unknown };
    toolDisallowlist?: unknown;
    applicationRunId?: unknown;
  };
  if (payload.holdReason !== undefined && payload.holdReason !== "worktreeSetup") return null;
  const intent = payload.intent as
    | { queueItemId?: unknown; kind?: unknown; attachmentRefs?: unknown }
    | undefined;
  if (!intent || typeof intent !== "object" || intent.queueItemId !== record.id) return null;
  const commandKind = restorableCommandKind(record.kind);
  if (!commandKind) return null;
  if (intent.kind === undefined ? commandKind !== "sendText" : intent.kind !== commandKind) return null;
  const attachments = durableAttachments(intent.attachmentRefs);
  if (!attachments) return null;
  const recordedAttachments = payload.conversationInputIntent?.attachments;
  if (Array.isArray(recordedAttachments) && recordedAttachments.length !== attachments.length) return null;
  if (typeof payload.text !== "string") return null;
  if (payload.text.trim().length === 0 && attachments.length === 0) return null;
  const toolDisallowlist = payload.toolDisallowlist;
  if (
    toolDisallowlist !== undefined &&
    !(Array.isArray(toolDisallowlist) && toolDisallowlist.every((tool) => typeof tool === "string"))
  ) {
    return null;
  }
  return {
    text: payload.text,
    intent: intent as TurnInputIntentMetadata,
    commandKind,
    ...(payload.holdReason === "worktreeSetup" ? { holdReason: "worktreeSetup" as const } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(toolDisallowlist ? { toolDisallowlist: toolDisallowlist as string[] } : {}),
    ...(typeof payload.applicationRunId === "string" ? { applicationRunId: payload.applicationRunId } : {}),
  };
}

/**
 * A pending child wake-up (row 3232): a background result admitted to the ledger and never
 * promoted, so no model has seen it. Its record holds the exact text to deliver, so a restart
 * restores it as a task-notification command under its original command id (promotion then marks
 * the same ledger row). A record whose origin cannot be reproduced exactly is not restorable.
 */
export function restorableBackgroundWake(record: SessionInputRecord): {
  text: string;
  branchGeneration?: number;
  taskId?: string;
  toolName?: string;
  wake?: false;
  originMeta?: BackgroundResultOriginMeta;
  originStamp?: TurnOriginStamp;
} | null {
  if (record.status !== "admitted" || record.kind !== "backgroundNotification") return null;
  const payload = record.payload as {
    text?: unknown;
    branchGeneration?: unknown;
    taskId?: unknown;
    toolName?: unknown;
    wake?: unknown;
    originMeta?: unknown;
    originStamp?: unknown;
  };
  if (typeof payload.text !== "string" || payload.text.length === 0) return null;
  if (payload.taskId !== undefined && typeof payload.taskId !== "string") return null;
  if (payload.toolName !== undefined && typeof payload.toolName !== "string") return null;
  if (payload.wake !== undefined && payload.wake !== false) return null;
  if (payload.branchGeneration !== undefined && (typeof payload.branchGeneration !== "number" || !Number.isSafeInteger(payload.branchGeneration) || payload.branchGeneration < 0)) return null;
  let originMeta: BackgroundResultOriginMeta | undefined;
  if (payload.originMeta !== undefined) {
    const candidate = payload.originMeta as Partial<BackgroundResultOriginMeta> | null;
    if (
      !candidate || typeof candidate !== "object" || Array.isArray(candidate) ||
      (candidate.backgroundSource !== "bash" && candidate.backgroundSource !== "subagent" && candidate.backgroundSource !== "workflow") ||
      typeof candidate.workId !== "string" || candidate.workId.length === 0 ||
      typeof candidate.title !== "string" || candidate.title.length === 0
    ) {
      return null;
    }
    originMeta = candidate as BackgroundResultOriginMeta;
  }
  return {
    text: payload.text,
    ...(typeof payload.branchGeneration === "number" ? { branchGeneration: payload.branchGeneration } : {}),
    ...(typeof payload.taskId === "string" ? { taskId: payload.taskId } : {}),
    ...(typeof payload.toolName === "string" ? { toolName: payload.toolName } : {}),
    ...(payload.wake === false ? { wake: false as const } : {}),
    ...(originMeta ? { originMeta } : {}),
    // The origin of the turn that started the task (row #3453); none or an unreadable one fails closed.
    ...(parseTurnOriginStamp(payload.originStamp) ? { originStamp: parseTurnOriginStamp(payload.originStamp)! } : {}),
  };
}

export async function discardPersistedPendingSteerInputs(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<number> {
  // On resume the ledger is the only trace of admitted inputs the dead process never promoted.
  // Restorable queued inputs and pending child wake-ups (row 3232) are queued again; everything
  // else is settled discarded/session_resumed, never silently dropped.
  const restore: Array<{ id: string } & NonNullable<ReturnType<typeof restorableQueuedInput>>> = [];
  const wakes: Array<{ id: string } & NonNullable<ReturnType<typeof restorableBackgroundWake>>> = [];
  let durableHold: DurableQueueHold | null = null;
  try {
    const admitted =
      (await this.sessionStore?.listSessionInputs?.({
        sessionID: this.sessionId,
        status: "admitted",
      })) ?? [];
    // Never restore a prompt that already reached the transcript: promotion may have started its
    // turn (the user message is persisted) before the old process died ahead of queue removal.
    // A queue-promoted compact has no user message, so its durable execution identity lives in the
    // context_compaction timeline part instead (and, in the protocol, the persistent timeline fact).
    const transcriptSourceCommandIds = new Set<string>();
    let compactExecutionEvidence = new Map<string, CompactExecutionEvidence>();
    if (admitted.length > 0) {
      const messages = (await this.sessionStore?.messages?.({ sessionID: this.sessionId })) ?? [];
      for (const message of messages) {
        const sourceCommandId = message.info.anchor?.sourceCommandId;
        if (sourceCommandId) transcriptSourceCommandIds.add(sourceCommandId);
      }
      compactExecutionEvidence = compactExecutionEvidenceBySourceCommandId(messages);
    }
    durableHold = await readQueueHold(this);
    const ordered = orderRestoredInputs(
      [...admitted].sort(
        (a, b) => a.admittedSequence - b.admittedSequence || a.time.created - b.time.created,
      ),
      await readQueueOrder(this),
    );
    for (const record of ordered) {
      const queued = restorableQueuedInput(record);
      const intent = record.payload.intent as { sourceCommandId?: unknown } | undefined;
      const conversationIntent = record.payload.conversationInputIntent as
        | { sourceCommandId?: unknown }
        | undefined;
      const recordedSourceCommandId =
        (typeof intent?.sourceCommandId === "string" ? intent.sourceCommandId : undefined) ??
        (typeof conversationIntent?.sourceCommandId === "string"
          ? conversationIntent.sourceCommandId
          : undefined);
      const sourceCommandId = queued?.intent.sourceCommandId ?? recordedSourceCommandId;
      // Execution evidence is independent of whether the record can be reproduced exactly: an
      // executed compact must never fall through to a discarded restart fact just because some
      // other part of its record is malformed.
      const compactEvidence =
        record.kind === "compact" && recordedSourceCommandId
          ? compactExecutionEvidence.get(recordedSourceCommandId)
          : undefined;
      if (compactEvidence) {
        // The compact left the live queue but deliberately did not settle its durable input. Its
        // exact command ID in the context_compaction timeline proves execution: promote the input
        // against that timeline message instead of restoring it. A completed compact must stay a
        // success rather than becoming a discarded restart failure, and a started-but-unfinished
        // one must not be repeated merely because its outcome is uncertain.
        await this.sessionStore?.markSessionInputPromoted?.({
          id: record.id,
          sessionID: this.sessionId,
          promotedMessageID: compactEvidence.messageID,
        });
        continue;
      }
      if (queued && !(sourceCommandId && transcriptSourceCommandIds.has(sourceCommandId))) {
        restore.push({ id: record.id, ...queued });
        continue;
      }
      // A pending child wake-up (row 3232) is restored, not discarded: its text is durable in the
      // ledger, so the parent still wakes after a restart. Everything else keeps the discard below.
      const wake = restorableBackgroundWake(record);
      if (wake && (wake.branchGeneration === undefined || wake.branchGeneration === this.branchGeneration)) {
        wakes.push({ id: record.id, ...wake });
        continue;
      }
      // An accepted start-now message whose turn never started is retried once through
      // CommandInbox admission (specs/interrupted-turns.md, "Accepted runs that never started").
      // The sweep only leaves it admitted: the session owner claims the retry or discards it.
      const unstarted = unstartedRunRetryCandidate(record);
      if (unstarted && !transcriptSourceCommandIds.has(unstarted.commandId)) continue;
      await this.sessionStore?.settleSessionInput?.({
        id: record.id,
        sessionID: this.sessionId,
        status: "discarded",
        reason: "session_resumed",
      });
    }
  } catch (error) {
    this.logger?.warn("Failed to sweep admitted session inputs on resume", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "session_input.resume_sweep_failed",
      module: "core.runtime",
      status: "failed",
    });
  }

  const projection = await this.rebuildProjection();
  const restoreIds = new Set(restore.map((queued) => queued.id));
  const alreadyPending = new Map(
    projection.pendingSteerInputs.map((input) => [input.pendingInputId, input]),
  );
  const pendingInputs = projection.pendingSteerInputs.filter(
    (input) => !restoreIds.has(input.pendingInputId),
  );
  if (pendingInputs.length > 0) await discardRestoredPendingInputs.call(this, pendingInputs, traceContext);
  // Hold first, so no restored input is ever queued behind an open gate. A saved hold with nothing
  // to restore is stale (specs/session-auto-reconnect.md, "Durable hold").
  if (restore.length > 0) {
    const pauseReason = restoredQueueHoldReason({
      durableHold,
      currentRunId: this.config.applicationRunId,
      restoredRunIds: restore.map((queued) => queued.applicationRunId),
    });
    if (pauseReason) await this.setQueueAutoDrain({ autoDrain: false, pauseReason, traceContext });
  } else if (durableHold?.held) {
    await persistQueueHold(this, { held: false });
  }
  // Queue restored inputs again under their original ids, in queue order. Promotion of a
  // worktree-setup hold still checks readiness first, so nothing starts before setup is Ready.
  for (const queued of restore) {
    try {
      const pending = alreadyPending.get(queued.id);
      if (pending) {
        // Already in the projection (it was queued behind the turn that died). The reservation, if
        // any, belonged to the dead process: reset dispatch so the normal drain can admit it.
        await appendPendingInputDispatch(this, {
          pendingInputId: queued.id,
          state: "queued",
          targetTurnId: pending.targetTurnId,
          traceContext,
        });
        continue;
      }
      await this.enqueueDeferredInput({
        input: queued.text,
        inputId: queued.id,
        queryId: queued.id as QueryId,
        pendingInputId: queued.id,
        intent: queued.intent,
        commandKind: queued.commandKind,
        delivery: "queue",
        inputPresentation: "user_steer",
        ...(queued.attachments ? { attachments: queued.attachments } : {}),
        ...(queued.toolDisallowlist ? { toolDisallowlist: queued.toolDisallowlist } : {}),
        ...(queued.holdReason ? { holdReason: queued.holdReason } : {}),
        traceContext,
      });
    } catch (error) {
      this.logger?.warn("Failed to restore a queued input on resume", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session_input.queue_restore_failed",
        module: "core.runtime",
        pendingInputId: queued.id,
        status: "failed",
      });
    }
  }
  // Pending child wake-ups go back through the same CommandInbox, under their original command
  // ids and in admitted order, after restored queued inputs: user input keeps its order, and
  // promotion marks the same ledger row the wake was admitted under (row 3232).
  for (const wake of wakes) {
    try {
      this.enqueueRuntimeCommand({
        branchGeneration: this.branchGeneration,
        createdAt: new Date(),
        id: wake.id as RuntimeCommandId,
        mode: "task-notification",
        priority: "next",
        source: "background_task",
        ...(wake.wake === false ? { wake: false } : {}),
        ...(wake.originMeta ? { originMeta: wake.originMeta } : {}),
        ...(wake.originStamp ? { originStamp: wake.originStamp } : {}),
        ...(wake.taskId ? { taskId: wake.taskId } : {}),
        text: wake.text,
        ...(wake.toolName ? { toolName: wake.toolName } : {}),
        traceContext,
      });
    } catch (error) {
      this.logger?.warn("Failed to restore a pending child wake-up on resume", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session_input.wake_restore_failed",
        module: "core.runtime",
        pendingInputId: wake.id,
        status: "failed",
      });
    }
  }
  return pendingInputs.length;
}

async function discardRestoredPendingInputs(
  this: AgentRuntimeInternal,
  pendingInputs: PendingSteerInputInfo[],
  traceContext: TraceContext,
): Promise<void> {
  const pendingByTurn = new Map<TurnId, PendingSteerInputInfo[]>();
  for (const pendingInput of pendingInputs) {
    const group = pendingByTurn.get(pendingInput.targetTurnId) ?? [];
    group.push(pendingInput);
    pendingByTurn.set(pendingInput.targetTurnId, group);
  }

  for (const [targetTurnId, group] of pendingByTurn) {
    const pendingInputIds = group.map((item) => item.pendingInputId);
    const event = createSessionEvent(
      SessionEventType.TurnSteerDiscarded,
      this.sessionId,
      {
        pendingInputIds,
        reason: "session_resumed",
        targetTurnId,
      },
      {
        traceId: traceContext.traceId,
        turnId: targetTurnId,
      },
    );
    await this.appendEvent(event, traceContext);
    this.logger?.debug("Turn steer discarded", {
      ...traceContextToLogContext(traceContext),
      discardedCount: group.length,
      event: "turn.steer.discarded",
      module: "core.runtime",
      pendingInputIds,
      reason: "session_resumed",
      status: "completed",
      targetTurnId,
    });
  }
}
