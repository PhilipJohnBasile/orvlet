import { applyHeldQueueDisposition, resumeQueueAfterInputAdmission } from "./held-queue.js";
// The goal/compact command group: compact / sendGoalCommand / pauseGoal / resumeGoal.
// This entry is migrated from the old server-operations compactSession/goalSession/continueGoalAfterChange,
// Decision-making logic (compact goes to Weight / active turn barrier / goal direct-drive core, without the old protocol op).
//
// Imagining the route with the old protocol (security baseline):
// - compactSession (server-operations.ts:1805)→ compact
// - goalSession action:"set"(:1919, with repeated set and accumulated replacement) → sendGoalCommand
// - goalSession action:"resume"(:1980)→ resumeGoal
// - continueGoalAfterChange / runGoalContinuationInBackground (:2204-2269) → private shared functions within the group
import { parseGoalBudgetFlags } from "@orvlet/shared/model-cost";
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { SteerTurnOptions, SubmitPromptOptions } from "../../../app/types.js";
import { runWithSessionResidencyFinalization } from "../../../orvlet-protocol/session-residency.js";
import { inputIntentMetadata } from "../input-intent.js";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";
import {
  enqueueDeferredInputForBusyWork,
  resolveSubmittedExecutionState,
  V4InputAdmissionRejectedError,
} from "./session-flow.js";
import { compact } from "./manual-compact-handlers.js";
import { V4GoalCompactRejectedError } from "./goal-compact-errors.js";
export { startManualCompact } from "./manual-compact-handlers.js";
export { V4GoalCompactRejectedError } from "./goal-compact-errors.js";

/**
 * sendGoalCommand: set up/update goal (previous goalSession action:"set").
 *
 * barrier The Old Convention (Old Convention) + v4 The team is completed:
 * 1. active turn → In the team sendGoalCommand: /goal It is a target state, not a normal prompt;
 *    It cannot be changed directly target, But it cannot be abandoned. The queue item must retain the command identity, etc ready the border implementation.
 * 2. duplicate set and accumulate replace Key limitation: In the input box `/goal The New Goals` is user
 *    New objectives are clearly submitted; continues to demand when the objectives are already replace It will make users think the target has changed but the database remains
 *    The old goal. read here target The difference can be processed by the replacement route (the difference is reflected only in the radio) reason).
 */
async function sendGoalCommand(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["sendGoalCommand"];
  const record = requireRecord(host, envelope.sessionId);
  const objective = payload.text.trim();
  if (objective.length === 0) {
    throw new V4GoalCompactRejectedError("emptyObjective", "Usage: /goal <objective>");
  }
  const submittedExecutionState = resolveSubmittedExecutionState(record, payload);
  if (submittedExecutionState.planEnabled) {
    throw new V4GoalCompactRejectedError(
      "guard.planGoalMutuallyExclusive",
      "Plan and Goal cannot be active at the same time.",
    );
  }
  const submissionIntent = (options: Parameters<typeof inputIntentMetadata>[1]) =>
    inputIntentMetadata(envelope, { ...options, ...submittedExecutionState });
  const routingMode = host.getInputRoutingMode?.(record.app.sessionId) ?? null;
  if (record.activeAbortController || routingMode === "enqueue" || routingMode === "guide") {
    // /goal It is the target control command active turn It cannot be written directly target;
    // Product Requirements running/compacting/goal verifier can enter the team. busy projection Possible
    // earlier than controller Registered and consumed at the same time inputRouting; commandKind maintain control of the order identity,
    // After consumption sendGoalCommand, Not normal user prompt.
    const queuedText = goalCommandQueueText(payload.displayText, objective);
    if (
      await enqueueDeferredInputForBusyWork(record, queuedText, {
        commandKind: "sendGoalCommand",
        inputId: envelope.commandId,
        queryId: envelope.commandId as SteerTurnOptions["queryId"],
        intent: submissionIntent({ requestedDelivery: "queue", text: objective }),
      })
    ) {
      return undefined;
    }
    const queued = await record.app.steerTurn(queuedText, {
      commandKind: "sendGoalCommand",
      inputId: envelope.commandId,
      queryId: envelope.commandId as SteerTurnOptions["queryId"],
      intent: submissionIntent({ requestedDelivery: "queue", text: objective }),
    });
    if (queued.kind === "rejected") {
      throw new V4InputAdmissionRejectedError(
        queued.reason === "input_too_large"
          ? "proto.payloadTooLarge"
          : queued.reason === "empty_input"
            ? "proto.invalidPayload"
            : "fault.command.inputRejected",
        `goal input queue rejected: ${queued.reason}`,
      );
    }
    return undefined;
  }
  await applyGoalCommand(host, record, {
    displayText: goalCommandQueueText(payload.displayText, objective),
    heldQueueDisposition: payload.heldQueueDisposition,
    expectedHeldQueueItemIds: payload.expectedHeldQueueItemIds,
    inputId: envelope.commandId,
    objective,
    intent: submissionIntent({ requestedDelivery: "startNow", text: objective }),
  });
  return undefined;
}

export async function applyGoalCommand(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  params: {
    displayText?: string;
    heldQueueDisposition?: "clearQueueAndSend" | "keepQueueAndSend" | "resumeQueueAndSend";
    expectedHeldQueueItemIds?: readonly string[];
    inputId: string;
    objective: string;
    foregroundPromotionLeaseId?: string;
    intent?: SteerTurnOptions["intent"];
  },
): Promise<void> {
  // Leading budget flags (specs/model-cost-and-budgets.md "Goal budget"); rejected before any
  // queue or goal state changes.
  const budget = parseGoalBudgetFlags(params.objective);
  if (!budget.ok) {
    throw new V4GoalCompactRejectedError("invalidGoalBudget", budget.message);
  }
  // held choice The judgment (with sendText; sendGoalCommand).
  await applyHeldQueueDisposition(
    host,
    record,
    params.heldQueueDisposition,
    params.expectedHeldQueueItemIds,
  );
  const replacesExistingGoal = Boolean(await record.app.readTarget());
  // Goal The submission has also been frozen in the state of execution; first closed this clearly cancelled Plan, not old Runtime The state stops running.
  if (params.intent?.planEnabled !== undefined) {
    if (params.intent.planEnabled)
      throw new V4GoalCompactRejectedError(
        "guard.planGoalMutuallyExclusive",
        "Plan and Goal cannot be active at the same time.",
      );
    await record.app.runtime.setExecutionState(
      { mode: params.intent.mode, planEnabled: false },
      record.traceContext,
    );
  }
  await record.app.setTarget({
    ...(params.displayText ? { displayText: params.displayText } : {}),
    objective: budget.objective,
    status: "active",
    tokenBudget: budget.tokenBudget ?? null,
    costBudgetUsd: budget.costBudgetUsd ?? null,
    ...(params.intent ? { intent: params.intent } : {}),
  });
  await continueGoalAfterChange(host, record, {
    foregroundPromotionLeaseId: params.foregroundPromotionLeaseId,
    inputId: params.inputId,
    intent: params.intent,
    reason: replacesExistingGoal ? "goal_replaced" : "goal_set",
  });
  if (params.heldQueueDisposition === "resumeQueueAndSend") {
    await resumeQueueAfterInputAdmission(host, record);
  }
}

export function parseGoalObjectiveFromCommandText(text: string): string {
  const trimmed = text.trim();
  const match = /^\/(?:goal|target)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return trimmed;
  const args = match[1]?.trim() ?? "";
  return args.replace(/^replace\s+/i, "").trim();
}

function goalCommandQueueText(displayText: string | undefined, objective: string): string {
  const trimmed = displayText?.trim();
  return trimmed ? trimmed : `/goal ${objective}`;
}

/**
 * pauseGoal: Independence target Control, not reuse stop of queue hold/disposition.
 * previous V4 only stop, Caused no active controller It is not possible to stop the goal, but it is also possible to UI cannot
 * Distinguishes active goals from concluded turns.
 */
async function pauseGoal(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const target = await record.app.readTarget();
  if (!target || target.status !== "active") {
    return undefined;
  }

  const activeController = record.activeAbortController;
  const paused = await record.app.updateTargetStatus("paused");
  if (!paused) return undefined;

  activeController?.abort(new Error("v4 goal paused"));
  await host.afterLegacyStateMutation?.(record, "goal_paused");
  return undefined;
}

/**
 * resumeGoal: paused → active (stopPausesActiveGoalTarget The reverse operation).
 * none target → Return to the Old Convention (Return to Old Convention) "No goal to resume." Not to change and not to make mistakes.)
 */
async function resumeGoal(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  if (record.activeAbortController) {
    // same sendGoalCommand: resume The Old goalSession of the pause Rejection and rejection in operation.
    throw new V4GoalCompactRejectedError(
      "activeTurn",
      "Cannot manage goals while a prompt is running",
    );
  }
  // Only jumping over continues to remain active Goal + Plan; Check before the goal is restored, not to write first and refuse again.
  const planEnabled = record.app.runtime?.getPlanEnabled?.() ?? record.app.getMode?.() === "plan";
  if (planEnabled && (await record.app.readTarget())) {
    throw new V4GoalCompactRejectedError(
      "guard.planGoalMutuallyExclusive",
      "Plan and Goal cannot be active at the same time.",
    );
  }
  const target = await record.app.updateTargetStatus("active");
  if (!target) {
    host.logger?.info?.("v4 resumeGoal without target, noop", {
      commandId: envelope.commandId,
      sessionId: record.app.sessionId,
    });
    return undefined;
  }
  await continueGoalAfterChange(host, record, {
    inputId: envelope.commandId,
    reason: "goal_resumed",
    ...(envelope.turnOrigin === "remote-bridge" ? { turnOrigin: "remote-bridge" as const } : {}),
  });
  return undefined;
}

/**
 * goal Changes in the Old (Old) continueGoalAfterChange to transfer, set/resume The two places are shared:
 * plan Models or already active turn Time not continuing to run (only down the warehouse target, the user continues to advance);
 * Otherwise, the model is checked → The Lock → The Background continueActiveTarget.
 */
async function continueGoalAfterChange(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  params: {
    foregroundPromotionLeaseId?: string;
    inputId: string;
    intent?: SteerTurnOptions["intent"];
    reason: string;
    /** A command from a remote connection continues the goal as a remote-bridge turn (row #3453). */
    turnOrigin?: "remote-bridge";
  },
): Promise<void> {
  const isPlanMode = record.app.runtime?.getPlanEnabled?.() ?? record.app.getMode?.() === "plan";
  // continueActiveTarget is App The mandatory ability; whether to continue depends only on the current model and whether it is active turn.
  const canContinue = !isPlanMode && !record.activeAbortController;
  if (canContinue) {
    await host.ensureModelReady?.(record);
    const abortController = new AbortController();
    record.activeAbortController = abortController;
    void runWithSessionResidencyFinalization(record, () =>
      runGoalContinuationInBackground(host, record, {
        abortController,
        foregroundPromotionLeaseId: params.foregroundPromotionLeaseId,
        inputId: params.inputId,
        intent: params.intent,
        ...(params.turnOrigin ? { turnOrigin: params.turnOrigin } : {}),
      }),
    ).catch(() => {
      // The Background goal continuation The failure of the incident is recorded by the downstream of the incident; the bottom of the defense unhandled rejection.
    });
  }
  // The old contract route immediately after the continuation of running afterStateMutation(goal_set/goal_replaced/goal_resumed)
  // → the equivalent price of the coat; v4 Projects TargetChanged The event is natural.
  await host.afterLegacyStateMutation?.(record, params.reason);
}

async function runGoalContinuationInBackground(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  params: {
    abortController: AbortController;
    foregroundPromotionLeaseId?: string;
    inputId: string;
    intent?: SteerTurnOptions["intent"];
    turnOrigin?: "remote-bridge";
  },
): Promise<void> {
  let mutationReason = "goal_continuation_completed";
  try {
    await record.app.continueActiveTarget?.({
      abortSignal: params.abortController.signal,
      inputId: params.inputId,
      intent: params.intent,
      ...(params.turnOrigin ? { turnOrigin: params.turnOrigin } : {}),
      queryId: params.inputId as SubmitPromptOptions["queryId"],
    });
  } catch {
    mutationReason = "goal_continuation_failed";
  } finally {
    if (params.foregroundPromotionLeaseId) {
      record.app.runtime.releaseForegroundPromotionLease(params.foregroundPromotionLeaseId);
    }
    if (record.activeAbortController === params.abortController) {
      // The continuation should be released immediately after the end of the running; radio is only a follow-up action,
      // If you continue to lock, continuously /goal You will be misunderstood as active turn.
      record.activeAbortController = undefined;
    }
  }
  await host.afterLegacyStateMutation?.(record, mutationReason);
}

export const goalCompactHandlers = { compact, pauseGoal, resumeGoal, sendGoalCommand };
