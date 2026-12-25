import { CoreErrorType, createModelUsageSummaryFromEvents } from "../deps.js";
import { createTurnFailureError, appendTurnOutcomeEvent } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { recordTurnUsageFact } from "./usage-observability.js";
import { runBudgetExceededScope } from "./run-budget.js";
import { startInterruptHooks } from "./hooks-model-switch.js";
import { persistQueueHold } from "./queue-recovery-state.js";
import type { TurnCommandFrame, TurnCommandContext } from "./turn-command-contracts.js";

export async function failRegularTurnCommand(
  this: AgentRuntimeInternal,
  context: TurnCommandContext,
  frame: TurnCommandFrame,
  error: unknown,
): Promise<never> {
  const {
    options,
    turnId,
    turnTraceContext,
    turnStartedAtMs,
    targetRunInputID,
    events,
    turnAbortSignal,
  } = context;
        frame.turnFailureHandled = true;
        const coreError = createTurnFailureError(error, turnAbortSignal, "Turn execution failed");
        const preserveQueueAutoDrainOnCancel =
          coreError.type === CoreErrorType.TurnCancelled &&
          this.activeForegroundExecution?.preserveQueueAutoDrainOnCancel === true;
        // A goal stopped at its budget keeps the tokens it used and ends budget-limited, so no
        // continuation starts (specs/model-cost-and-budgets.md "Goal budget").
        const goalBudgetStop = runBudgetExceededScope(coreError) === "goal";
        const finishedTarget = await this.finishTargetTurnAccounting({
          endedAtMs: Date.now(),
          inputID: targetRunInputID,
          startedTarget: frame.startedTarget,
          status:
            coreError.type === CoreErrorType.TurnCancelled
              ? "paused"
              : goalBudgetStop
                ? "budget_limited"
                : undefined,
          ...(goalBudgetStop
            ? { tokensUsedDelta: createModelUsageSummaryFromEvents(events)?.totalTokens ?? 0 }
            : {}),
          traceContext: turnTraceContext,
        });
        if (finishedTarget?.targetID === frame.startedTarget?.targetID) {
          frame.startedTarget = finishedTarget;
        }
        if (coreError.type === CoreErrorType.TurnCancelled) {
          await this.pauseActiveTargetForCancellation(turnTraceContext);
          if (frame.activeTurn) {
            await this.fallbackPendingGuidesToQueue({
              activeTurn: frame.activeTurn,
              events,
              reasonCode: "guide.turnInterrupted",
              traceContext: turnTraceContext,
            });
          }
        }
        // Normal TurnError Ended by Current turn, No cancellation already accepted of future input.
        // V4 TurnError Projects cut the team error-paused, runtime Synchronized closing within the line drain,
        // Keep the line input and wait for the user to continue.
        if (frame.activeTurn && coreError.type !== CoreErrorType.TurnCancelled) {
          const pendingInputs = (await this.rebuildProjection()).pendingSteerInputs;
          if (pendingInputs.length > 0) {
            this.queueAutoDrain = false;
            this.queueExternalDrainActive = false;
            await persistQueueHold(this, { held: true, reason: "error" });
          }
        } else if (
          frame.activeTurn &&
          coreError.type === CoreErrorType.TurnCancelled &&
          !preserveQueueAutoDrainOnCancel
        ) {
          if (frame.activeTurn.pendingInputs.length > 0) {
            // runtime Licensed position and projection synchronization: projection in TurnComplete(cancelled)+queue>0 The time to
            // queue.autoDrain put it false (held), runtime of drain The door must also turn
            // otherwise held New in the period turn They will continue to join the team drain Fall and break down with the projection.
            this.queueAutoDrain = false;
            this.queueExternalDrainActive = false;
          }
          // Only the user's Stop is a durable hold: a shutdown cancels this turn too, and must leave
          // the queue free to drain after a reconnect (specs/session-auto-reconnect.md, row 2555).
          if (!this.queueAutoDrain && this.activeForegroundExecution?.stopOrigin === "user") {
            await persistQueueHold(this, { held: true, reason: "stopped" });
          }
        }

        // background wake Maybe in loopState cancelled before the start; it is still to be retained dequeue The result facts.
        const backgroundSubagentResultConsumed =
          options?.backgroundSubagentResultConsumed === true ||
          frame.loopState?.backgroundSubagentResultConsumed === true;
        const workflowResultConsumed =
          options?.workflowResultConsumed === true || frame.loopState?.workflowResultConsumed === true;
        await appendTurnOutcomeEvent(this, {
          coreError,
          events,
          durationMs: Date.now() - frame.turnMachine.state.startedAt.getTime(),
          turnPhase: frame.turnMachine.state.phase,
          inputId: options?.inputId,
          traceContext: turnTraceContext,
          fallbackMessage: "Turn execution failed",
          logEvent: "turn.failed",
          logLabel: "Turn",
          preserveQueueAutoDrainOnCancel,
          backgroundSubagentResultConsumed,
          workflowResultConsumed,
          historyRoundCount: frame.loopState?.historyRoundCount,
        });
        await recordTurnUsageFact(this, {
          completedAt: Date.now(),
          error: coreError,
          events,
          startedAt: turnStartedAtMs,
          status: coreError.type === CoreErrorType.TurnCancelled ? "cancelled" : "error",
          traceContext: turnTraceContext,
          turnId,
          userMessageId: frame.userMessageId,
        });
        // The user stopped the turn (not Orvlet itself): Interrupt hooks observe it, not awaited.
        if (
          coreError.type === CoreErrorType.TurnCancelled &&
          turnAbortSignal.aborted &&
          this.activeForegroundExecution?.stopOrigin !== "system"
        ) {
          startInterruptHooks(this, {
            trigger: preserveQueueAutoDrainOnCancel ? "send_now" : "stop",
            phase: frame.turnPhase,
            traceContext: turnTraceContext,
          });
        }
        throw coreError;
}
