import {
  SessionEventType,
  createMessageId,
  traceContextToLogContext,
  TurnMachineImpl,
} from "../deps.js";
import { applyFreshScheduledContext } from "./scheduled-context-boundary.js";
import { summarizeTurnAttachmentsForEvent } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { applySubmissionExecutionState, createTurnModel } from "./turn-model.js";
import { flushModelSwitchHookContext } from "./hooks-model-switch.js";
import { fitContextAfterModelSwitch } from "./model-switch-context-fit.js";
import { noteTaskTurnStarted } from "./task-lifecycle-recording.js";
import { aiOfOrvletModel, openAiRun, publishCurrentAi } from "./ai-runs.js";
import { beginActiveTurnOutput } from "../runOutput.js";
import { noteUnattendedFullAccessAttenuation } from "../unattended-full-access.js";
import { activeTurnOriginStamp, recordTurnOriginStamp, resolveRegularTurnUnattendedOrigin } from "../unattended-mode-latch.js";
import { scheduleGitStepCheckpoint } from "../helpers/git-step-checkpoint.js";
import {
  TARGET_RUN_HEARTBEAT_MS,
  type TurnCommandFrame,
  type TurnCommandContext,
} from "./turn-command-contracts.js";

export async function beginRegularTurnCommand(
  this: AgentRuntimeInternal,
  context: TurnCommandContext,
  frame: TurnCommandFrame,
  executionStartedAt: number,
  admittedModel: ReturnType<typeof createTurnModel> | undefined,
) {
  const {
    input,
    attachments,
    options,
    turnId,
    queryId,
    displayInput,
    turnTraceContext,
    turnStartedAtMs,
    targetRunInputID,
    events,
    startTurnPhase,
    completeTurnPhase,
    turnAbortSignal,
  } = context;
      frame.activeTurn = this.beginActiveTurn(turnId, turnTraceContext, "regular", true, (options?.inputId === undefined ? {} : { inputId: options.inputId }));
      this.logger?.info("Turn started", {
        ...traceContextToLogContext(turnTraceContext),
        event: "turn.started",
        inputLength: input.length,
        module: "core.runtime",
        status: "started",
      });

      frame.turnMachine = new TurnMachineImpl(frame.turnMachine.start());
      let phaseStartedAt = startTurnPhase("session_persistence");
      await this.ensureSessionPersisted(displayInput, turnTraceContext);
      if (options?.freshProviderSession) {
        await applyFreshScheduledContext(this, turnTraceContext);
        admittedModel = createTurnModel(this, {
          selection: frame.submissionIntent?.modelSelection ?? this.getSessionModelSelection(),
          requestDependencies: options.modelExecution?.requestDependencies,
        });
      }
      // The execution-scoped temporary Provider (for example, a free-time task) has this round's model and does not write again.
      // Session Selection; a normal submission applies its atomic choice only when it actually runs.
      const submissionModel = await applySubmissionExecutionState(
        this,
        frame.submissionIntent,
        turnTraceContext,
        options?.modelExecution,
        admittedModel,
      );
      // YOLO latch (row #3453): from here on an unattended turn keeps the mode it started with.
      frame.activeTurn.unattendedOrigin = resolveRegularTurnUnattendedOrigin(this, {
        ...(options?.turnOrigin ? { turnOrigin: options.turnOrigin } : {}),
        ...(options?.automationId ? { automationId: options.automationId } : {}),
        ...(queryId ? { queryId } : {}),
        ...(frame.submissionIntent?.turnOrigin ? { intentOrigin: frame.submissionIntent.turnOrigin } : {}),
        ...(options?.inputSource ? { inputSource: options.inputSource } : {}),
      });
      if (options?.automationId?.trim()) frame.activeTurn.unattendedAutomationId = options.automationId;
      // Turns this runtime starts from this one (wake-ups, continuations, actors) carry its stamp.
      recordTurnOriginStamp(this, String(turnId), activeTurnOriginStamp({ activeTurn: frame.activeTurn })!);
      // PostModelSwitch context of a switch since the last request (specs/hooks.md).
      flushModelSwitchHookContext(this);
      frame.startedTarget = await this.readSessionTargetForContext(turnTraceContext);
      completeTurnPhase("target_read", phaseStartedAt);
      if (frame.startedTarget?.status !== "active") {
        frame.startedTarget = null;
      }
      frame.userMessageId =
        options?.skipInputRecord === true
          ? (options.recordedInputMessageId ?? createMessageId())
          : createMessageId();
      // Git step checkpoint at turn start (row 3408): only for turns that took a start tree (regular
      // turns, not commands). It runs while the model answers; the first tool batch waits for it.
      if (this.currentTurnStartTree) {
        scheduleGitStepCheckpoint(this, { kind: "turnStart", userMessageId: String(frame.userMessageId) });
      }
      // Additional information is displayed for TurnStarted download (v4 projected → userInput row.attachments).
      // workspace checkpoint hangs on the user messageId and becomes the id for sending TurnStarted again,
      // v4 Projects can be used turn rowId Get back the file checkpoint, Avoid summary with counting but start searching.
      const attachmentMetas = summarizeTurnAttachmentsForEvent(attachments);
      const ai = aiOfOrvletModel(submissionModel ?? admittedModel, this.getSessionModelSelection());
      const turnStartedEvent = this.createEvent(
        SessionEventType.TurnStarted,
        {
          ai,
          executionStartedAt,
          turnNumber: this.turnNumber,
          input: displayInput,
          messageId: frame.userMessageId,
          inputId: options?.inputId,
          ...(options?.automationId ? { automationId: options.automationId } : {}),
          foregroundExecutionId: this.activeForegroundExecution?.foregroundExecutionId,
          queryId,
          inputSource: options?.inputSource,
          inputVisibility: options?.inputVisibility,
          originMeta: options?.originMeta,
          ...(options?.epilogueStart === undefined ? {} : { epilogueStart: options.epilogueStart }),
          ...(options?.backgroundSource ? { backgroundSource: options.backgroundSource } : {}),
          targetId: options?.targetId,
          ...(frame.submissionIntent ? { intent: frame.submissionIntent } : {}),
          ...(attachmentMetas ? { attachments: attachmentMetas } : {}),
        },
        turnTraceContext,
      );
      phaseStartedAt = startTurnPhase("turn_started_event");
      await this.appendEvent(turnStartedEvent, turnTraceContext);
      // No Full access in an unattended turn: the run's record says so (row #3453).
      await noteUnattendedFullAccessAttenuation(this, turnTraceContext);
      noteTaskTurnStarted(this, turnStartedEvent, turnTraceContext, "agent");
      const effectiveOutputSchema = options?.outputSchema ?? options?.intent?.outputSchema;
      if (effectiveOutputSchema) {
        beginActiveTurnOutput(this, String(turnId), effectiveOutputSchema);
      }
      await openAiRun(this, {
        traceContext: turnTraceContext,
        turnNumber: this.turnNumber,
        userMessageId: frame.userMessageId,
        ai,
        prompt: displayInput,
        ...(effectiveOutputSchema ? { outputSchema: effectiveOutputSchema } : {}),
      });
      await publishCurrentAi(this, turnTraceContext, submissionModel ?? admittedModel);
      completeTurnPhase("turn_started_event", phaseStartedAt);
      // A switch to a smaller-context model: summarize with the previous model first.
      if (this.pendingContextFitFrom && options?.modelExecution?.selectionScope !== "execution") {
        phaseStartedAt = startTurnPhase("model_switch_context_fit");
        await fitContextAfterModelSwitch(this, {
          abortSignal: turnAbortSignal,
          events,
          model: submissionModel ?? admittedModel,
          traceContext: turnTraceContext,
        });
        completeTurnPhase("model_switch_context_fit", phaseStartedAt);
      }
      phaseStartedAt = startTurnPhase("target_accounting");
      frame.startedTarget = await this.startTargetTurnAccounting({
        inputID: targetRunInputID,
        startedAtMs: turnStartedAtMs,
        startedTarget: frame.startedTarget,
        traceContext: turnTraceContext,
      });
      completeTurnPhase("target_accounting", phaseStartedAt);
      if (frame.startedTarget && this.sessionStore?.heartbeatTargetRun) {
        frame.targetRunHeartbeat = setInterval(() => {
          void this.trackResidencyBlockingWork(
            this.heartbeatTargetTurnAccounting({
              inputID: targetRunInputID,
              seenAtMs: Date.now(),
              startedTarget: frame.startedTarget,
              traceContext: turnTraceContext,
            }),
          );
        }, TARGET_RUN_HEARTBEAT_MS);
        if (typeof frame.targetRunHeartbeat === "object" && "unref" in frame.targetRunHeartbeat) {
          frame.targetRunHeartbeat.unref();
        }
      }
  return { submissionModel, userMessageId: frame.userMessageId };
}
