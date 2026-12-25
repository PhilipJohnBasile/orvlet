import { briefState } from "../turn-briefs/state.js";
import { generateTurnBrief, cancelTurnBriefs, setTurnBriefsEnabled } from "../turn-briefs/generation.js";
// Installs the runtime methods of interrupted turns and the advisor model
// (specs/interrupted-turns.md, specs/advisor-model.md) on the AgentRuntime prototype.
import type { ModelSelection, TaskServiceTierSelection } from "@orvlet/contracts";
import { getAdvisorModelSelection, setAdvisorModelSelection } from "../advisor.js";
import type { TaskRouting } from "@orvlet/shared/task-routing";
import { getTaskRouting, setTaskRoutingSetting } from "../task-routing.js";
import { setTaskAiBudget, setTaskAiSuggestions } from "../task-ai-budget.js";
import { resumeInterruptedTurn } from "../interruption-resume.js";
import { admitDeniedActionRetry, runDeniedActionRetryTurn } from "../denied-action-retry-turn.js";
import { getTaskMemoryState, setTaskMemorySelection } from "../task-memory.js";
import {
  getFastMode,
  getTaskServiceTier,
  setFastModeSelection,
  setTaskServiceTierSelection,
} from "../fast-mode.js";
import { undoMemoryChange } from "../memory-undo.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { sendUserMessageToSubagent } from "../subagent-user-message.js";

export function installAgentRuntimeResilienceMethods(proto: Record<string, unknown>): void {
  proto.resumeInterruptedTurn = resumeInterruptedTurn;
  // One fresh retry of a user-denied action (specs/denied-action-retry.md).
  proto.admitDeniedActionRetry = admitDeniedActionRetry;
  proto.runDeniedActionRetryTurn = runDeniedActionRetryTurn;
  proto.getPendingTurnBriefIds = function(this: AgentRuntimeInternal) { return [...briefState(this).jobs.values()].flatMap((job) => job.brief ? [job.brief.attemptId] : []); };
  proto.getTurnBriefs = function(this: AgentRuntimeInternal) { return { ...briefState(this).preferences }; };
  proto.setTurnBriefsEnabled = function(this: AgentRuntimeInternal, enabled: boolean) { return setTurnBriefsEnabled(this, enabled); };
  proto.generateTurnBrief = function(this: AgentRuntimeInternal, ids: readonly string[], modelSource?: "recorded" | "task", interrupted?: boolean) { return generateTurnBrief(this, ids, { modelSource, interrupted }); };
  proto.cancelTurnBrief = function(this: AgentRuntimeInternal, attemptId: string) { cancelTurnBriefs(this, attemptId); };
  proto.setTurnBriefOwner = function(this: AgentRuntimeInternal, check: () => Promise<void>) { briefState(this).ownerCheck = check; };
  proto.getAdvisorModel = function getAdvisorModel(this: AgentRuntimeInternal) {
    return getAdvisorModelSelection(this);
  };
  proto.setAdvisorModel = function setAdvisorModel(
    this: AgentRuntimeInternal,
    selection: ModelSelection | null,
  ) {
    return setAdvisorModelSelection(this, selection);
  };
  // Model routing and review loops (specs/model-routing-and-review-loops.md).
  proto.getTaskRouting = function getTaskRoutingMethod(this: AgentRuntimeInternal) {
    return getTaskRouting(this);
  };
  proto.setTaskRouting = function setTaskRoutingMethod(
    this: AgentRuntimeInternal,
    routing: TaskRouting | null,
  ) {
    return setTaskRoutingSetting(this, routing);
  };
  // A budget on the task across every AI and child (row 3231).
  proto.setTaskAiBudget = function setTaskAiBudgetMethod(this: AgentRuntimeInternal, budget: unknown) {
    return setTaskAiBudget(this, budget);
  };
  proto.setTaskAiSuggestions = function setTaskAiSuggestionsMethod(this: AgentRuntimeInternal, enabled: boolean) {
    return setTaskAiSuggestions(this, enabled);
  };
  // Per-task memory switch (specs/instruction-controls.md).
  proto.getTaskMemory = function getTaskMemory(this: AgentRuntimeInternal) {
    return getTaskMemoryState(this);
  };
  proto.setTaskMemoryEnabled = function setTaskMemoryEnabled(this: AgentRuntimeInternal, enabled: boolean) {
    return setTaskMemorySelection(this, enabled);
  };
  // Per-task request speed choice (specs/session-fast-mode.md).
  proto.getFastMode = function getFastModeMethod(this: AgentRuntimeInternal) {
    return getFastMode(this);
  };
  proto.setTaskFastMode = function setTaskFastMode(this: AgentRuntimeInternal, enabled: boolean) {
    return setFastModeSelection(this, enabled);
  };
  proto.getTaskServiceTier = function getTaskServiceTierMethod(this: AgentRuntimeInternal) {
    return getTaskServiceTier(this);
  };
  proto.setTaskServiceTier = function setTaskServiceTierMethod(
    this: AgentRuntimeInternal,
    selection: TaskServiceTierSelection,
  ) {
    return setTaskServiceTierSelection(this, selection);
  };
  // Undo of a memory change shown in the conversation (specs/agent-memory.md).
  proto.undoMemoryChange = function (this: AgentRuntimeInternal, changeId: string) {
    return undoMemoryChange(this, changeId);
  };
  // Roster steer/revive from the desktop (specs/agent-teams.md).
  proto.messageSubagent = function messageSubagent(
    this: AgentRuntimeInternal,
    input: Parameters<AgentRuntimeInternal["messageSubagent"]>[0],
  ) {
    return sendUserMessageToSubagent(this, input);
  };
  proto.getLastProviderStreamActivityAt = function getLastProviderStreamActivityAt(
    this: AgentRuntimeInternal,
  ) {
    return this.lastProviderStreamActivityAt;
  };
}
