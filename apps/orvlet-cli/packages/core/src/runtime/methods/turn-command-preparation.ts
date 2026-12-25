import { currentAiCapabilities } from "./ai-runs.js";
import { HookEventName, SessionEventType } from "../deps.js";
import { syncRuntimeHookWatchers } from "../helpers/runtime-hook-watchers.js";
import { refreshSkillCatalogIfChanged } from "../helpers/skill-auto-reload.js";
import {
  throwIfTurnAborted,
  createTurnFailureError,
  appendTurnOutcomeEvent,
  parseCompactMode,
  parseCompactUpToMessageId,
} from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  applySubmissionExecutionState,
  createTurnModel,
  withoutIntentModelSelection,
} from "./turn-model.js";
import { rebuildContextPrefix } from "./context-refresh.js";
import { refreshSkillCatalogAtIdle } from "./skill-catalog-refresh.js";
import { refreshRuntimeExtensionToolsAtIdle } from "../helpers/runtime-tools.js";
import { refreshProjectMemoryContext } from "../helpers/project-memory-freshness.js";
import { restoreUntrustedIngestionMark } from "../helpers/untrusted-ingestion-restore.js";
import { redactRevokedBrowserMemoryHistory } from "../helpers/browser-memory-freshness.js";
import { executeReloadCommand } from "./reload.js";
import { executeResetCacheCommand } from "./prompt-cache-reset.js";
import { runLocalNoticeTurn } from "./local-notice-turn.js";
import {
  buildFreshSessionContinuationPrompt,
  buildStateFileHandoffBrief,
  serializeStateFileHandoffMarkdown,
} from "@orvlet/shared/state-file-handoff";
import { join } from "node:path";
import { executeWorkingFolderCommand } from "./working-folder.js";
import { executeDecideCommand } from "./decision.js";
import {
  PRIVATE_SHELL_EXTERNAL_AGENT_REPLY,
  type TurnCommandFrame,
  type TurnCommandContext,
  type TurnCommandPreparation,
} from "./turn-command-contracts.js";

export async function prepareTurnCommand(
  this: AgentRuntimeInternal,
  context: TurnCommandContext,
  frame: TurnCommandFrame,
): Promise<TurnCommandPreparation> {
  const {
    input,
    attachments,
    options,
    admittedSessionSelection,
    compactInstructions,
    handoffFileCommand,
    rewindCommand,
    reloadCommand,
    resetCacheCommand,
    workingFolderCommand,
    decideCommand,
    turnId,
    privateShellMessage,
    turnTraceContext,
    turnStartedAtMs,
    events,
    turnAbortSignal,
    startTurnPhase,
    completeTurnPhase,
  } = context;
      throwIfTurnAborted(turnAbortSignal);
      if (frame.submissionIntent?.modelSelection && options?.modelExecution?.selectionScope !== "execution") {
        const switchAdmission = await this.admitSessionModelSwitch({
          from: admittedSessionSelection,
          to: frame.submissionIntent.modelSelection,
          source: "submission",
          traceContext: turnTraceContext,
          signal: turnAbortSignal,
        });
        if (!switchAdmission.allowed) {
          // The message still runs, on the task's current model.
          frame.submissionIntent = withoutIntentModelSelection(frame.submissionIntent);
          frame.admittedModelSelection = admittedSessionSelection;
        }
        throwIfTurnAborted(turnAbortSignal);
      }
      let admittedModel;
      try {
        admittedModel =
          rewindCommand === null &&
          handoffFileCommand === null &&
          !reloadCommand &&
          workingFolderCommand === null &&
          decideCommand === null
            ? createTurnModel(this, {
                requestDependencies: options?.modelExecution?.requestDependencies,
                selection: frame.admittedModelSelection,
              })
            : undefined;
      } catch (error) {
        // Synchronization is backward-compatible/Models can fail before the inner Turn try Create. Only writing logs will allow the received input
        // No terminal, so desktop and phone cannot see errors; reuse the outcome, do not wait for synchronization, and do not change the original choice.
        frame.turnFailureHandled = true;
        const coreError = createTurnFailureError(error, turnAbortSignal, "Model creation failed");
        await appendTurnOutcomeEvent(this, {
          coreError,
          events,
          durationMs: Date.now() - turnStartedAtMs,
          turnPhase: "model_creation",
          inputId: options?.inputId,
          traceContext: turnTraceContext,
          fallbackMessage: "Model creation failed",
          logEvent: "turn.failed",
          logLabel: "Turn",
        });
        throw coreError;
      }
      let phaseStartedAt = startTurnPhase("context_initialization");
      if (this.contextInitialized) {
        // Memory deleted, corrected or hidden elsewhere since the last turn, or a new local date,
        // reloads the memory context first (specs/memory-review-corrections.md).
        await refreshProjectMemoryContext(this);
        const skillsBeforeTurn = this.skillLoadOutcome;
        // Skills turned off or on, added or edited since the last turn reach the task now, at its idle point
        // (specs/skill-catalog-idle-refresh.md); the prefix is rebuilt just below from the refreshed catalog.
        await refreshSkillCatalogAtIdle(this, turnTraceContext);
        // Extensions turned off or on in Settings withhold or restore their tools at the same idle point.
        await refreshRuntimeExtensionToolsAtIdle(this);
        // Skill files edited, added or removed since the last turn are used by this turn
        // (specs/reload-command.md, "Automatic skill reload").
        const skillNotice = await refreshSkillCatalogIfChanged(this, turnTraceContext, skillsBeforeTurn);
        if (skillNotice) {
          const noticeEvent = this.createEvent(
            SessionEventType.ContextReloaded,
            { summary: skillNotice },
            turnTraceContext,
          );
          await this.appendEvent(noticeEvent, turnTraceContext);
          events.push(noticeEvent);
        }
        // Browser memory the user deleted or hid since it was found leaves the history (specs/browser-memory.md).
        await redactRevokedBrowserMemoryHistory(this).catch(() => 0);
        restoreUntrustedIngestionMark(this);
        // Each follow-up model step actually takes place during this step's Model Re-projected Context;
        // Session Selection decides which future Model to create; it cannot be used as a fact.
        rebuildContextPrefix(this, { model: admittedModel });
      } else {
        // The first round of start already uses the admitted Model to build and install the complete Context, then rebuilds it again
        // will use the same Prefix for two consecutive structures. The uninitialized and initialized branches are interdependent; each model step is built only once.
        await this.ensureContextInitialized(turnTraceContext, admittedModel);
        await refreshProjectMemoryContext(this, { justInitialized: true });
        // A restored task's history may hold browser memory deleted while it was closed.
        await redactRevokedBrowserMemoryHistory(this).catch(() => 0);
        restoreUntrustedIngestionMark(this);
      }
      // FileChanged, ConfigChange and WorkspaceFolderAdded event sources follow the working folder.
      await syncRuntimeHookWatchers(this);
      completeTurnPhase("context_initialization", phaseStartedAt);
      throwIfTurnAborted(turnAbortSignal);
      phaseStartedAt = startTurnPhase("session_start_hooks");
      const sessionStartHookResult = await this.runSessionStartHooks(
        "startup",
        turnTraceContext,
        turnAbortSignal,
        admittedModel,
      );
      completeTurnPhase("session_start_hooks", phaseStartedAt);
      this.injectHookAdditionalContextIntoMessageHistory(
        HookEventName.SessionStart,
        sessionStartHookResult.additionalContexts,
      );

      if (compactInstructions !== null) {
        const compactModel = await applySubmissionExecutionState(
          this,
          frame.submissionIntent,
          turnTraceContext,
          options?.modelExecution,
          admittedModel,
        );
        return { kind: "completed", result: await this.executeManualCompact(
          input,
          compactInstructions,
          turnId,
          turnTraceContext,
          turnAbortSignal,
          options?.inputId,
          compactModel,
          parseCompactUpToMessageId(input) ?? undefined,
          parseCompactMode(input),
        ) };
      }
      if (workingFolderCommand !== null) {
        return { kind: "completed", result: await executeWorkingFolderCommand.call(
          this,
          input,
          workingFolderCommand,
          turnId,
          turnTraceContext,
          turnAbortSignal,
          options?.inputId,
        ) };
      }
      if (decideCommand !== null) {
        return { kind: "completed", result: await executeDecideCommand.call(
          this,
          input,
          decideCommand,
          attachments,
          frame.admittedModelSelection,
          turnId,
          turnTraceContext,
          turnAbortSignal,
          options?.inputId,
        ) };
      }
      if (privateShellMessage && !currentAiCapabilities(this).tools.orvletTools) {
        return { kind: "completed", result: await runLocalNoticeTurn(this, {
          input,
          turnId,
          traceContext: turnTraceContext,
          abortSignal: turnAbortSignal,
          ...(options?.inputId ? { inputId: options.inputId } : {}),
          logEvent: "composer_shell.private_refused",
          label: "Private shell command",
          produce: async () => PRIVATE_SHELL_EXTERNAL_AGENT_REPLY,
        }) };
      }
      if (resetCacheCommand) {
        return { kind: "completed", result: await executeResetCacheCommand.call(
          this,
          input,
          turnId,
          turnTraceContext,
          turnAbortSignal,
          options?.inputId,
        ) };
      }
      if (reloadCommand) {
        return { kind: "completed", result: await executeReloadCommand.call(
          this,
          input,
          turnId,
          turnTraceContext,
          turnAbortSignal,
          options?.inputId,
        ) };
      }
      if (handoffFileCommand !== null) {
        return {
          kind: "completed",
          result: await runLocalNoticeTurn(this, {
            input,
            turnId,
            traceContext: turnTraceContext,
            abortSignal: turnAbortSignal,
            ...(options?.inputId ? { inputId: options.inputId } : {}),
            logEvent: "state_file_handoff.completed",
            label: "State-file handoff",
            produce: async () => {
              const workspacePath = this.workspaceRoot || this.workingDirectory || process.cwd();
              const createdAt = this.now().toISOString();
              const brief = buildStateFileHandoffBrief({
                sourceTaskId: String(this.sessionId),
                workspacePath,
                ...(this.config.workspaceIdentity
                  ? { workspaceIdentity: String(this.config.workspaceIdentity) }
                  : {}),
                createdAt,
                trigger: "slash-command",
                goal: handoffFileCommand.note?.trim() || "Continue workspace session from verified state-file brief.",
                verifiedTestResults: [],
                editedFiles: [...this.readFileState.keys()].slice(0, 24),
                blockers: [],
                nextStep: handoffFileCommand.note?.trim() || "Continue from the verified state-file handoff brief.",
              });
              const relPath =
                handoffFileCommand.relativeFilePath?.trim() ||
                join(".orvlet", "handoffs", `${String(this.sessionId).slice(0, 32)}-handoff.md`);
              const handoffFilePath = join(workspacePath, relPath);
              const markdown = serializeStateFileHandoffMarkdown(brief);
              if (this.fileSystemPort?.writeTextFile) {
                await this.fileSystemPort
                  .writeTextFile({ path: handoffFilePath, content: markdown })
                  .catch(() => undefined);
              }
              return buildFreshSessionContinuationPrompt({
                brief,
                handoffFilePath,
                ...(handoffFileCommand.note ? { userNote: handoffFileCommand.note } : {}),
              });
            },
          }),
        };
      }
      if (rewindCommand !== null) {
        return { kind: "completed", result: await this.executeRewindCommand(
          input,
          rewindCommand,
          turnId,
          turnTraceContext,
          turnAbortSignal,
          options?.inputId,
        ) };
      }
  return { kind: "regular", admittedModel };
}
