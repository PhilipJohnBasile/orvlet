import { beginRepositoryToolEpisode } from "../../tool/repository-episode.js";
import { admitHybridRoutedTurn } from "../hybrid-routing.js";
import { clearSkillActivations } from "../skill-effects.js";
import { scheduleTurnBrief } from "../turn-briefs/generation.js";
import { beginTurnToolStepBudget } from "../tool-step-budget.js";
import {
  SessionEventType,
  createModelUsageSummaryFromEvents,
  traceContextToLogContext,
  type MessageId,
} from "../deps.js";
import type { TurnResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { runRegularTurnLoop } from "./turn-loop.js";
import { maybeStartDeferredSessionTitleGeneration } from "./session-title.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import { finishOutputTokenRecovery } from "./turn-output-token-continuation.js";
import { recordTurnUsageFact } from "./usage-observability.js";
import { persistStableForkCompletionBoundary } from "./stable-fork-boundary.js";
import { closeGoalStateChangeReminderDeferral, openGoalStateChangeReminderDeferral } from "./goal-state-reminder.js";
import { scheduleProjectMemoryExtraction } from "../helpers/project-memory-extraction.js";
import { appendBrowserTurnScreenshot } from "./browser-turn-screenshot.js";
import { scheduleShellCheckpoint } from "./turn-shell-checkpoint.js";
import { applySubmissionExecutionState, createTurnModel } from "./turn-model.js";
import { readTurnAlwaysInstructions } from "./always-instructions.js";
import { ESTIMATED_TOKEN_CHAR_DIVISOR } from "@orvlet/shared";
import { recordUsageAttributions } from "./usage-attribution.js";
import { admitTaskRoutingTurn } from "../task-routing.js";
import { admitPredictiveFirstTurn, recordPredictiveFirstTurnOutcome } from "../predictive-routing.js";
import { admitAutoRoutedTurn } from "../auto-routing.js";
import { admitFinishedWorkRoutedTurn } from "../finished-work-routing.js";
import { recordFinishedWorkTurn } from "../finished-work-recording.js";
import { getActiveTurnOutput } from "../runOutput.js";
import type { TurnCommandFrame, TurnCommandContext } from "./turn-command-contracts.js";

export async function runAndCompleteRegularTurn(
  this: AgentRuntimeInternal,
  context: TurnCommandContext,
  frame: TurnCommandFrame,
  admittedModel: ReturnType<typeof createTurnModel> | undefined,
  submissionModel: Awaited<ReturnType<typeof applySubmissionExecutionState>>,
  userMessageId: MessageId,
): Promise<TurnResult> {
  const {
    input,
    options,
    admittedOutputStyle,
    turnId,
    displayInput,
    turnTraceContext,
    traceId,
    turnStartedAtMs,
    targetRunInputID,
    events,
    turnAbortSignal,
    startTurnPhase,
    completeTurnPhase,
  } = context;
        this.messageHistory.setCacheMiss();
        const loopModel = submissionModel ?? admittedModel;
        if (!loopModel) {
          throw new Error("Turn model was not created before execution");
        }
        // Instructions applied every turn (specs/personalization.md): read once per user turn, for
        // the task's own runtime only (never subagents or workflow actors).
        const alwaysInstructions = await readTurnAlwaysInstructions(this);
        // Usage attribution facts (row 1750): the scheduled loop that started this turn and the
        // size of the always-applied instructions it carries.
        await recordUsageAttributions(this, turnTraceContext, [
          ...(options?.automationId?.trim()
            ? [{ kind: "loop" as const, name: options.automationId.trim(), key: String(turnId), startedAt: turnStartedAtMs }]
            : []),
          ...(alwaysInstructions
            ? [{
                kind: "always_on" as const,
                name: "always-instructions",
                key: String(turnId),
                startedAt: turnStartedAtMs,
                estimatedTokens: Math.ceil(alwaysInstructions.length / ESTIMATED_TOKEN_CHAR_DIVISOR),
              }]
            : []),
        ]);
        // Skills loaded in an earlier turn no longer remove tools or set an effort (row 1834).
        clearSkillActivations(this);
        beginRepositoryToolEpisode(this, this.executor, turnId, this.config.toolAllowlist);
        const effectiveOutputSchema = options?.outputSchema ?? options?.intent?.outputSchema;
        const loopState: RegularTurnLoopState = {
          activeTurn: frame.activeTurn,
          ...(options?.automationId ? { automationId: options.automationId } : {}),
          // specs/model-cost-and-budgets.md "Goal budget": checked after every main request.
          ...(frame.startedTarget ? { budgetTarget: frame.startedTarget } : {}),
          anomalyWarningsInjected: 0,
          backgroundSubagentResultConsumed: options?.backgroundSubagentResultConsumed === true,
          workflowResultConsumed: options?.workflowResultConsumed === true,
          currentUserMessageId: userMessageId,
          events,
          input,
          ...(effectiveOutputSchema ? { outputSchema: effectiveOutputSchema } : {}),
          ...(options?.turnOrigin ? { turnOrigin: options.turnOrigin } : {}),
          modelResponse: "",
          model: loopModel,
          ...(options?.modelExecution?.selectionScope === "execution"
            ? { modelSelectionScope: "execution" as const }
            : {}),
          ...(options?.modelExecution?.subagents && options.intent?.modelSelection
            ? {
                subagentModelOverride: {
                  selection: options.intent.modelSelection,
                  requestDependencies: options.modelExecution.requestDependencies,
                  background: options.modelExecution.subagents.background,
                },
              }
            : {}),
          // Row 1595 first-turn inputs: an explicit pick is one that differs from the selection
          // admitted with the task; echoing the current selection is not a manual pick.
          ...(options?.intent?.modelSelection &&
          (options.intent.modelSelection.providerId !== context.admittedSessionSelection?.providerId ||
            options.intent.modelSelection.modelId !== context.admittedSessionSelection?.modelId)
            ? { manualModelPick: true as const }
            : {}),
          ...(context.attachments?.length
            ? {
                inputAttachmentCounts: {
                  total: context.attachments.length,
                  images: context.attachments.filter((attachment) => attachment.type === "image").length,
                  pdfs: context.attachments.filter((attachment) => attachment.type === "pdf").length,
                },
              }
            : {}),
          modelStepCount: 0,
          toolStepBudget: beginTurnToolStepBudget(this),
          historyRoundCount: 0,
          reactiveCompactAttemptedInCurrentModelStep: false,
          repeatedToolCallSignature: undefined,
          repeatedToolCallStreakCount: 0,
          stopHookContinuationCount: 0,
          streamRecoveryRetryCount: 0,
          tokenCount: 0,
          toolCallCount: 0,
          turnRequestState: {
            // Turn Loan only once canonical Members gathered, and then made clear commit to advance; entry itself
            // followed MessageHistory I can’t make a deal.
            entries: [...this.messageHistory.borrowReadOnlyRuntimeEntries()],
            outputTokenContinuationCount: 0,
          },
          toolDisallowlist: options?.toolDisallowlist,
          ...(options?.subagentDelegation ? { subagentDelegation: options.subagentDelegation } : {}),
          traceId,
          turnAbortSignal,
          turnId,
          turnMachine: frame.turnMachine,
          turnOutputStyle: admittedOutputStyle,
          ...(alwaysInstructions ? { turnAlwaysInstructions: alwaysInstructions } : {}),
          turnTraceContext,
          userMessageId,
        };

        frame.loopState = loopState;

        this.autoRoutingDecision = undefined;
        if (!await admitHybridRoutedTurn(this, loopState)) {
          // Lead turns and the worker/editor model (specs/model-routing-and-review-loops.md).
          await admitTaskRoutingTurn(this, loopState);
          // Live predictive routing (row 1595): new tasks only, off unless the user turned it on.
          await admitPredictiveFirstTurn(this, loopState);
          // Automatic routing by task difficulty (row 2565): per user turn, when the user turned it on.
          await admitAutoRoutedTurn(this, loopState);
          // Finished-work routing (row 2759): the best measured route for this task kind, when no explicit mode applies.
          await admitFinishedWorkRoutedTurn(this, loopState);
        }
        openGoalStateChangeReminderDeferral(frame.activeTurn);
        const phaseStartedAt = startTurnPhase("regular_turn_loop");
        try {
          await runRegularTurnLoop.call(this, loopState);
          completeTurnPhase("regular_turn_loop", phaseStartedAt);
        } catch (error) {
          // Outcome history (row 1595): a first turn that ends by throwing is a failed outcome
          // for the model the stored predictive receipt chose. Recording never masks the error.
          await recordFinishedWorkTurn(this, { toolCalls: loopState.toolCallCount, tokens: loopState.tokenCount });
          await recordPredictiveFirstTurnOutcome(this, {
            outcome: "failed",
            latencyMs: Date.now() - frame.turnMachine.state.startedAt.getTime(),
          });
          throw error;
        } finally {
          finishOutputTokenRecovery(loopState.turnRequestState);
          await closeGoalStateChangeReminderDeferral.call(this, frame.activeTurn, turnTraceContext);
        }
        frame.turnMachine = loopState.turnMachine;

        const turnUsage = createModelUsageSummaryFromEvents(events);
        // goal usage/active-run First fix, then fix exact goal/verifier boundary; Only the two
        // It is permanent, TurnComplete can be given projection/UI Open to the end assistant fork.
        await this.accountTargetTurnCompletion({
          inputID: targetRunInputID,
          startedAtMs: turnStartedAtMs,
          startedTarget: frame.startedTarget,
          traceContext: turnTraceContext,
          usage: turnUsage,
        });
        if (loopState.stableProductStartMessageId && loopState.stableBoundaryAssistantMessageId) {
          await persistStableForkCompletionBoundary(this, {
            boundaryMessageId: loopState.stableBoundaryAssistantMessageId,
            startMessageId: loopState.stableProductStartMessageId,
            historyRoundCount: loopState.historyRoundCount,
            traceContext: turnTraceContext,
          });
        }
        if (loopState.stableBoundaryAssistantMessageId) {
          await appendBrowserTurnScreenshot(
            this,
            loopState,
            loopState.stableBoundaryAssistantMessageId,
          );
        }
        const activeTurnOutput = getActiveTurnOutput(this);
        const submittedOutput =
          activeTurnOutput?.turnId === String(turnId) && activeTurnOutput.hasOutput
            ? activeTurnOutput.output
            : undefined;
        const completeEvent = this.createEvent(
          SessionEventType.TurnComplete,
          {
            response: loopState.modelResponse,
            tokenCount: loopState.tokenCount,
            usage: turnUsage,
            toolCallCount: loopState.toolCallCount,
            historyRoundCount: loopState.historyRoundCount,
            duration: Date.now() - frame.turnMachine.state.startedAt.getTime(),
            resultType: "success",
            ...(loopState.backgroundSubagentResultConsumed
              ? { backgroundSubagentResultConsumed: true }
              : {}),
            ...(loopState.workflowResultConsumed ? { workflowResultConsumed: true } : {}),
            ...(activeTurnOutput?.turnId === String(turnId) && activeTurnOutput.hasOutput
              ? { output: submittedOutput }
              : {}),
            cacheStats: this.messageHistory.getCacheStats(),
            inputId: options?.inputId,
          },
          turnTraceContext,
        );
        await this.appendEvent(completeEvent, turnTraceContext);
        events.push(completeEvent);
        await recordTurnUsageFact(this, {
          completedAt: Date.now(),
          events,
          startedAt: turnStartedAtMs,
          status: "completed",
          traceContext: turnTraceContext,
          turnId,
          userMessageId,
        });
        // Outcome history (row 1595): a completed first turn is an ok outcome for the model the
        // stored predictive receipt chose; with the setting off nothing is recorded.
        await recordFinishedWorkTurn(this, { toolCalls: loopState.toolCallCount, tokens: loopState.tokenCount });
        await recordPredictiveFirstTurnOutcome(this, {
          outcome: "ok",
          latencyMs: Date.now() - frame.turnMachine.state.startedAt.getTime(),
        });
        if (frame.shouldRetryTitleGenerationAfterTurn && userMessageId) {
          // Updated before request provider runtime headers The model
          // If the Lord turn Before the title is generated, it will first occupy the identity update window, leading to the real user message failing.
          maybeStartDeferredSessionTitleGeneration.call(
            this,
            displayInput,
            userMessageId,
            turnTraceContext,
          );
        }
        this.turnNumber++;
        scheduleShellCheckpoint(this, turnTraceContext, loopState.stableProductStartMessageId ?? userMessageId, events);
        if (loopState.stableProductStartMessageId && loopState.stableBoundaryAssistantMessageId) {
          scheduleTurnBrief(this, [loopState.stableProductStartMessageId, loopState.stableBoundaryAssistantMessageId], turnTraceContext, loopState.automationId ? {
            budget: loopState.automationBudget, startedAt: loopState.budgetWindowStartedAt ?? turnStartedAtMs,
            mainTokens: loopState.tokenCount, mainCostUsd: loopState.turnCostUsd,
          } : undefined);
        }

        const projection = await this.rebuildProjection();
        this.logger?.info("Turn completed", {
          ...traceContextToLogContext(turnTraceContext),
          durationMs: Date.now() - frame.turnMachine.state.startedAt.getTime(),
          event: "turn.completed",
          module: "core.runtime",
          status: "completed",
          toolCallCount: loopState.toolCallCount,
        });
        // One-round implementation strategy only prevents this success Turn Background removal, not modified Session Memory The configuration.
        if (options?.modelExecution?.memoryExtraction !== "skip") {
          scheduleProjectMemoryExtraction(this, {
            model: loopState.model,
            traceContext: turnTraceContext,
          });
        }

        const result: TurnResult = {
          response: loopState.modelResponse,
          turnId,
          traceId,
          usage: turnUsage,
          events,
          projection,
          ...(activeTurnOutput?.turnId === String(turnId) && activeTurnOutput.hasOutput
            ? { output: submittedOutput }
            : {}),
        };
        return result;
}
