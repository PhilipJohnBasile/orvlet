import { finishExternalAgentTurn } from "./external-agent-steering.js";
// A turn of a task whose agent is an external ACP agent (specs/external-agents.md). The runtime keeps the turn lifecycle (admission,
// active turn, stop, TurnStarted/TurnComplete, persistence); the agent does the work through the ExternalAgentPort, not the model loop.
import {
  EXTERNAL_AGENT_SESSION_ENTRY_TYPE, type ExternalAgentChangedPayload, type ExternalAgentPort,
  type ExternalAgentTurnResult,
} from "@orvlet/contracts";
import {
  SessionEventType, createChildTraceContext, createMessageId, createQueryId,
  createTurnId, runWithContextAsync, type TraceContext,
} from "../deps.js";
import type { ModelUsage, QueryId, SessionEvent, TurnState } from "../deps.js";
import {
  appendTurnOutcomeEvent,
  createTurnAbortScope,
  createTurnFailureError,
  resolveTurnAttachments,
  summarizeTurnAttachmentsForEvent,
} from "../helpers/index.js";
import { externalAgentPromptBlocks } from "../helpers/external-agent-prompt.js";
import { createTurnCancelledError } from "../helpers/turn-errors.js";
import type {
  ActiveTurnStartReservation, ActiveTurnSteeringState, ExecuteTurnOptions, TurnResult,
} from "../types.js";
import { buildExternalAgentResumeHandoff } from "./switch-external-agent.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { ExternalAgentTimeline } from "./external-agent-timeline.js";
import { persistStableForkCompletionBoundary } from "./stable-fork-boundary.js";
import { noteTaskTurnStarted } from "./task-lifecycle-recording.js";
import { createExternalAgentSessionReady } from "./external-agent-session-ready.js";
import { assertTaskAiBudgetAllowsNewWork } from "../task-ai-budget.js";
import { recordAiHandoffTransfer } from "./ai-egress-gate.js";
import { handoffNoticeOf } from "./ai-handoff-selection.js";
import { aiOfExternalAgent, openAiRun, publishCurrentAi, saveAiHandoffEntry, saveAiSessionRef } from "./ai-runs.js";
import { externalAgentOptionsOf, queueExternalAgentPublication, rememberExternalAgentCommandsForPublish, rememberExternalAgentOptions } from "./external-agent-commands.js";
import { noteUnattendedFullAccessAttenuation } from "../unattended-full-access.js";
import { activeTurnOriginStamp, recordTurnOriginStamp, resolveRegularTurnUnattendedOrigin, unattendedEffectiveMode } from "../unattended-mode-latch.js";

/** Stores the task's agent binding; only explicit required writes propagate storage failures. */
export async function persistExternalAgentBinding(
  runtime: AgentRuntimeInternal,
  port: ExternalAgentPort,
  /** After a turn: the run this agent just took part in, with the last message it saw. */
  covered?: { lastRunId: string; coveredThroughMessageId?: string },
  options?: { required?: boolean },
): Promise<void> {
  if (!runtime.sessionStore?.saveSessionEntry || !runtime.sessionPersisted) {
    if (options?.required) throw new Error("This task cannot persist its external-agent compaction choice.");
    return;
  }
  const now = Date.now();
  try {
    await runtime.sessionStore.saveSessionEntry({
      id: `${runtime.sessionId}:${EXTERNAL_AGENT_SESSION_ENTRY_TYPE}`,
      sessionID: runtime.sessionId,
      type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE,
      touchSession: false,
      time: { created: now, updated: now },
      data: port.binding(),
    });
    await saveAiSessionRef(runtime.sessionStore, runtime.sessionId, port.binding(), covered);
  } catch (error) {
    runtime.logger?.warn("External agent binding persistence failed", {
      agentId: port.agentId,
      error: error instanceof Error ? error.message : String(error),
      event: "external_agent.binding.persist_failed",
      module: "core.runtime",
    });
    if (options?.required) throw error;
  }
}

export async function publishExternalAgentBinding(
  runtime: AgentRuntimeInternal,
  port: ExternalAgentPort,
  traceContext: TraceContext,
): Promise<void> {
  const bindingGeneration = runtime.externalAgentBindingGeneration;
  return queueExternalAgentPublication(runtime, port, bindingGeneration, async () => {
    const binding = port.binding();
    const commands = rememberExternalAgentCommandsForPublish(runtime, port);
    const options = externalAgentOptionsOf(port);
    rememberExternalAgentOptions(runtime, options);
    const payload: ExternalAgentChangedPayload = {
      externalAgent: {
        id: binding.agentId,
        ...(binding.executionRole ? { executionRole: binding.executionRole } : {}),
        title: binding.title,
        ...(binding.worktree ? { worktree: { path: binding.worktree.path, branch: binding.worktree.branch } } : {}),
        ...(binding.idleCompactionMode ? { idleCompactionMode: binding.idleCompactionMode } : {}),
        ...(binding.lastPromptAt ? { lastPromptAt: binding.lastPromptAt } : {}),
        ...(binding.lastTurnEndedAt ? { lastTurnEndedAt: binding.lastTurnEndedAt } : {}),
        ...(binding.compactionHandledForPromptAt
          ? { compactionHandledForPromptAt: binding.compactionHandledForPromptAt }
          : {}),
        bindingGeneration,
        commands,
        options,
        selectedOptions: { ...binding.selectedOptions },
      },
    };
    await runtime.appendEvent(runtime.createEvent(SessionEventType.ExternalAgentChanged, payload, traceContext), traceContext);
  });
}

/**
 * Token usage of the turn: only the tokens the agent reports for the prompt. Its context usage
 * (`usage_update`, the size of its context window in use) is not token usage and is never recorded
 * as such; without reported tokens the usage is unknown. Nothing is estimated.
 */
export function externalAgentTurnUsage(result: Pick<ExternalAgentTurnResult, "usage">): ModelUsage | undefined {
  if (!result.usage) return undefined;
  return {
    inputTokens: result.usage.inputTokens ?? 0,
    outputTokens: result.usage.outputTokens ?? 0,
    totalTokens:
      result.usage.totalTokens ?? (result.usage.inputTokens ?? 0) + (result.usage.outputTokens ?? 0),
  } as ModelUsage;
}

export async function executeExternalAgentTurnCommand(
  this: AgentRuntimeInternal,
  port: ExternalAgentPort,
  input: string,
  attachments: TurnState["attachments"] | undefined,
  options: ExecuteTurnOptions | undefined,
  startReservation: ActiveTurnStartReservation | undefined,
): Promise<TurnResult> {
  const turnId = startReservation?.turnId ?? createTurnId();
  const queryId = options?.queryId ?? (options?.inputId as QueryId | undefined) ?? createQueryId();
  const displayInput = options?.displayInput ?? input;
  const traceContext =
    startReservation?.traceContext ??
    createChildTraceContext(options?.traceContext ?? this.rootTraceContext, {
      queryId,
      sessionId: this.sessionId,
      turnId,
      attributes: { turnNumber: this.turnNumber },
    });
  if (!startReservation) this.reserveTurnStart(turnId, traceContext, "regular");
  const abortScope = createTurnAbortScope(options?.abortSignal);
  const signal = abortScope.signal;
  const events: SessionEvent[] = [];
  const startedAt = Date.now();
  let phase = "session_persistence";
  let activeTurn: ActiveTurnSteeringState | undefined;
  let timeline: ExternalAgentTimeline | undefined;
  let sessionReadyAttempted = false;
  let sessionReadyPersisted = false;
  const sessionId = this.sessionId;

  try {
    return await runWithContextAsync(traceContext, async () => {
      // Start closed to guides until the native session identity and reported capabilities are ready.
      activeTurn = this.beginActiveTurn(turnId, traceContext, "regular", false, (options?.inputId === undefined ? {} : { inputId: options.inputId }));
      // YOLO latch (row #3453): an unattended external-agent turn keeps the mode it started with.
      activeTurn.unattendedOrigin = resolveRegularTurnUnattendedOrigin(this, {
        ...(options?.turnOrigin ? { turnOrigin: options.turnOrigin } : {}),
        ...(options?.automationId ? { automationId: options.automationId } : {}),
        queryId,
        ...(options?.intent?.turnOrigin ? { intentOrigin: options.intent.turnOrigin } : {}),
        ...(options?.inputSource ? { inputSource: options.inputSource } : {}),
      });
      if (options?.automationId?.trim()) activeTurn.unattendedAutomationId = options.automationId;
      recordTurnOriginStamp(this, String(turnId), activeTurnOriginStamp({ activeTurn })!);
      await this.ensureSessionPersisted(displayInput, traceContext);
      await assertTaskAiBudgetAllowsNewWork(this, "external-turn", traceContext);
      // A newly switched-to agent first gets the earlier conversation (specs/external-agents.md,
      // "Switching agents in a task"); read before this prompt is stored, sent once.
      const resuming = this.externalAgentResumeCovered !== undefined;
      const handoffs = this.externalAgentHandoffPending
        ? await buildExternalAgentResumeHandoff(this, { newMessageChars: displayInput.length })
        : undefined;
      // Resuming its own session, the agent needs only what changed since it was last active (row 3227).
      const handoff = resuming ? handoffs?.delta : handoffs?.full;
      // The transfer is checked against Work offline and the restricted profile, then recorded in the connection log.
      let egressNotice: string | undefined;
      if (handoffs) {
        egressNotice = recordAiHandoffTransfer(this, aiOfExternalAgent(port), {
          includedMessages: resuming ? handoffs.deltaCount : handoffs.record.includedMessageIds.length,
          ...handoffs.privacy,
        })?.message;
      }
      const userMessageId = createMessageId();
      if (handoffs && !resuming) await saveAiHandoffEntry(this, { id: String(userMessageId), toAi: aiOfExternalAgent(port), record: handoffs.record });
      const attachmentMetas = summarizeTurnAttachmentsForEvent(attachments);
      // The first turn after a switch tells the user what was carried (specs/multi-ai-chat.md).
      const baseAi = aiOfExternalAgent(port);
      const ai = handoffs && !resuming ? { ...baseAi, handoff: { ...handoffNoticeOf(handoffs.record), ...(egressNotice ? { egress: egressNotice } : {}) } } : baseAi;
      const started = this.createEvent(
        SessionEventType.TurnStarted,
        {
          ai,
          executionStartedAt: startedAt,
          turnNumber: this.turnNumber,
          input: displayInput,
          messageId: userMessageId,
          inputId: options?.inputId,
          foregroundExecutionId: this.activeForegroundExecution?.foregroundExecutionId,
          queryId,
          inputSource: options?.inputSource,
          ...(options?.intent ? { intent: options.intent } : {}),
          ...(attachmentMetas ? { attachments: attachmentMetas } : {}),
        },
        traceContext,
      );
      await this.appendEvent(started, traceContext);
      noteTaskTurnStarted(this, started, traceContext, "external");
      await noteUnattendedFullAccessAttenuation(this, traceContext);
      await openAiRun(this, { traceContext, turnNumber: this.turnNumber, userMessageId, ai: baseAi, prompt: displayInput });
      await publishCurrentAi(this, traceContext);
      events.push(started);
      const resolvedAttachments = await resolveTurnAttachments(attachments, {
        abortSignal: signal,
        artifactStore: this.artifactStore,
        fileSystemPort: this.fileSystemPort,
        imageProcessorPort: this.imageProcessorPort,
        sessionId: this.sessionId,
        traceContext,
        turnId,
        workingDirectory: this.workingDirectory,
      });
      await this.persistUserPrompt(userMessageId, displayInput, resolvedAttachments, traceContext, {
        ...(options?.intent ? { intent: options.intent } : {}),
        ...(options?.intent?.queueItemId ? { sessionInputId: options.intent.queueItemId } : {}),
        ...(options?.inputId ? { sourceCommandId: options.inputId } : {}),
        ai,
      });
      await persistExternalAgentBinding(this, port);
      timeline = new ExternalAgentTimeline(this, {
        turnId,
        traceContext,
        userMessageId,
        agentTitle: port.title,
        permissionMode: (options?.intent?.planEnabled ?? this.getPlanEnabled()) ? "plan" : unattendedEffectiveMode(this, options?.intent?.mode ?? this.getMode()),
        ...(port.followsPermissionMode ? { followsPermissionMode: port.followsPermissionMode.bind(port) } : {}),
        ai: baseAi,
        events,
      });
      // The agent receives what the user typed; Orvlet slash-command expansions are Orvlet's own.
      const prompt = externalAgentPromptBlocks(displayInput, resolvedAttachments, port.title);
      if (handoff) prompt.unshift({ type: "text", text: handoff });
      // If the stored session cannot be loaded the agent starts fresh and gets the bounded selection instead.
      const freshStartPrompt = resuming && handoffs?.full ? [{ type: "text" as const, text: handoffs.full }, ...externalAgentPromptBlocks(displayInput, resolvedAttachments, port.title)] : undefined;
      if (resuming) {
        await timeline.recordOrvletStep("Handoff", { agent: port.title }, {
          success: true,
          output: handoffs?.deltaCount
            ? `Handing ${port.title} its own earlier session with only the ${handoffs.deltaCount} message${handoffs.deltaCount === 1 ? "" : "s"} since it was last active; if it cannot resume, it starts a new session with a bounded selection and says so.`
            : `Handing ${port.title} its own earlier session; nothing changed since it was last active. If it cannot resume, it starts a new session with a bounded selection and says so.`,
        });
      }

      phase = "working_directory";
      let workingDirectory;
      try {
        workingDirectory = await port.prepareWorkingDirectory(signal);
      } catch (error) {
        if (!signal.aborted && port.binding().useWorktree && !port.binding().worktree) {
          await timeline.recordOrvletStep("Worktree", { purpose: `${port.title} task` }, {
            success: false,
            output: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      }
      if (workingDirectory.createdWorktree && workingDirectory.worktree) {
        await timeline.recordOrvletStep(
          "Worktree",
          { branch: workingDirectory.worktree.branch, worktree: workingDirectory.worktree.path },
          {
            success: true,
            output: `Created ${workingDirectory.worktree.branch} at ${workingDirectory.worktree.path} for ${port.title}.`,
          },
        );
        await persistExternalAgentBinding(this, port);
      }

      phase = "external_agent";
      const activeTimeline = timeline;
      const saveReadyBinding = createExternalAgentSessionReady(this, port, activeTurn, workingDirectory.cwd, signal);
      this.externalAgentHandoffPending = false;
      this.externalAgentResumeCovered = undefined;
      const result = await port.runTurn({
        ...(freshStartPrompt ? { freshStartPrompt } : {}),
        mode: (options?.intent?.planEnabled ?? this.getPlanEnabled()) ? "plan" : unattendedEffectiveMode(this, options?.intent?.mode ?? this.getMode()),
        prompt,
        cwd: workingDirectory.cwd,
        signal,
        onSessionReady: async (binding) => {
          sessionReadyAttempted = true;
          await saveReadyBinding(binding);
          sessionReadyPersisted = true;
          if (activeTurn && this.activeTurn === activeTurn) activeTurn.steerable = port.capabilities?.().turn?.steer === true && typeof port.steerTurn === "function";
          await publishExternalAgentBinding(this, port, traceContext);
          // The agent has answered `initialize`: its description is now reported, not assumed.
          await publishCurrentAi(this, traceContext);
        },
        handlers: {
          onUpdate: (update) => activeTimeline.onUpdate(update),
          onNotice: (message) => activeTimeline.notice(message),
          onAgentNotice: (notice) => activeTimeline.agentNotice(notice),
          onResumeFallback: () => activeTimeline.resumeFallback(), onFolderTrust: (state) => activeTimeline.folderTrust(state.trusted),
          requestForm: (request, requestSignal) => activeTimeline.requestForm(request, requestSignal),
          requestPermission: (request, requestSignal) =>
            activeTimeline.requestPermission(request, requestSignal),
          requestElicitation: (request, requestSignal) =>
            activeTimeline.requestElicitation(request, requestSignal),
        },
      });
      await timeline.drain();
      await persistExternalAgentBinding(this, port, {
        lastRunId: String(turnId),
        ...(this.latestConversationMessageId ? { coveredThroughMessageId: String(this.latestConversationMessageId) } : {}),
      });
      await publishExternalAgentBinding(this, port, traceContext);
      if (result.stopReason === "cancelled" || signal.aborted) {
        throw createTurnCancelledError(new Error("Stopped"));
      }
      if (result.stopReason === "refusal") throw new Error(`${port.title} refused this request.`);
      if (result.stopReason === "max_tokens") {
        timeline.notice(`${port.title} stopped because it reached its output limit.`);
      }
      await timeline.finish("success");
      if (this.latestConversationMessageId) {
        await persistStableForkCompletionBoundary(this, {
          boundaryMessageId: this.latestConversationMessageId,
          startMessageId: userMessageId,
          historyRoundCount: timeline.historyRoundCount,
          traceContext,
        });
      }

      const usage = externalAgentTurnUsage(result);
      if (usage) {
        const complete = this.createEvent(
          SessionEventType.ModelComplete,
          {
            content: timeline.response,
            stopReason: result.stopReason,
            querySource: "main_turn",
            toolCallCount: timeline.toolCallCount,
            usage,
            ...(timeline.lastUsage ? { contextWindow: timeline.lastUsage.size } : {}),
          },
          traceContext,
        );
        await this.appendEvent(complete, traceContext);
        events.push(complete);
      }
      const completeEvent = this.createEvent(
        SessionEventType.TurnComplete,
        {
          response: timeline.response,
          tokenCount: usage?.totalTokens ?? 0,
          ...(usage ? { usage } : {}),
          toolCallCount: timeline.toolCallCount,
          duration: Date.now() - startedAt,
          resultType: result.stopReason === "max_turn_requests" ? "error_max_turns" : "success",
          inputId: options?.inputId,
        },
        traceContext,
      );
      await this.appendEvent(completeEvent, traceContext);
      events.push(completeEvent);
      this.turnNumber += 1;
      const projection = await this.rebuildProjection();
      return {
        response: timeline.response,
        turnId,
        traceId: traceContext.traceId,
        ...(usage ? { usage: { ...usage } as TurnResult["usage"] } : {}),
        events,
        projection,
      };
    });
  } catch (error) {
    const coreError = createTurnFailureError(error, signal, "Turn execution failed");
    try {
      await timeline?.finish(signal.aborted ? "cancelled" : "error");
    } catch (finishError) {
      this.logger?.warn("External agent timeline could not be closed", {
        error: finishError instanceof Error ? finishError.message : String(finishError),
        event: "external_agent.timeline.finish_failed",
        module: "core.runtime",
      });
    }
    // A rejected ready save is an admission failure, not a best-effort persistence retry.
    const bindingStillOwned =
      (!sessionReadyAttempted || sessionReadyPersisted) &&
      this.externalAgent === port &&
      this.activeTurn === activeTurn &&
      this.sessionId === sessionId;
    if (bindingStillOwned) await persistExternalAgentBinding(this, port);
    await appendTurnOutcomeEvent(this, {
      coreError,
      events,
      durationMs: Date.now() - startedAt,
      turnPhase: phase,
      inputId: options?.inputId,
      traceContext,
      fallbackMessage: "Turn execution failed",
      logEvent: "turn.failed",
      logLabel: "External agent turn",
      logCategoryOnly: true,
    });
    if (bindingStillOwned && sessionReadyAttempted && sessionReadyPersisted) {
      try {
        await publishExternalAgentBinding(this, port, traceContext);
      } catch (publishError) {
        this.logger?.warn("External agent idle state could not be published", {
          error: publishError instanceof Error ? publishError.message : String(publishError),
          event: "external_agent.binding.publish_failed",
          module: "core.runtime",
        });
      }
    }
    throw coreError;
  } finally {
    await finishExternalAgentTurn(this, { activeTurn, events, traceContext, turnId, aborted: signal.aborted, dispose: () => abortScope.dispose() });
  }
}
