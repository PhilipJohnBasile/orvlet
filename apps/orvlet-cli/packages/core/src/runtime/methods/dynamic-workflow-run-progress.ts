import {
  SessionEventType,
  type DynamicWorkflowRunProgressPayload,
  type TraceContext,
} from "../deps.js";
import {
  formatWorkflowEscalationNotification,
  formatWorkflowStallNotification,
} from "../../runtime-task/notification.js";
import type { AgentRuntimeInternal } from "../internal.js";

/**
 * Attach progress to one workflow run's **parent session** (the run itself has no session).
 *
 * This is an **extra round**: at the time the run occurs, the parent session may be running a round when the event arrives, or may be completely idle.
 * Both must land somewhere, and this link is supported by both —
 * BackgroundTask* is the one that goes (core’s internal
 * tool executor of emitEvent). The dwf event source bootstraps the run service; that layer cannot be
 * AgentRuntimeInternal, so this is a public approach; the same precedent is {@link recordTargetChanged}.
 *
 * Intentionally uses `rootTraceContext`, not the current round trace: turnId. Therefore, the event does not belong to any round.
 * Cold recovery merges will take memory events with turnId ("unfinished round") back into the queue, but a run event
 * belongs to a run, not a round — otherwise it would appear at the end
 * of a completed round of dialogue after a cold recovery.
 */
export async function recordDynamicWorkflowRunProgress(
  this: AgentRuntimeInternal,
  input: DynamicWorkflowRunProgressPayload & { traceContext?: TraceContext },
): Promise<void> {
  const { traceContext: provided, ...payload } = input;
  const traceContext = provided ?? this.rootTraceContext;
  await this.appendEvent(
    this.createEvent(
      SessionEventType.DynamicWorkflowRunProgress,
      payload satisfies DynamicWorkflowRunProgressPayload,
      traceContext,
    ),
    traceContext,
  );
  notifyEscalationRaised.call(this, payload, traceContext);
  notifyRunStalled.call(this, payload, traceContext);
}

/** Run-class stall event type (engine `RunEvent.type`). */
const RUN_STALLED_EVENT_TYPE = "run-stalled";

/**
 * `run-stalled` → a model-visible run notification. Same level as {@link notifyEscalationRaised}, with the same three
 * rules below for each event (a driver-side stall is emitted only once, and after success it is re-armed until the next one is made);
 * do not throw; never leave an exception — if the payload shape doesn’t
 * match, skip and write a log.
 */
function notifyRunStalled(
  this: AgentRuntimeInternal,
  payload: DynamicWorkflowRunProgressPayload,
  traceContext: TraceContext,
): void {
  if (payload.eventType !== RUN_STALLED_EVENT_TYPE) return;
  const sinceMs = payload.payload.sinceMs;
  if (typeof sinceMs !== "number" || !Number.isFinite(sinceMs) || sinceMs < 0) {
    this.logger?.warn?.("Dynamic workflow stall notification skipped: malformed payload", {
      event: "dynamic_workflow.stall.notification_skipped",
      module: "core.runtime",
      runId: payload.runId,
      sequence: payload.sequence,
    });
    return;
  }
  const runLabel = this.runtimeTaskRegistry.get(payload.runId)?.description ?? payload.runId;
  const reason = stringField(payload.payload, "reason");
  const capValue = payload.payload.cap;
  const cap =
    typeof capValue === "number" && Number.isFinite(capValue) && capValue >= 0
      ? Math.floor(capValue)
      : undefined;
  this.enqueueBackgroundTaskNotification({
    originMeta: {
      backgroundSource: "workflow",
      title: runLabel,
      workId: payload.runId,
      workflowNotification: {
        kind: "stall",
        sinceMs: Math.floor(sinceMs),
        ...(reason === undefined ? {} : { reason: reason.slice(0, 64) }),
        ...(cap === undefined ? {} : { cap }),
      },
    },
    taskId: payload.runId,
    text: formatWorkflowStallNotification({
      runLabel,
      runId: payload.runId,
      sinceMs,
      ...(reason === undefined ? {} : { reason }),
      ...(cap === undefined ? {} : { cap }),
    }),
    traceContext,
  });
}

/** Type of escalation-raised event (engine `RunEvent.type`, carried by progress `eventType`). */
const ESCALATION_RAISED_EVENT_TYPE = "escalation-raised";

/**
 * `escalation-raised` → a model-visible run notification.
 *
 * Why this layer instead of opening a new port: progress already sends every RunEvent through this port; this is the **only** place
 * that sees both run events and AgentRuntime. Adding another port would only let the same fact travel two routes.
 *
 * Three rules:
 *   - **each raised is only a notification**, not re-enrolled, not scheduled. If notification is removed (stale branch / shutdown),
 *     the query below is authoritative — GetWorkflowRun’s pendingQuestions,
 *     not re-examined.
 *   - **`escalation-resolved` no notification**: The answer comes from the master agent itself, and the rejection is already the result of that tool call.
 *   - **Never leave exceptions**: this is an observation, and run truth is
 *     the journal. If the payload shape doesn’t match, skip and write a
 *     log —
 *     it crossed port boundaries and was cut off at a boundary, and defensive reading was the treatment it deserved.
 */
function notifyEscalationRaised(
  this: AgentRuntimeInternal,
  payload: DynamicWorkflowRunProgressPayload,
  traceContext: TraceContext,
): void {
  if (payload.eventType !== ESCALATION_RAISED_EVENT_TYPE) return;

  const qid = stringField(payload.payload, "qid");
  const question = stringField(payload.payload, "question");
  if (qid === undefined || question === undefined) {
    this.logger?.warn?.("Dynamic workflow escalation notification skipped: malformed payload", {
      event: "dynamic_workflow.escalation.notification_skipped",
      module: "core.runtime",
      runId: payload.runId,
      sequence: payload.sequence,
    });
    return;
  }

  // Display name of the bottom chain with the final notification source: registry's purpose description (CreateWorkflow's name /
  // the script’s first origin) → runId. Do not check the port —
  // notifications are synchronized and this path does no I/O.
  const runLabel = this.runtimeTaskRegistry.get(payload.runId)?.description ?? payload.runId;
  const context = stringField(payload.payload, "context");
  // Anonymous actor has no actorName (the engine does not deliberately synthesize the bottom label; see RunEvent Note: this is where it falls
  // Structured ref `site@ordinal` — within a run it is only a certain
  // place; reading the phrase can also pass. Text and manifest
  // sharing the same underchain — each actor shows a different name in
  // the two places.
  const actor = stringField(payload.payload, "actorName") ?? actorRefLabel(payload.payload);
  // askedAt is epoch ms; it may be absent (stringField cannot read numbers, so just read defensively).
  const askedAt = payload.payload.askedAt;

  this.enqueueBackgroundTaskNotification({
    originMeta: {
      backgroundSource: "workflow",
      title: runLabel,
      // workId ≡ runId: the final notification for that run is the same display point, so the two notifications fall on the same background work.
      workId: payload.runId,
      // manifest payload (escalation branch distinction: GUI completed to "Subagent X has a question",
      // This is the full text of the issue. At the launch side, there are limits (question/context ≤4000, synchronous shared schema).
      workflowNotification: {
        kind: "escalation",
        qid,
        actor,
        question: question.slice(0, WORKFLOW_ESCALATION_TEXT_MAX_CHARS),
        ...(context === undefined
          ? {}
          : { context: context.slice(0, WORKFLOW_ESCALATION_TEXT_MAX_CHARS) }),
        ...(typeof askedAt === "number" && Number.isFinite(askedAt) ? { askedAt } : {}),
      },
    },
    // taskId inherits from the run's branchGeneration (later used for notification fencing); the bottom is a quick query.
    taskId: payload.runId,
    text: formatWorkflowEscalationNotification({
      runLabel,
      runId: payload.runId,
      qid,
      actor,
      question,
      ...(context === undefined ? {} : { context }),
    }),
    traceContext,
  });
}

/** manifest The Holi question / context The world ( shared schema: ≤4000 The characters). */
const WORKFLOW_ESCALATION_TEXT_MAX_CHARS = 4_000;

/** `{siteId, ordinal}` → `site@ordinal`(The engine `refToString` It is not read, it is unknown, it is not read actor". */
function actorRefLabel(payload: Record<string, unknown>): string {
  const actor = payload.actor;
  if (typeof actor === "string") return actor;
  if (typeof actor !== "object" || actor === null) return "unknown actor";
  const siteId = stringField(actor as Record<string, unknown>, "siteId");
  const ordinal = (actor as Record<string, unknown>).ordinal;
  if (siteId === undefined || typeof ordinal !== "number") return "unknown actor";
  return `${siteId}@${ordinal}`;
}

function stringField(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
