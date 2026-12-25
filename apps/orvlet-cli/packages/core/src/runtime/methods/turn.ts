import { clearProjectInterview } from "../../project-interview/runtime.js";
import { captureTurnStartTree } from "../helpers/turn-shell-changes.js";
import { supersedeShellCheckpoint } from "./turn-shell-checkpoint.js";
import { settleTurnBriefs } from "../turn-briefs/settlement.js";
import { cancelTurnBriefs } from "../turn-briefs/generation.js";
import {
  CoreErrorType,
  createCoreError,
  createChildTraceContext,
  createQueryId,
  createTurnId,
  runWithContextAsync,
  traceContextToLogContext,
  TurnMachineImpl,
  type QueryId,
  type SessionEvent,
  type TurnState,
} from "../deps.js";
import {
  isReloadCommand,
  isResetCacheCommand,
  parseCompactCommand,
  parseHandoffFileCommand,
  parseRewindCommand,
  createTurnAbortScope,
  isTurnCancellationError,
} from "../helpers/index.js";
import type {
  ExecuteTurnOptions,
  TurnResult,
  ActiveTurnStartReservation,
} from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { createRuntimeCommandId, type PromptRuntimeCommand } from "../command-queue.js";
import { enqueueCancellableRuntimeCommand } from "./runtime-command-submit.js";
import { isPrivateShellComposerMessage } from "./composer-context.js";
import { executeExternalAgentTurnCommand } from "./external-agent-turn.js";
import { clearBrowserTurnState } from "../../repl/browser-turn-state.js";
import { parseWorkingFolderCommand } from "./working-folder.js";
import { parseDecideCommand } from "../../decision/decision.js";
import { parseClassifyCommand } from "../../decision/content-policy.js";
import type { TurnCommandFrame, TurnCommandContext } from "./turn-command-contracts.js";
import { prepareTurnCommand } from "./turn-command-preparation.js";
import { beginRegularTurnCommand } from "./turn-command-begin.js";
import { prepareTurnUserInput } from "./turn-command-input.js";
import { runAndCompleteRegularTurn } from "./turn-command-loop.js";
import { failRegularTurnCommand } from "./turn-command-failure.js";
import { clearActiveTurnOutput, outputRequestProblem } from "../runOutput.js";

export async function executeTurn(
  this: AgentRuntimeInternal,
  input: string,
  attachments?: TurnState["attachments"],
  options?: ExecuteTurnOptions,
): Promise<TurnResult> {
  // Closing the session closes admission before SessionEnd hooks run (specs/hooks.md): no turn
  // starts once shutdown began.
  if (this.shuttingDown) {
    throw createCoreError(
      CoreErrorType.InvalidStateTransition,
      "The session is closing; no new turn can start.",
    );
  }
  cancelTurnBriefs(this);
  return await enqueueCancellableRuntimeCommand<TurnResult, PromptRuntimeCommand>(this, {
    abortSignal: options?.abortSignal,
    createCommand: ({ reject, resolve }) => ({
      attachments,
      createdAt: new Date(),
      id: createRuntimeCommandId(),
      input,
      mode: "prompt",
      options,
      priority: "next",
      reject,
      resolve,
      traceContext: options?.traceContext ?? this.rootTraceContext,
    }),
  });
}

export async function executeTurnCommand(
  this: AgentRuntimeInternal,
  input: string,
  attachments?: TurnState["attachments"],
  options?: ExecuteTurnOptions,
  startReservation?: ActiveTurnStartReservation,
): Promise<TurnResult> {
  const effectiveOutputSchema = options?.outputSchema ?? options?.intent?.outputSchema;
  if (effectiveOutputSchema !== undefined) {
    const schemaProblem = outputRequestProblem(effectiveOutputSchema, input, attachments?.length ?? 0);
    if (schemaProblem) {
      if (startReservation) this.releaseTurnStart(startReservation.turnId);
      throw createCoreError(CoreErrorType.InvalidInput, schemaProblem, { recoverable: false });
    }
  }
  await settleTurnBriefs(this);
  supersedeShellCheckpoint(this);
  // An external agent carries out this task's turns (specs/external-agents.md). A private `!!`
  // command is never forwarded to it; it is refused locally below.
  if (
    this.externalAgent &&
    !isPrivateShellComposerMessage(options?.displayInput ?? input, attachments?.length ?? 0)
  ) {
    return executeExternalAgentTurnCommand.call(
      this,
      this.externalAgent,
      input,
      attachments,
      options,
      startReservation,
    );
  }
  // Normal Turn reads Session Selection/output style before initial completion,
  // What happens during initiation will cross the admission boundaries; incorrect effects have already begun the Turn.
  // Here, at any await the facts are frozen before this round; subsequent configuration changes only take effect on the next round.
  const admittedSessionSelection = this.getSessionModelSelection();
  const admittedModelSelection = options?.intent?.modelSelection ?? admittedSessionSelection;
  // The submission as it runs: a PreModelSwitch hook can take its model away (specs/hooks.md).
  const submissionIntent = options?.intent;
  const admittedOutputStyle = this.config.outputStyle;
  const compactInstructions = parseCompactCommand(input);
  const handoffFileCommand = parseHandoffFileCommand(input);
  const rewindCommand = parseRewindCommand(input);
  const reloadCommand = isReloadCommand(input);
  const resetCacheCommand = isResetCacheCommand(input);
  const workingFolderCommand = parseWorkingFolderCommand(input);
  const classifyCommand = parseClassifyCommand(input);
  const decideCommand =
    parseDecideCommand(input) ??
    (classifyCommand === null ? null : "error" in classifyCommand ? classifyCommand : { classify: classifyCommand });
  const turnId = startReservation?.turnId ?? createTurnId();
  const queryId = options?.queryId ?? (options?.inputId as QueryId | undefined) ?? createQueryId();
  const displayInput = options?.displayInput ?? input;
  // The exact request text, before any context is added (learned shortcut matching, row 1981).
  this.currentTurnInput = input;
  // A private `!!` command (specs/composer-context-references.md): shown to the user only.
  const privateShellMessage =
    this.config.taskType !== "subagent_child" &&
    options?.inputVisibility !== "model-only" &&
    isPrivateShellComposerMessage(displayInput, attachments?.length ?? 0);
  const turnTraceContext =
    startReservation?.traceContext ??
    createChildTraceContext(options?.traceContext ?? this.rootTraceContext, {
      queryId,
      sessionId: this.sessionId,
      turnId,
      attributes: {
        turnNumber: this.turnNumber,
      },
    });
  const traceId = turnTraceContext.traceId;
  const turnStartedAtMs = Date.now();
  const targetRunInputID = options?.inputId ?? String(turnId);
  const events: SessionEvent[] = [];
  const turnMachine = TurnMachineImpl.create(this.sessionId, this.turnNumber, input, traceId, turnId);
  this.currentTurnFileChanges = new Map();
  // Shell-inclusive receipts: a worktree tree at turn start (specs/review-and-diff.md, "Last turn").
  this.currentTurnStartTree = undefined;
  if (!compactInstructions && !handoffFileCommand && !rewindCommand && !reloadCommand && !resetCacheCommand && !workingFolderCommand && !decideCommand && !privateShellMessage) {
    await captureTurnStartTree(this);
  }
  if (!startReservation) this.reserveTurnStart(turnId, turnTraceContext, "regular");

  const turnAbortScope = createTurnAbortScope(options?.abortSignal);
  const turnAbortSignal = turnAbortScope.signal;
  const frame: TurnCommandFrame = {
    admittedModelSelection,
    submissionIntent,
    turnMachine,
    activeTurn: undefined,
    startedTarget: null,
    targetRunHeartbeat: undefined,
    userMessageId: undefined,
    loopState: undefined,
    shouldRetryTitleGenerationAfterTurn: false,
    turnPhase: "queued",
    turnFailureHandled: false,
  };
  const startTurnPhase = (phase: string): number => {
    frame.turnPhase = phase;
    const startedAt = Date.now();
    this.logger?.info("Turn phase started", {
      ...traceContextToLogContext(turnTraceContext),
      event: "turn.phase.started",
      module: "core.runtime",
      phase,
      status: "started",
    });
    return startedAt;
  };
  const completeTurnPhase = (phase: string, startedAt: number): void => {
    this.logger?.info("Turn phase completed", {
      ...traceContextToLogContext(turnTraceContext),
      durationMs: Date.now() - startedAt,
      event: "turn.phase.completed",
      module: "core.runtime",
      phase,
      status: "completed",
    });
  };
  const turnTelemetry = this.agentTelemetry.turn({
    inputSource: options?.inputSource,
    traceContext: turnTraceContext,
    turnNumber: this.turnNumber,
  });

  const context: TurnCommandContext = {
    input,
    attachments,
    options,
    admittedSessionSelection,
    admittedOutputStyle,
    compactInstructions,
    handoffFileCommand,
    rewindCommand,
    reloadCommand,
    resetCacheCommand,
    workingFolderCommand,
    decideCommand,
    turnId,
    queryId,
    displayInput,
    privateShellMessage,
    turnTraceContext,
    traceId,
    turnStartedAtMs,
    targetRunInputID,
    events,
    turnAbortSignal,
    startTurnPhase,
    completeTurnPhase,
  };
  const execute = () =>
    runWithContextAsync(turnTraceContext, async () => {
      const executionStartedAt = performance.timeOrigin + performance.now();
      const preparation = await prepareTurnCommand.call(this, context, frame);
      if (preparation.kind === "completed") return preparation.result;
      const admittedModel = preparation.admittedModel;
      const { submissionModel, userMessageId } = await beginRegularTurnCommand.call(this, context, frame, executionStartedAt, admittedModel);
      try {
        const localResult = await prepareTurnUserInput.call(this, context, frame, admittedModel, userMessageId);
        if (localResult !== undefined) return localResult;
        return await runAndCompleteRegularTurn.call(this, context, frame, admittedModel, submissionModel, userMessageId);
      } catch (error) {
        return await failRegularTurnCommand.call(this, context, frame, error);
      }
    }).then(
      (result) => {
        turnTelemetry.finishCompleted("assistant_message");
        return result;
      },
      (error: unknown) => {
        if (!frame.turnFailureHandled) {
          this.logger?.warn("Turn execution escaped lifecycle handler", {
            ...traceContextToLogContext(turnTraceContext),
            durationMs: Date.now() - turnStartedAtMs,
            errorMessage: error instanceof Error ? error.message : String(error),
            event: "turn.lifecycle.unhandled_rejection",
            module: "core.runtime",
            phase: frame.turnPhase,
            status: "failed",
          });
        }
        if (isTurnCancellationError(error, turnAbortSignal)) {
          turnTelemetry.finishCancelled("abort_signal");
        } else {
          turnTelemetry.finishFailed("unhandled", "unknown", error);
        }
        throw error;
      },
    );

  return turnTelemetry.run(execute).finally(async () => {
    clearProjectInterview(this);
    if (frame.targetRunHeartbeat) {
      clearInterval(frame.targetRunHeartbeat);
    }
    this.releaseTurnStart(turnId);
    clearActiveTurnOutput(this, String(turnId));
    // The fork seed of this turn's last step is not kept past the turn (specs/forked-subagents.md "1.").
    this.forkStepSnapshot = undefined;
    clearBrowserTurnState(this.sessionId, turnId);
    this.finishActiveTurn(frame.activeTurn);
    turnAbortScope.dispose();
    try {
      await this.browserControlPort?.turnEnded?.({
        sessionId: this.sessionId,
        turnId: String(turnId),
        traceContext: turnTraceContext,
      });
    } catch (error) {
      // Life Cycle Cleaning Failure Can’t Cover It’s Completed/The Failed Lord turn; backend will be session close Release again.
      this.logger?.warn("Browser turn cleanup failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "browser.turn_cleanup.failed",
        turnId: String(turnId),
      });
    }
  });
}
export { PRIVATE_SHELL_EXTERNAL_AGENT_REPLY } from "./turn-command-contracts.js";
