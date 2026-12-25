import { createMessageId, traceContextToLogContext } from "../deps.js";
import type { TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { ActiveTurnSteeringState } from "../types.js";

export async function recordGoalStateChangeReminder(
  this: AgentRuntimeInternal,
  input: {
    text: string;
    traceContext?: TraceContext;
  },
): Promise<void> {
  const traceContext = input.traceContext ?? this.rootTraceContext;
  const activeTurn = this.activeTurn;
  if (
    activeTurn?.kind === "regular" &&
    activeTurn.goalStateChangeReminderDeferralOpen
  ) {
    // Stop will suspend the goal and again abort the running tool. Here, if history is written immediately,
    // the reminder will fall between tool_use and the cancelled tool_result, causing the next request to violate provider grammar.
    activeTurn.pendingGoalStateChangeReminder = { text: input.text };
    return;
  }
  await materializeGoalStateChangeReminder.call(this, input.text, traceContext);
}

export function openGoalStateChangeReminderDeferral(
  activeTurn: ActiveTurnSteeringState | undefined,
): void {
  if (activeTurn?.kind === "regular") {
    activeTurn.goalStateChangeReminderDeferralOpen = true;
  }
}

export async function closeGoalStateChangeReminderDeferral(
  this: AgentRuntimeInternal,
  activeTurn: ActiveTurnSteeringState | undefined,
  traceContext: TraceContext,
): Promise<void> {
  if (activeTurn?.kind !== "regular") return;

  // activeTurn will survive until terminal/accounting is all over, and it is no longer used.
  // Existence is determined by the pending property. It is closed in sync first; a later-arriving reminder will be discarded.
  activeTurn.goalStateChangeReminderDeferralOpen = false;
  const pending = activeTurn.pendingGoalStateChangeReminder;
  if (!pending) return;

  activeTurn.pendingGoalStateChangeReminder = undefined;
  try {
    await materializeGoalStateChangeReminder.call(this, pending.text, traceContext);
  } catch (error) {
    // The authoritative target is broken first; a persistent reminder failure cannot stop the Stop turn from emitting a terminal event.
    // It is unified, and the turn does not finally introduce retry, cursor, or an extra persistence state machine.
    this.logger?.warn("Failed to materialize pending goal state reminder", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "target.reminder.materialize.failed",
      module: "core.runtime",
      status: "failed",
    });
  }
}

async function materializeGoalStateChangeReminder(
  this: AgentRuntimeInternal,
  text: string,
  traceContext: TraceContext,
): Promise<void> {
  await this.ensureContextInitialized(traceContext);
  this.messageHistory.addAttachment("goal_state_change", text);
  await this.persistSyntheticUserNoticeForSession({
    messageID: createMessageId(),
    sessionId: this.sessionId,
    source: "goal_state_change",
    text,
    traceContext,
    visibility: "model-only",
  });
}
