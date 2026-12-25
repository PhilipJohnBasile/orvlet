import type { TurnBriefPreferences } from "@orvlet/shared/turn-briefs";
import type { ModelSelection } from "@orvlet/contracts";
import type {
  DeniedActionRetryTurnOptions,
  FastModeState,
  ResumeInterruptedTurnOptions,
  SetAdvisorModelResult,
  SetFastModeResult,
  SetTaskMemoryResult,
  SetTaskRoutingResult,
  SetTaskServiceTierResult,
  SubagentUserMessageResult,
  TaskMemoryState,
  UndoMemoryChangeResult,
} from "./runtime-method-types.js";
import type { TaskServiceTierSelection } from "@orvlet/contracts";
import type { TurnResult } from "./types.js";
import type { TraceContext } from "@orvlet/contracts";

/** Runtime methods of interrupted turns and the advisor model (specs/interrupted-turns.md, specs/advisor-model.md). */
export interface AgentRuntimeResilienceMethods {
  getPendingTurnBriefIds(): string[];
  getTurnBriefs(): TurnBriefPreferences;
  setTurnBriefsEnabled(enabled: boolean): Promise<void>;
  generateTurnBrief(messageIds: readonly string[], modelSource?: "recorded" | "task", interrupted?: boolean): Promise<void>;
  cancelTurnBrief(attemptId: string): void;
  setTurnBriefOwner(check: () => Promise<void>): void;
  /** The task's advisor model, or undefined when off. */
  getAdvisorModel(): ModelSelection | undefined;
  /** Validates, persists and applies the task's advisor model (null = off). */
  setAdvisorModel(selection: ModelSelection | null): Promise<SetAdvisorModelResult>;
  /** Model routing and review loops of the task, or undefined when off. */
  getTaskRouting(): import("@orvlet/shared/task-routing").TaskRoutingState | undefined;
  /** Validates, persists and applies the task's routing setting (null = off). */
  setTaskRouting(
    routing: import("@orvlet/shared/task-routing").TaskRouting | null,
  ): Promise<SetTaskRoutingResult>;
  /** Saves (or, with null, removes) the task's budget across every AI and child (row 3231). */
  setTaskAiBudget(budget: unknown): Promise<{ status: "applied"; budget: import("@orvlet/shared/ai-usage").AiTaskBudgetSetting | null }>;
  /** Turns suggestions of an AI for the next turn on or off for this task (row 3233). */
  setTaskAiSuggestions(enabled: boolean): Promise<{ status: "applied"; enabled: boolean }>;
  /** The per-task memory switch, or undefined when project memory is not available to the task. */
  getTaskMemory(): TaskMemoryState | undefined;
  /** Persists and applies the per-task memory switch (specs/instruction-controls.md). */
  setTaskMemoryEnabled(enabled: boolean): Promise<SetTaskMemoryResult>;
  /** Backward-compatible boolean view: true means priority; false means inherit. */
  getFastMode(): FastModeState;
  /** Persists and applies the legacy boolean alias (true = priority, false = inherit). */
  setTaskFastMode(enabled: boolean): Promise<SetFastModeResult>;
  /** The task's requested processing tier (specs/session-fast-mode.md). */
  getTaskServiceTier(): TaskServiceTierSelection;
  /** Persists and applies a per-task processing-tier selection. */
  setTaskServiceTier(selection: TaskServiceTierSelection): Promise<SetTaskServiceTierResult>;
  /** Restores the memory files a memory change touched (specs/agent-memory.md). */
  undoMemoryChange(changeId: string): Promise<UndoMemoryChangeResult>;
  /** One model-only turn that continues after an interrupted turn. */
  resumeInterruptedTurn(options: ResumeInterruptedTurnOptions): Promise<TurnResult>;
  /**
   * Consumes the user's denial of `toolCallId` for one fresh retry (specs/denied-action-retry.md);
   * throws `DeniedActionRetryRefusedError` when nothing may run.
   */
  admitDeniedActionRetry(
    toolCallId: string,
    actionDigest: string,
  ): Promise<import("../permission/denied-action-retry.js").AdmittedDeniedActionRetry>;
  /** The turn that runs an admitted retry once before the model is asked. */
  runDeniedActionRetryTurn(
    retry: import("../permission/denied-action-retry.js").AdmittedDeniedActionRetry,
    options?: DeniedActionRetryTurnOptions,
  ): Promise<TurnResult>;
  /** The user's message to one of this task's subagents: steers it or resumes it (specs/agent-teams.md). */
  messageSubagent(input: { childSessionId: string; message: string; traceContext?: TraceContext }): Promise<SubagentUserMessageResult>;
  /** When the provider last sent a body chunk of this session's streamed model response. */
  getLastProviderStreamActivityAt(): number | undefined;
}
