import {
  CompactTrigger,
  CompactTimelineDisplay,
  CompactTimelineStatus,
  SessionEventType,
  createPartId,
  traceContextToLogContext,
  type CompactBoundaryPayload,
  type CompactTimelinePayload,
  type MessageId,
  type MessageWithParts,
  type PartId,
  type SessionEvent,
  type TraceContext,
} from "../deps.js";
import {
  defaultCompactPhaseForTrigger,
  defaultCompactReasonForTrigger,
  compactFailureReasonFromError,
  isTurnCancellationError,
} from "../helpers/index.js";
import type { CompactTimelineContext } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { isTerminalCompactExecutionStatus } from "./queued-input-execution-evidence.js";

export function buildCompactTimelinePayload(
  this: AgentRuntimeInternal,
  timeline: CompactTimelineContext,
  update: {
    attempt?: number;
    boundaryId?: string;
    endedAt?: number;
    maxAttempts?: number;
    retryAt?: number;
    postCompactTokenCount?: number;
    reason?: string;
    replace?: boolean;
    status: CompactTimelineStatus;
    summaryMessageId?: MessageId;
    summaryText?: string;
    tailStartMessageId?: MessageId;
    truePostCompactTokenCount?: number;
  },
): CompactTimelinePayload {
  const payload: CompactTimelinePayload = {
    operationId: timeline.operationId,
    messageId: timeline.messageId,
    partId: timeline.partId,
    status: update.status,
    trigger: timeline.trigger,
    phase: timeline.phase,
    compactReason: timeline.compactReason,
    display: CompactTimelineDisplay.Separator,
    preCompactTokenCount: timeline.preCompactTokenCount,
    sourceCommandId: timeline.sourceCommandId,
    startedAt: timeline.startedAt,
  };
  if (update.replace !== undefined) payload.replace = update.replace;
  if (update.reason !== undefined) payload.reason = update.reason;
  if (update.attempt !== undefined) payload.attempt = update.attempt;
  if (update.maxAttempts !== undefined) payload.maxAttempts = update.maxAttempts;
  if (update.retryAt !== undefined) payload.retryAt = update.retryAt;
  if (update.boundaryId !== undefined) payload.boundaryId = update.boundaryId;
  if (update.summaryMessageId !== undefined) payload.summaryMessageId = update.summaryMessageId;
  if (update.summaryText !== undefined) payload.summaryText = update.summaryText;
  if (update.tailStartMessageId !== undefined) {
    payload.tailStartMessageId = update.tailStartMessageId;
  }
  if (update.postCompactTokenCount !== undefined) {
    payload.postCompactTokenCount = update.postCompactTokenCount;
  }
  if (update.truePostCompactTokenCount !== undefined) {
    payload.truePostCompactTokenCount = update.truePostCompactTokenCount;
  }
  if (update.endedAt !== undefined) payload.endedAt = update.endedAt;
  return payload;
}

export async function persistCompactTimeline(
  this: AgentRuntimeInternal,
  payload: CompactTimelinePayload,
  traceContext: TraceContext,
): Promise<void> {
  if (!this.sessionStore) return;

  const created = payload.startedAt ?? Date.now();
  await this.persistAssistantTimelinePartForSession({
    sessionId: this.sessionId,
    messageID: payload.messageId,
    partID: compactTimelinePartId(payload),
    created,
    completed: payload.endedAt,
    finish: payload.status,
    timeline: {
      timelineType: "context_compaction",
      display: payload.display,
      status: payload.status,
      operationId: payload.operationId,
      sourceCommandId: payload.sourceCommandId,
      trigger: payload.trigger,
      phase: payload.phase,
      compactReason: payload.compactReason,
      boundaryId: payload.boundaryId,
      summaryMessageId: payload.summaryMessageId,
      ...(payload.summaryText !== undefined ? { summaryText: payload.summaryText } : {}),
      preCompactTokenCount: payload.preCompactTokenCount,
      postCompactTokenCount: payload.postCompactTokenCount,
      truePostCompactTokenCount: payload.truePostCompactTokenCount,
      attempt: payload.attempt,
      maxAttempts: payload.maxAttempts,
      reason: payload.reason,
      time: {
        start: payload.startedAt,
        end: payload.endedAt,
      },
    },
    traceContext,
  });
  await this.persistPart(
    {
      id: payload.partId ?? createPartId(),
      sessionID: this.sessionId,
      messageID: payload.messageId,
      type: "compaction",
      auto: payload.trigger === CompactTrigger.Auto,
      trigger: payload.trigger,
      phase: payload.phase,
      compactReason: payload.compactReason,
      operationId: payload.operationId,
      timelineStatus: payload.status,
      timelineDisplay: payload.display,
      replace: payload.replace,
      reason: payload.reason,
      attempt: payload.attempt,
      maxAttempts: payload.maxAttempts,
      boundaryId: payload.boundaryId,
      summaryMessageId: payload.summaryMessageId,
      tail_start_id: payload.tailStartMessageId,
      preCompactTokenCount: payload.preCompactTokenCount,
      postCompactTokenCount: payload.postCompactTokenCount,
      truePostCompactTokenCount: payload.truePostCompactTokenCount,
      time: {
        start: payload.startedAt,
        end: payload.endedAt,
      },
    },
    traceContext,
  );
  if (isTerminalCompactExecutionStatus(payload.status) && payload.sourceCommandId) {
    // A queue-promoted compact has no user message to promote its durable session_input, and the
    // queue removal deliberately leaves it admitted. Once the compact reaches a terminal timeline
    // status, record that exact input as consumed against this timeline message. A started-only
    // compact is intentionally not promoted here: its durable start evidence still prevents the
    // resume sweep from repeating it, but an uncertain operation must not claim completion.
    await promoteTerminalCompactInput.call(this, {
      promotedMessageID: payload.messageId,
      sourceCommandId: payload.sourceCommandId,
      traceContext,
    });
  }
}

async function promoteTerminalCompactInput(
  this: AgentRuntimeInternal,
  options: {
    promotedMessageID: MessageId;
    sourceCommandId: string;
    traceContext: TraceContext;
  },
): Promise<void> {
  const store = this.sessionStore;
  if (!store?.listSessionInputs || !store.markSessionInputPromoted) return;
  const listSessionInputs = store.listSessionInputs.bind(store);
  const markSessionInputPromoted = store.markSessionInputPromoted.bind(store);
  try {
    const admitted = await listSessionInputs({
      sessionID: this.sessionId,
      status: "admitted",
    });
    const record = admitted.find((candidate) => {
      if (candidate.kind !== "compact") return false;
      const intent = candidate.payload.intent as { sourceCommandId?: unknown } | undefined;
      const conversationIntent = candidate.payload.conversationInputIntent as
        | { sourceCommandId?: unknown }
        | undefined;
      return (
        intent?.sourceCommandId === options.sourceCommandId ||
        conversationIntent?.sourceCommandId === options.sourceCommandId
      );
    });
    if (!record) return;
    await markSessionInputPromoted({
      id: record.id,
      sessionID: this.sessionId,
      promotedMessageID: options.promotedMessageID,
    });
  } catch (error) {
    this.logger?.warn("Compact input could not be marked promoted", {
      ...traceContextToLogContext(options.traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "compact.input.promote_failed",
      module: "core.runtime",
      sourceCommandId: options.sourceCommandId,
      status: "failed",
    });
  }
}

function compactTimelinePartId(payload: CompactTimelinePayload): PartId {
  return createPartId(`${String(payload.partId ?? payload.operationId)}_timeline`);
}

export async function finishCompactTimelineFailure(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    attempt?: number;
    error: unknown;
    events: SessionEvent[];
    maxAttempts?: number;
    timeline: CompactTimelineContext;
    traceContext: TraceContext;
  },
): Promise<void> {
  const status = isTurnCancellationError(options.error, options.abortSignal)
    ? CompactTimelineStatus.Interrupted
    : CompactTimelineStatus.Failed;
  const payload = this.buildCompactTimelinePayload(options.timeline, {
    attempt: options.attempt,
    endedAt: Date.now(),
    maxAttempts: options.maxAttempts,
    reason: compactFailureReasonFromError(options.error),
    replace: true,
    status,
  });

  try {
    await this.persistCompactTimeline(payload, options.traceContext);
    const event = this.createEvent(SessionEventType.CompactFailed, payload, options.traceContext);
    await this.appendEvent(event, options.traceContext);
    options.events.push(event);
  } catch (timelineError) {
    this.logger?.warn("Compact timeline failure state could not be persisted", {
      ...traceContextToLogContext(options.traceContext),
      errorMessage: timelineError instanceof Error ? timelineError.message : String(timelineError),
      event: "compact.timeline.persist_failed",
      module: "core.runtime",
      status: "failed",
    });
  }
}

export async function recoverInterruptedCompactTimelines(
  this: AgentRuntimeInternal,
  messages: MessageWithParts[],
  traceContext: TraceContext,
): Promise<number> {
  if (!this.sessionStore) return 0;

  const boundaryByOperationId = new Map<string, CompactBoundaryPayload>();
  // The admitted command identity is stored on the context_compaction timeline part, not on the
  // compaction part being recovered. Keep it by operation id so the rewritten timeline does not
  // lose the evidence that the queued input was consumed.
  const sourceCommandIdByOperationId = new Map<string, string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (
        part.type === "timeline" &&
        part.timelineType === "context_compaction" &&
        part.operationId &&
        part.sourceCommandId
      ) {
        sourceCommandIdByOperationId.set(part.operationId, part.sourceCommandId);
        continue;
      }
      if (part.type !== "compaction" || !part.operationId || !part.compactBoundary) continue;
      boundaryByOperationId.set(part.operationId, part.compactBoundary);
    }
  }

  let recovered = 0;
  for (const message of messages) {
    for (const part of message.parts) {
      if (
        part.type !== "compaction" ||
        !isRecoverableRunningCompactTimelineStatus(part.timelineStatus) ||
        !part.operationId
      ) {
        continue;
      }

      const boundary = boundaryByOperationId.get(part.operationId);
      const sourceCommandId = sourceCommandIdByOperationId.get(part.operationId);
      const status = boundary ? CompactTimelineStatus.Completed : CompactTimelineStatus.Interrupted;
      const timeline: CompactTimelineContext = {
        operationId: part.operationId,
        messageId: part.messageID,
        partId: part.id,
        trigger: part.trigger ?? CompactTrigger.Manual,
        phase:
          part.phase ??
          boundary?.phase ??
          defaultCompactPhaseForTrigger(part.trigger ?? CompactTrigger.Manual),
        compactReason:
          part.compactReason ??
          boundary?.compactReason ??
          defaultCompactReasonForTrigger(part.trigger ?? CompactTrigger.Manual),
        ...(sourceCommandId ? { sourceCommandId } : {}),
        startedAt: part.time?.start ?? message.info.time.created,
        preCompactTokenCount: part.preCompactTokenCount,
      };
      const payload = this.buildCompactTimelinePayload(timeline, {
        attempt: part.attempt,
        boundaryId: boundary?.boundaryId,
        endedAt: Date.now(),
        maxAttempts: part.maxAttempts,
        postCompactTokenCount: boundary?.postCompactTokenCount,
        replace: true,
        status,
        summaryMessageId: boundary?.summaryMessageIds[0],
        tailStartMessageId: boundary?.lastSummarizedMessageId,
        truePostCompactTokenCount: boundary?.truePostCompactTokenCount,
      });
      await this.persistCompactTimeline(payload, traceContext);
      Object.assign(part, {
        timelineStatus: payload.status,
        phase: payload.phase,
        compactReason: payload.compactReason,
        replace: payload.replace,
        attempt: payload.attempt,
        maxAttempts: payload.maxAttempts,
        boundaryId: payload.boundaryId,
        summaryMessageId: payload.summaryMessageId,
        tail_start_id: payload.tailStartMessageId,
        postCompactTokenCount: payload.postCompactTokenCount,
        truePostCompactTokenCount: payload.truePostCompactTokenCount,
        time: {
          start: payload.startedAt,
          end: payload.endedAt,
        },
      });
      recovered += 1;
    }
  }

  return recovered;
}

function isRecoverableRunningCompactTimelineStatus(
  status: CompactTimelineStatus | undefined,
): boolean {
  // Automatic compact retry They will take the same timeline to be permanent retrying;
  // The process is retry When the interval is out, resume It must be taken and started It is equally coated interrupted/completed.
  return status === CompactTimelineStatus.Started || status === CompactTimelineStatus.Retrying;
}

export { persistCompactSummary } from "./compact-summary-persistence.js";
