import { desktopSkillListing } from "./desktop-skill-listing.js";
import { projectInterviewTools } from "../../project-interview/runtime.js";
import { assertTaskAiBudgetAllowsNewWork } from "../task-ai-budget.js";
import { takeToolStep } from "../tool-step-budget.js";
import {
  CompactPhase,
  CompactReason,
  createMessageId,
  traceContextToLogContext,
  TurnMachineImpl,
} from "../deps.js";
import {
  buildRuntimeModeReminderBody,
  buildPlanModeExitReminderBody,
  buildRuntimeOutputStyleReminderBody,
  buildTodoReminderBody,
  buildRuntimeProviderRequestMessages,
  createCompactRapidRefillError,
  recordPromptSnapshot,
  throwIfTurnAborted,
  shouldBuildTodoReminder,
  describeWithheldToolsForTurn,
} from "../helpers/index.js";
import {
  systemReminderAttachmentEntry,
  todoReminderRuntimeMetadata,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import {
  getRuntimeDeferredTools,
  getRuntimeLoadedDeferredToolNames,
  rebuildToolSearchIndex,
  resolveOfferedToolNames,
  setRuntimeToolSearchHiddenTools,
} from "../helpers/tool-search.js";
import { toolAdditionEntryToAdd } from "../helpers/tool-additions.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { runModelBackedTurnStep } from "./turn-model-step.js";
import { applyPendingContextRewind } from "./context-rewind.js";
import { maybeReanchorOriginalRequest } from "../helpers/reanchor.js";
import { applyTaskRouteForStep } from "../task-routing.js";
import { expandContextForStep } from "./context-expansion.js";
import { applyContextLimitForStep } from "./context-limit.js";
import { alwaysInstructionsEntryToAdd } from "./always-instructions.js";
import { withLocalReplyGuidance } from "./local-reply-format.js";
import { designOutlineEntryForTurn } from "../../design-outline/runtime.js";
import { capabilitySelectionEntryToAdd, selectTurnCapabilities } from "./capability-selection.js";
import {
  AUTOMATION_MUTATION_TOOL_NAMES,
  evaluateRapidRefill,
  isAutomationMutationRestrictedTurn,
  MAX_CONSECUTIVE_RAPID_REFILLS,
  RAPID_REFILL_TOOL_TURN_THRESHOLD,
  recordCompactHistoryRound,
  recordCompactSuccess,
} from "./turn-loop-state.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import { applyDelegationMode, effectiveDelegationMode } from "../../subagent/delegation.js";
import { FORK_GATED_TOOL_NAMES } from "../fork-prefix.js";
import { isSkillReattachEntry, takeSkillReattachEntry } from "../skill-reattach.js";
import { modelWithSkillEffort, skillDisallowedTools } from "../skill-effects.js";
import {
  appendTurnRequestEntries,
  commitTurnRequestEntries,
  filterTurnLocalRequestEntries,
  restoreOutputTokenRecoveryModel,
} from "./turn-output-token-continuation.js";
import { formatKeyedInstructionUpdate } from "../../plugin-reference/keyed-instructions.js";
import { buildOutputInstructions } from "../runOutput.js";

export async function runRegularTurnLoop(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
): Promise<void> {
  while (true) {
    throwIfTurnAborted(state.turnAbortSignal);
    // A budget on the task, across every AI and child, stops new work with its reason (row 3231): checked before the turn's
    // first model request, inside the loop, so the stop is an ordinary visible turn error.
    if (state.modelStepCount === 0) await assertTaskAiBudgetAllowsNewWork(this, "turn", state.turnTraceContext);
    const outputTokenRecoveryActive = state.turnRequestState.outputTokenContinuationCount > 0;
    if (!outputTokenRecoveryActive) {
      restoreOutputTokenRecoveryModel(state);
    }
    // The guide is allowed to set this single diagnosis for a complete tool result batch; the ordinary queue is not included.
    // The model roundtrip is consumed to avoid future turn errors in the current product turn.
    const drainedSteerForNextRequest = state.drainedSteerForNextRequest;
    state.drainedSteerForNextRequest = undefined;

    if (state.modelStepCount > 0 && !outputTokenRecoveryActive) {
      const drainedRuntimeCommands = await this.drainPendingRuntimeCommandsForActiveLoop();
      state.backgroundSubagentResultConsumed ||=
        drainedRuntimeCommands.backgroundSubagentResultConsumed;
      state.workflowResultConsumed ||= drainedRuntimeCommands.workflowResultConsumed;
      appendTurnRequestEntries(state.turnRequestState, drainedRuntimeCommands.runtimeEntries);
      if (drainedRuntimeCommands.drained > 0) {
        state.repeatedToolCallSignature = undefined;
        state.repeatedToolCallStreakCount = 0;
        state.repeatedFailedToolSignature = undefined;
        state.repeatedFailedToolStreakCount = 0;
        state.repeatedToolFailureLimitReached = false;
      }
    }

    // A rewind the agent asked for is applied after commands drain, before compaction checks
    // (specs/context-rewind-tools.md).
    applyPendingContextRewind(this, state.turnRequestState);
    // The model of this step (specs/model-routing-and-review-loops.md), decided before compaction
    // checks, the tool list and the context prefix, which all follow the step's model.
    if (!outputTokenRecoveryActive) {
      await applyTaskRouteForStep(this, state);
      throwIfTurnAborted(state.turnAbortSignal);
    }
    const compactPhase =
      state.modelStepCount === 0 ? CompactPhase.PreRequest : CompactPhase.MidTurn;
    applyContextLimitForStep(this, state);
    await expandContextForStep(this, state);
    throwIfTurnAborted(state.turnAbortSignal);
    await this.microcompactIfNeeded(state.turnTraceContext, state.events, state.turnAbortSignal, {
      model: state.model,
      modelStepIndex: state.modelStepCount,
      phase: compactPhase,
      turnRequestState: state.turnRequestState,
    });
    throwIfTurnAborted(state.turnAbortSignal);

    const rapidRefill = evaluateRapidRefill(state.compactTracking);
    const autoCompactOutcome = await this.autoCompactIfNeeded(
      state.turnTraceContext,
      state.events,
      state.turnAbortSignal,
      {
        compactReason: CompactReason.ContextLimit,
        modelStepIndex: state.modelStepCount,
        phase: compactPhase,
        rapidRefill,
        model: state.model,
        turnRequestState: state.turnRequestState,
      },
    );
    if (autoCompactOutcome === "rapid_refill_blocked") {
      throw createCompactRapidRefillError({
        consecutiveRapidRefills: rapidRefill.consecutiveRapidRefills,
        maxConsecutiveRapidRefills: MAX_CONSECUTIVE_RAPID_REFILLS,
        toolTurnThreshold: RAPID_REFILL_TOOL_TURN_THRESHOLD,
        toolTurnsSinceCompact: rapidRefill.toolTurnsSinceCompact,
      });
    }
    if (autoCompactOutcome === "compacted") {
      recordCompactSuccess(state, rapidRefill);
      recordCompactHistoryRound(state);
    }
    throwIfTurnAborted(state.turnAbortSignal);

    await this.initializeMcp(state.turnTraceContext);
    throwIfTurnAborted(state.turnAbortSignal);
    // A skill loaded in this turn removes tools and may ask for an effort until the turn ends (row 1834).
    // Keep the stepped-down recovery effort intact while output-token recovery is active.
    if (!outputTokenRecoveryActive) {
      state.model = modelWithSkillEffort(this, state.model);
    }
    const turnDisallowedTools = buildTurnDisallowedTools(state, [...this.taskDisabledMcpToolNames(), ...skillDisallowedTools(this)]);
    // Read the full registered set with no turn-local hidden list (a previous turn's list must not
    // narrow this one), then apply this turn's list below. getTools reflects the hidden list, and the
    // inspector's withheld report must name the tools this turn removed from the full set.
    setRuntimeToolSearchHiddenTools(this, null);
    const registeredTools = this.getTools(state.model);
    // When automation is sent to an active session or re-enters recovery, the entry metadata may not be carried.
    // loop state; but queryId is still automation-*. The provider boundary must hard-filter on queryId.
    // The automation writes the tool; otherwise the model will first see it and create, modify, or delete the task definition.
    // Hidden tools are removed before tool search plans the step, so ToolSearch's index never
    // lists them (specs/provider-neutral-models.md "Tool search").
    setRuntimeToolSearchHiddenTools(this, turnDisallowedTools);
    // Tools and skills for this request are chosen once, before the first step's tool list
    // (specs/provider-neutral-models.md, "Automatic selection per request").
    applyProfileToolStepLimit(this, state);
    const textOnlyStep =
      state.automationCreateLimitReached ||
      state.toolStepLimitReached ||
      state.repeatedToolFailureLimitReached;
    let stepRegisteredTools = registeredTools;
    if (state.turnCapabilitySelection === undefined && !textOnlyStep) {
      state.turnCapabilitySelection = await selectTurnCapabilities(this, state);
      // Selection marks deferred tools loaded; the full-set read above planned ToolSearch before
      // that, so plan the step's list again or a selected tool would only arrive at the next step
      // (specs/provider-neutral-models.md, "Automatic selection per request"). The first read
      // still names the full set for the withheld report below.
      stepRegisteredTools = this.getTools(state.model);
    }
    const delegationMode = effectiveDelegationMode(state.subagentDelegation, this.config.subagents?.delegation);
    const filteredTools = textOnlyStep
      ? []
      : applyDelegationMode(
          turnDisallowedTools
            ? stepRegisteredTools.filter((tool) => !turnDisallowedTools.has(tool.name))
            : stepRegisteredTools,
          delegationMode,
        );
    // getTools planned ToolSearch's index before this turn's hidden tools were recorded; rebuild
    // it from the hidden-filtered deferrable set so a hidden deferred tool is never listed.
    let tools = turnDisallowedTools
      ? rebuildToolSearchIndex(filteredTools, getRuntimeDeferredTools(this))
      : filteredTools;
    if (!textOnlyStep) tools = await projectInterviewTools(this, state, tools);
    // The request inspector lists which registered tools this turn withheld and why
    // (specs/turn-tool-withholding.md). A budget-limited text-only step offers nothing, which is
    // not withholding: leave the report empty there.
    state.withheldTools = textOnlyStep
      ? undefined
      : describeWithheldToolsForTurn({
          registeredToolNames: registeredTools.map((tool) => tool.name),
          withheld: turnDisallowedTools,
          sources: {
            user: state.toolDisallowlist,
            disabledConnectors: this.taskDisabledMcpToolNames(),
            skills: skillDisallowedTools(this),
            automationMutation: isAutomationMutationRestrictedTurn(state) ? AUTOMATION_MUTATION_TOOL_NAMES : [],
          },
        });
    // Only these tools may run for this step's calls, whatever the model names
    // (specs/tool-approvals.md "Only offered tools run").
    state.offeredToolNames = resolveOfferedToolNames(
      tools,
      getRuntimeDeferredTools(this),
      turnDisallowedTools,
    );
    // A fork child's list still carries the dispatch tools (the parent's prefix, then its own
    // extras), but none of them may run while the seed is held (specs/forked-subagents.md
    // "3. The tool list"); a dropped seed continues as an ordinary subagent.
    if (this.config.forkPrefix && this.forkPrefixDropped !== true) {
      const offered = new Set(state.offeredToolNames);
      for (const name of FORK_GATED_TOOL_NAMES) offered.delete(name);
      state.offeredToolNames = offered;
    }
    if (!outputTokenRecoveryActive) {
      const listing = desktopSkillListing(this, state.turnRequestState.entries, tools);
      if (listing) commitTurnRequestEntries(this, state.turnRequestState, [listing]);
    }
    if (!outputTokenRecoveryActive && this.needsPlanModeExitReminder) {
      this.needsPlanModeExitReminder = false;
      commitTurnRequestEntries(this, state.turnRequestState, [
        systemReminderAttachmentEntry("plan_mode_exit", buildPlanModeExitReminderBody()),
      ]);
    }
    const runtimeModeReminderBody = outputTokenRecoveryActive
      ? null
      : buildRuntimeModeReminderBody(
          state.turnRequestState.entries,
          this.getMode(),
          this.getPlanEnabled(),
        );
    if (runtimeModeReminderBody) {
      commitTurnRequestEntries(this, state.turnRequestState, [
        systemReminderAttachmentEntry("runtime_mode", runtimeModeReminderBody),
      ]);
    }
    if (
      !outputTokenRecoveryActive &&
      tools.some((tool) => tool.name === "TodoWrite") &&
      shouldBuildTodoReminder(state.turnRequestState.entries)
    ) {
      const currentTodos = await this.readSessionTodosForContext(state.turnTraceContext);
      const reminderBody = buildTodoReminderBody(currentTodos);
      commitTurnRequestEntries(this, state.turnRequestState, [
        systemReminderAttachmentEntry("todo_reminder", reminderBody),
      ]);
      await this.persistSyntheticUserNoticeForSession({
        messageID: createMessageId(),
        metadata: { runtimeMessage: todoReminderRuntimeMetadata() },
        sessionId: this.sessionId,
        source: "todo_reminder",
        text: reminderBody,
        traceContext: state.turnTraceContext,
      });
    }
    const outputStyleReminderBody =
      state.modelStepCount === 0
        ? buildRuntimeOutputStyleReminderBody(state.turnOutputStyle)
        : null;
    if (outputStyleReminderBody) {
      // output_style is a provider-visible runtime attachment for the current turn,
      // The memory history request needs to enter the growth path; but don't drop the session.
      commitTurnRequestEntries(this, state.turnRequestState, [
        systemReminderAttachmentEntry("output_style", outputStyleReminderBody),
      ]);
    }
    // Every-turn instructions and the capability selection are added to the history once per turn
    // and never moved or removed afterwards, so the history before earlier replies stays unchanged
    // for prompt caches and replayed thinking (specs/anthropic-5x-compatibility.md "Per-turn reminders").
    if (!state.turnRemindersCommitted && !outputTokenRecoveryActive) {
      state.turnRemindersCommitted = true;
      const reminders = [
        alwaysInstructionsEntryToAdd(state.turnRequestState.entries, state.turnAlwaysInstructions),
        capabilitySelectionEntryToAdd(state.turnCapabilitySelection),
        await designOutlineEntryForTurn(this, state.turnRequestState.entries, { state, traceContext: state.turnTraceContext }),
        ...(state.outputSchema
          ? [systemReminderAttachmentEntry("structured_output", buildOutputInstructions(state.outputSchema))]
          : []),
      ].filter((entry): entry is RuntimeMessageEntry => entry !== undefined);
      commitTurnRequestEntries(this, state.turnRequestState, reminders);
    }
    // Deferred tools loaded since the last request are activated by a history entry at this point
    // (specs/anthropic-5x-compatibility.md "Deferred tools").
    if (state.model.deferredToolActivation === true && !outputTokenRecoveryActive) {
      const addition = toolAdditionEntryToAdd(state.turnRequestState.entries, getRuntimeLoadedDeferredToolNames(this));
      if (addition) commitTurnRequestEntries(this, state.turnRequestState, [addition]);
    }
    if (!outputTokenRecoveryActive) {
      // After a compaction the loaded skills' bodies return (specs/skill-reattach-after-compaction.md).
      const skillEntry = takeSkillReattachEntry(this, this.skillLoadOutcome?.skills);
      if (skillEntry) {
        state.turnRequestState.entries = state.turnRequestState.entries.filter((entry) => !isSkillReattachEntry(entry));
        commitTurnRequestEntries(this, state.turnRequestState, [skillEntry]);
      }
    }
    // Row 3021: after a long tool trajectory, put the original request immediately before this
    // request. Appended to the turn's request entries only; the persisted history is untouched.
    maybeReanchorOriginalRequest(this, state);
    // Row 2694: a plugin's instruction change since the last step is appended once, after the
    // latest tool result or user message. Nothing is added when nothing changed, and earlier text is
    // never edited, so the provider's cached prompt prefix stays byte-identical
    // (specs/plugin-keyed-instructions.md).
    if (!outputTokenRecoveryActive) {
      const instructionUpdate = this.pluginInstructions.takeUpdate();
      const instructionReminder = formatKeyedInstructionUpdate(instructionUpdate);
      if (instructionReminder !== undefined) {
        commitTurnRequestEntries(this, state.turnRequestState, [
          systemReminderAttachmentEntry("plugin_instructions", instructionReminder),
        ]);
      }
    }
    const requestEntries = state.turnRequestState.entries;
    // Record the rendered leading system prompt messages once per main-session model + profile so
    // cold resumes and app upgrades keep byte-identical system prompt prefixes.
    await recordPromptSnapshot(this, {
      model: state.model,
      modelSelectionScope: state.modelSelectionScope,
      entries: requestEntries,
      traceContext: state.turnTraceContext,
    });
    // The provider-visible user ordering projection will ultimately change the latest user point,
    // cache-control must be set uniformly in the projection, avoiding raw synthetic entries capturing the cache point.
    const providerEntries = outputTokenRecoveryActive || drainedSteerForNextRequest || !tools.length
      ? requestEntries
      : withLocalReplyGuidance(this, state, requestEntries);
    const providerProjection = buildRuntimeProviderRequestMessages(this, {
      entries: providerEntries,
      applyCacheControl: true,
      model: state.model,
    });
    const { messages } = providerProjection;
    const recordableEntries = filterTurnLocalRequestEntries(requestEntries);
    const recordableProjection =
      recordableEntries === providerEntries
        ? providerProjection
        : buildRuntimeProviderRequestMessages(this, {
            entries: recordableEntries,
            applyCacheControl: true,
            model: state.model,
          });
    state.turnMachine = new TurnMachineImpl(
      state.turnMachine.startModelRequest(
        `${state.model.providerId}/${state.model.modelId}`,
        recordableProjection.messages,
      ),
    );

    // Production package needs to be known Turn Has it passed provider The limit; here only the request metadata is recorded,
    // Not recorded prompt, The content of the message or streaming chunk, Avoid disclosure of content and control the logs.
    this.logger?.info("Model request started", {
      ...traceContextToLogContext(state.turnTraceContext),
      event: "model.request.started",
      module: "core.runtime",
      status: "started",
      messageCount: messages.length,
      iteration: state.toolCallCount === 0 ? 0 : Math.ceil(state.toolCallCount / 10),
    });

    const result = await runModelBackedTurnStep.call(this, state, {
      drainedSteerForNextRequest,
      latestRealUserMessageIndex: providerProjection.diagnostics.latestRealUserMessageIndex,
      messages,
      sourceEntries: providerProjection.sourceEntries,
      requestEntries,
      recordedMessages: recordableProjection.messages,
      tools,
    });

    if (result === "break") {
      break;
    }
  }
}

/**
 * A profile's bound on tool steps (specs/dots.md, "Bounded runs"): every model step of the run (this
 * turn and the children it starts) takes one step from the shared budget; once it is spent, the
 * next step is offered no tools and is told to report now.
 */
function applyProfileToolStepLimit(runtime: AgentRuntimeInternal, state: RegularTurnLoopState): void {
  const budget = state.toolStepBudget;
  if (state.toolStepLimitReached || !budget || takeToolStep(budget)) return;
  state.toolStepLimitReached = true;
  runtime.logger?.info("Profile tool-step limit reached; the last step has no tools", {
    event: "profile.tool_step_limit.reached",
    module: "core.runtime",
    status: "completed",
    maxToolSteps: budget.limit,
  });
  const lagWarning = runtime.evidenceLedger?.evaluateTurnBudgetWarning();
  const limitReminder = lagWarning
    ? `${buildToolStepLimitReminder(budget.limit)}\n${lagWarning.message}`
    : buildToolStepLimitReminder(budget.limit);
  commitTurnRequestEntries(runtime, state.turnRequestState, [
    systemReminderAttachmentEntry("tool_step_limit", limitReminder),
  ]);
}

export function buildToolStepLimitReminder(maxToolSteps: number): string {
  return `This run has used its ${maxToolSteps} tool steps. No tools are available now. Write your final report from what you already found.`;
}

function buildTurnDisallowedTools(
  state: RegularTurnLoopState,
  taskDisabledMcpTools: readonly string[] = [],
): Set<string> | null {
  // Tools of MCP servers this task turned off (specs/composer-controls.md) are hidden and refused.
  const tools = new Set([...(state.toolDisallowlist ?? []), ...taskDisabledMcpTools]);
  if (isAutomationMutationRestrictedTurn(state)) {
    // Time-to-time task execution rounds should only run tasks prompt, They cannot manage their own definitions.
    // retain CronList read-only queries;all mutation in provider The request for unification of borders is hidden.
    for (const toolName of AUTOMATION_MUTATION_TOOL_NAMES) {
      tools.add(toolName);
    }
  }
  return tools.size > 0 ? tools : null;
}
