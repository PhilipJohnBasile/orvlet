import { openAiRunAttribution } from "./ai-runs.js";
import { isExternalRuntimeInputPresentation } from "@orvlet/contracts";
import { runtimeInputMetadata } from "../../agent/runtime-input-presentation.js";
import { modelVisibleMessages } from "../../session-context/private-messages.js";
import {
  HookEventName,
  SessionEventType,
  createModelUsageSummaryFromEvents,
  TurnMachineImpl,
  type HookRunResult,
  type MessageId,
  type MessagePart,
} from "../deps.js";
import {
  buildRuntimeUserEntriesFromTurn,
  buildUserContentFromTurn,
  logResolvedTurnAttachments,
  resolveTurnAttachments,
  runtimeMetadataForSyntheticUserMessageSource,
} from "../helpers/index.js";
import type { TurnResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { isPrivateShellComposerMessage, isShellOnlyComposerMessage } from "./composer-context.js";
import { flushPendingSideShellContext } from "./concurrent-shell.js";
import { runDeniedActionRetryFromTurn } from "../denied-action-retry-turn.js";
import { maybeStartSessionTitleGeneration } from "./session-title.js";
import { recordTurnUsageFact } from "./usage-observability.js";
import { createTurnModel } from "./turn-model.js";
import type { TurnCommandFrame, TurnCommandContext } from "./turn-command-contracts.js";
import {
  injectDateChangeReminderIntoMessageHistory,
  injectReferencedSessionContextReminderIntoMessageHistory,
  injectScheduledRunReminderIntoMessageHistory,
} from "./turn-command-reminders.js";
import { injectRelevantMemoryReminder } from "../helpers/project-memory-auto-recall.js";

export async function prepareTurnUserInput(
  this: AgentRuntimeInternal,
  context: TurnCommandContext,
  frame: TurnCommandFrame,
  admittedModel: ReturnType<typeof createTurnModel> | undefined,
  userMessageId: MessageId,
): Promise<TurnResult | undefined> {
  const {
    input,
    attachments,
    options,
    turnId,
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
  } = context;
        // Outside content added by a program (specs/acp.md, "External content") never acts with
        // the user's authority: its composer references, session references and plugin references
        // stay inert text inside the untrusted block, and it does not name the task.
        const externalInput = isExternalRuntimeInputPresentation(options?.inputPresentation);
        // Verbatim prompts (row 1863) are inert text exactly like external content for expansion.
        const verbatimInput = options?.verbatim === true;
        const phaseStartedAt = startTurnPhase("user_prompt_hooks");
        // A private `!!` command is not a prompt for a model: UserPromptSubmit hooks (and the
        // session mailbox they drain) do not run for it; its Bash call still passes PreToolUse
        // hooks and approvals (specs/composer-context-references.md).
        const userPromptHookResult: HookRunResult = options?.skipUserPromptSubmitHooks || privateShellMessage
          ? { additionalContexts: [] }
          : await this.runUserPromptSubmitHooks(
              input,
              attachments,
              turnTraceContext,
              turnAbortSignal,
              externalInput ? "external_content" : "user",
            );
        completeTurnPhase("user_prompt_hooks", phaseStartedAt);
        if (userPromptHookResult.preventContinuation) {
          const response =
            userPromptHookResult.stopReason ?? "Prompt blocked by UserPromptSubmit hook.";
          if (frame.activeTurn) frame.activeTurn.steerable = false;
          frame.turnMachine = new TurnMachineImpl(frame.turnMachine.complete(response, "success"));
          const turnUsage = createModelUsageSummaryFromEvents(events);
          const completeEvent = this.createEvent(
            SessionEventType.TurnComplete,
            {
              response,
              tokenCount: 0,
              usage: turnUsage,
              toolCallCount: 0,
              duration: Date.now() - frame.turnMachine.state.startedAt.getTime(),
              resultType: "success",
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
          });
          this.turnNumber++;
          const projection = await this.rebuildProjection();
          await this.accountTargetTurnCompletion({
            inputID: targetRunInputID,
            startedAtMs: turnStartedAtMs,
            startedTarget: frame.startedTarget,
            traceContext: turnTraceContext,
            usage: turnUsage,
          });
          return {
            response,
            turnId,
            traceId,
            usage: turnUsage,
            events,
            projection,
          };
        }
        // A private `!!` turn adds nothing to the model's history (no referenced-session reminder).
        if (!privateShellMessage) {
          this.injectHookAdditionalContextIntoMessageHistory(
            HookEventName.UserPromptSubmit,
            userPromptHookResult.additionalContexts,
          );
          if (!externalInput && !verbatimInput) injectReferencedSessionContextReminderIntoMessageHistory.call(this, input, options);
        }
        injectDateChangeReminderIntoMessageHistory.call(this);
        injectScheduledRunReminderIntoMessageHistory.call(this, options);
        const resolvedAttachments = await resolveTurnAttachments(attachments, {
          abortSignal: turnAbortSignal,
          artifactStore: this.artifactStore,
          fileSystemPort: this.fileSystemPort,
          imageProcessorPort: this.imageProcessorPort,
          videoAnalysisAvailable: this.videoProcessorPort !== undefined,
          sessionId: this.sessionId,
          traceContext: turnTraceContext,
          turnId,
          workingDirectory: this.workingDirectory,
          ...(this.config.compact?.attachmentTokenBudget
            ? { textTokenBudget: this.config.compact.attachmentTokenBudget }
            : {}),
        });
        logResolvedTurnAttachments(this.logger, turnTraceContext, resolvedAttachments);
        const sharedContextRefs = options?.sharedContextRefs ?? options?.intent?.sharedContextRefs;
        if (sharedContextRefs && sharedContextRefs.length > 0) {
          const [reference] = sharedContextRefs;
          if (!reference || reference.kind !== "shared_context_import") {
            throw new Error("invalid shared context reference");
          }
          if (!this.sessionStore) throw new Error("shared context import storage is unavailable");
          const alreadyHydrated = this.messageHistory
            .borrowReadOnlyRuntimeEntries()
            .some(
              (entry) => entry.kind !== "attachment" && entry.metadata?.source === "shared_context",
            );
          if (!alreadyHydrated) {
            const importedMessages = modelVisibleMessages(await this.sessionStore.messages({
              sessionID: this.sessionId,
            }));
            const contextMessage = importedMessages.find(
              (message) =>
                message.info.role === "user" &&
                message.info.source === "shared_context" &&
                message.info.metadata &&
                typeof message.info.metadata === "object" &&
                (message.info.metadata as Record<string, unknown>).contextId ===
                  reference.context_id,
            );
            const contextText = contextMessage?.parts
              .filter(
                (part): part is Extract<MessagePart, { type: "text" }> => part.type === "text",
              )
              .map((part) => part.text)
              .join("\n")
              .trim();
            if (!contextText) throw new Error("shared context content is unavailable");
            this.messageHistory.addUser(
              contextText,
              runtimeMetadataForSyntheticUserMessageSource("shared_context"),
            );
          }
        }
        await this.persistPendingModelChangeTimeline(turnTraceContext);
        if (options?.skipInputRecord !== true && options?.inputVisibility === "model-only") {
          const inputSource = options.inputSource ?? "goal-continuation";
          const userContent = buildUserContentFromTurn(input, resolvedAttachments);
          this.messageHistory.addUser(
            userContent,
            runtimeInputMetadata(options.inputPresentation) ??
              runtimeMetadataForSyntheticUserMessageSource(inputSource),
          );
          // /goal The automatic running is runtime Inserted to the model user-role The entrance,
          // Not a new message by the user in the chat raw Entrance for recovery/the use of inspection,
          // But using model-only The word stops UI-facing snapshot Turn it into a user bubble.
          await this.persistSyntheticUserNoticeForSession({
            messageID: userMessageId,
            ...(inputSource === "interruption_resume" && options.inputId ? { sourceCommandId: options.inputId } : {}),
            metadata: {
              ...(options.targetId ? { targetId: options.targetId } : {}),
              ...(options.inputPresentation
                ? { inputPresentation: options.inputPresentation }
                : {}),
              visibility: "model-only",
            },
            sessionId: this.sessionId,
            source: inputSource,
            text: input,
            traceContext: turnTraceContext,
            visibility: "model-only",
          });
        } else if (options?.skipInputRecord !== true) {
          // A private `!!command` is shown to the user only: it never joins the model's history
          // and starts no title generation (specs/composer-context-references.md).
          const privateShell =
            this.config.taskType !== "subagent_child" &&
            isPrivateShellComposerMessage(displayInput, resolvedAttachments.length);
          if (!privateShell) {
            // Memories from earlier sessions that clearly match the user's message, committed only
            // here, directly before it joins the history, so a turn that fails or is stopped during
            // preparation leaves no orphan reminder, marker or usage (specs/memory-auto-recall.md,
            // "Commit point"). Never for outside content or model-only input.
            await injectRelevantMemoryReminder(this, {
              message: displayInput,
              external: externalInput,
              modelOnly: options?.inputVisibility === "model-only",
              privateShell: privateShellMessage,
              shellOnly: isShellOnlyComposerMessage(displayInput, resolvedAttachments.length),
              traceContext: turnTraceContext,
              abortSignal: turnAbortSignal,
            });
            this.messageHistory.addEntries(
              buildRuntimeUserEntriesFromTurn(input, resolvedAttachments, {
                browserAmbientContext: options?.browserAmbientContext,
              }).map((entry) => {
                const metadata = runtimeInputMetadata(options?.inputPresentation);
                return entry.kind !== "attachment" && metadata ? { ...entry, metadata } : entry;
              }),
            );
          }
          // /init and customized slash command It will expand the model input to a longer interior
          // prompt. The model visible history must be used after launching input, but UI Show, Session Titles and
          // Recovering instant images can only show the user’s original real submitted query.
          const runAi = openAiRunAttribution(this, turnTraceContext.turnId);
          await this.persistUserPrompt(
            userMessageId,
            displayInput,
            resolvedAttachments,
            turnTraceContext,
            {
              intent: frame.submissionIntent,
              inputPresentation: options?.inputPresentation,
              sessionInputId: options?.intent?.queueItemId,
              sourceCommandId: options?.inputId,
              ...(options?.epilogueStart === undefined
                ? {}
                : { epilogueStart: options.epilogueStart }),
              ...(privateShell ? { privateShell: true } : {}),
              ...(runAi ? { ai: runAi } : {}),
            },
          );
          // The title is the former master turn Starting after success, the user stop/cancel The first round of request
          // generated title Never have a chance to start query Durability can be generated in a different way, to avoid being cancelled by the main link.
          const titleGenerationStarted =
            privateShell ||
            externalInput ||
            maybeStartSessionTitleGeneration.call(
              this,
              displayInput,
              userMessageId,
              turnTraceContext,
              {
                deferIfProviderRuntimeHeadersRefresh: true,
                sessionModel: admittedModel,
              },
            );
          frame.shouldRetryTitleGenerationAfterTurn = !titleGenerationStarted;
        }
        // Plugin reminder must be matched user News in History and session store Then add again:
        // provider The form is stable user → system, cold hydration It is also recovered in the same causal order.
        // The root: input It may have been customized commands launched and analyzed it will put the command template in the plugin://
        // Get ’User Quote ’ s synonyms empty; only real persistence is parsed here canonical displayInput.
        // runtime The internal model-only continuation It does not represent the new user intentions and does not repeat analysis.
        if (options?.inputVisibility !== "model-only" && !externalInput && !verbatimInput) {
          if (!privateShellMessage) {
            await this.injectPluginReferenceReminderFromTurn(
              displayInput,
              turnTraceContext,
              options?.toolDisallowlist,
            );
          }
          // Outputs of `!command` runs typed during the previous turn join the conversation first (row 1852).
          if (this.config.taskType !== "subagent_child") await flushPendingSideShellContext(this);
          // `!command`, `@url`, `@diff`, `@git:` and resource mentions run through the normal
          // tools and approvals before the first model request (specs/composer-context-references.md).
          await this.injectComposerContextFromTurn(
            displayInput,
            turnTraceContext,
            turnAbortSignal,
            options?.toolDisallowlist,
          );
          // A message that is only `!command`: the command ran and its output is in the
          // conversation; no model request follows (specs/composer-context-references.md).
          if (
            this.config.taskType !== "subagent_child" &&
            (isShellOnlyComposerMessage(displayInput, resolvedAttachments.length) ||
              isPrivateShellComposerMessage(displayInput, resolvedAttachments.length))
          ) {
            if (frame.activeTurn) frame.activeTurn.steerable = false;
            frame.turnMachine = new TurnMachineImpl(frame.turnMachine.complete("", "success"));
            const turnUsage = createModelUsageSummaryFromEvents(events);
            const completeEvent = this.createEvent(
              SessionEventType.TurnComplete,
              {
                response: "",
                tokenCount: 0,
                usage: turnUsage,
                toolCallCount: 1,
                duration: Date.now() - frame.turnMachine.state.startedAt.getTime(),
                resultType: "success",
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
            this.turnNumber++;
            const projection = await this.rebuildProjection();
            await this.accountTargetTurnCompletion({
              inputID: targetRunInputID,
              startedAtMs: turnStartedAtMs,
              startedTarget: frame.startedTarget,
              traceContext: turnTraceContext,
              usage: turnUsage,
            });
            return { response: "", turnId, traceId, usage: turnUsage, events, projection };
          }
        }
        // One fresh retry of a user-denied action runs before the model is asked
        // (specs/denied-action-retry.md); Stop before the call starts means it never runs.
        if (options?.deniedActionRetry) {
          await runDeniedActionRetryFromTurn(this, options.deniedActionRetry, turnTraceContext, turnAbortSignal);
        }
  return undefined;
}
