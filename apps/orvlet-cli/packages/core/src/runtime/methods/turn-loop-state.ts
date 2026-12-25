import type {
  CompactPhase,
  CompactReason,
  MessageId,
  ModelStreamRecoveryStatus,
  Model,
  OutputStylePromptConfig,
  SessionEvent,
  TraceContext,
  TraceId,
  TurnId,
} from "../deps.js";
import type { ActiveTurnSteeringState } from "../types.js";
import type { SessionGoal, SubagentRunOptions } from "@orvlet/contracts";
import type { RunBudget } from "@orvlet/shared/model-cost";
import type { DrainedPendingInputDiagnostics } from "../types.js";
import type { TurnMachineImpl } from "../deps.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import type { FeedbackReportReminderState } from "./feedback-report-reminder.js";
import type { ToolReflectionState } from "./tool-reflection.js";

export type PendingStreamRecoveryRequest = ModelStreamRecoveryStatus;

export const RAPID_REFILL_TOOL_TURN_THRESHOLD = 3;
export const MAX_CONSECUTIVE_RAPID_REFILLS = 3;
export const AUTOMATION_MUTATION_TOOL_NAMES = ["CronCreate", "CronUpdate", "CronDelete"] as const;
const AUTOMATION_QUERY_ID_PREFIX = "automation-";
/**
 * - SendMessage / Workflow: moves the idle turn's modelExecution out of the restart Agent (SendMessage keeps running;
 *   the child completes the Agent; Workflow is a derived script based on the parent session's permanent selection.
 *
 * Independent turns are never included in AUTOMATION_MUTATION_TOOL_NAMES—the cron automation turn is explicitly released
 */

export interface CompactLoopTracking {
  consecutiveRapidRefills: number;
  toolTurnsSinceCompact: number;
}

export interface RapidRefillDecision {
  consecutiveRapidRefills: number;
  shouldBlock: boolean;
  toolTurnsSinceCompact: number;
}

export type CompactAttemptOutcome = "skipped" | "compacted" | "failed";

export type AutoCompactOutcome = CompactAttemptOutcome | "rapid_refill_blocked";

export interface AutoCompactLoopContext {
  compactReason: CompactReason;
  modelStepIndex: number;
  phase: CompactPhase;
  rapidRefill: RapidRefillDecision;
  model: Model;
  turnRequestState: TurnRequestState;
}

export interface ReactiveCompactLoopContext {
  activeEntries?: readonly RuntimeMessageEntry[];
  modelStepIndex: number;
  model: Model;
  rapidRefillCount: number;
  turnRequestState: TurnRequestState;
}

export interface TurnRequestState {
  entries: readonly RuntimeMessageEntry[];
  outputTokenContinuationCount: number;
  initialOutputReasoningLevel?: string;
}

export interface RegularTurnLoopState {
  activeTurn?: ActiveTurnSteeringState;
  /** Host admission is the explicit entry automation identity; it cannot be guessed from permanent task metadata. */
  automationId?: string;
  /** Host admission is the identity of the open-time task; automationId cannot be guessed from permanent metadata. */
  /** After the CronCreate limit, the user turn is permanently cut over to pure-text responses, prohibiting the model from recovering itself. */
  automationCreateLimitReached?: boolean;
  /**
   * The profile's `maxToolSteps` was reached in this turn (specs/dots.md, "Bounded runs"): the next
   * step is offered no tools, its tool calls are ignored and its text ends the turn.
   */
  toolStepLimitReached?: boolean;
  anomalyWarningsInjected: number;
  /** Whether this is a source of consumption for subagent notifications of background results. */
  backgroundSubagentResultConsumed: boolean;
  /** Whether this is a source of consumption for workflow (dynamic-workflow run) background notifications. */
  workflowResultConsumed: boolean;
  compactTracking?: CompactLoopTracking;
  currentUserMessageId: MessageId;
  drainedSteerForNextRequest?: DrainedPendingInputDiagnostics;
  events: SessionEvent[];
  /** Derived from this turn's completed tool results; never persisted or inherited by another turn. */
  feedbackReportReminder?: FeedbackReportReminderState;
  /** specs/agent-loop-reanchor.md: re-anchor reminders inserted in this turn (row 3021). */
  reanchorAnchors?: number;
  /** Approximate tokens of tool observations committed in this turn (row 3021). */
  toolOutputTokens?: number;
  /** specs/tool-reflection.md: this turn's reflection count; never inherited by another turn. */
  toolReflection?: ToolReflectionState;
  /** specs/evidence-conditioned-execution.md: bounded completion-claim checks in this turn. */
  evidenceCompletionCheckCount?: number;
  input: string;
  /** Caller-supplied JSON Schema active for this turn (specs/typed-turn-outputs.md). */
  outputSchema?: Record<string, unknown>;
  /** Explicit turn origin for structural capability attenuation (row #3453). */
  turnOrigin?: import("@orvlet/shared/dec2026-audit-hardening").TurnOrigin;
  modelResponse: string;
  /** This round is fixed for callable models; configuration changes only affect Loop instances created later. */
  model: Model;
  /** execution indicates the current Active Model cannot accompany the loop's guide rewrite. */
  modelSelectionScope?: "execution";
  /** Fallback models tried in this turn (specs/provider-neutral-models.md "Model fallback"). */
  modelFallback?: import("../runtime-method-types.js").TurnModelFallbackState;
  // Model routing and review loops (specs/model-routing-and-review-loops.md).
  /** The task's own model for this turn (the worker/editor); routing switches away from and back to it. */
  routingBaseModel?: Model;
  /** Whether this user turn was admitted as a lead turn. */
  leadTurn?: boolean;
  /** Routed models built in this turn; null marks a model that could not be built (skipped). */
  routedModels?: Map<string, Model | null>;
  /** The step index routing last decided; a repeated step (fallback, image offload) keeps its model. */
  lastRoutedStepIndex?: number;
  /** Set after a refusal was retried: the rest of the turn runs on this model. */
  refusalRetryModel?: Model;
  // Shadow-first adaptive routing (specs/shadow-adaptive-routing-row1545.md).
  /** Model switches the adaptive policy made in this turn (its switch budget). */
  adaptiveSwitches?: number;
  /** The last decision point of this turn, resolved with that step's outcome at the next one. */
  adaptivePreviousStep?: { step: number; model: { providerId: string; modelId: string } };
  /** Consecutive failed steps in this turn, per adaptive model key. */
  adaptiveFailureStreaks?: Record<string, number>;
  // Live predictive routing (row 1595): first-turn inputs, set at loop creation.
  /** The submission explicitly picked a model different from the task's admitted selection. */
  manualModelPick?: boolean;
  /** Attachment counts of this turn's input, for local request classification. */
  inputAttachmentCounts?: { total: number; images: number; pdfs: number };
  // Confidence parts (specs/confidence-aware-handoff.md, specs/confidence-step-pruning.md).
  /** Set after a confidence handoff: the rest of the turn runs on this model. */
  confidenceHandoffModel?: Model;
  /** Steps pruned (sampled again) in this turn. */
  confidencePrunes?: number;
  /** The "no confidence signal" receipt was recorded in this turn. */
  confidenceNoSignalNoted?: boolean;
  /** The last kept step's token confidence, for calibration from the advisor's verdict. */
  lastStepConfidence?: { model: { providerId: string; modelId: string }; confidence: number };
  /** Self-critique rounds that sent violations back in this turn. */
  selfCritiqueRounds?: number;
  /** Advisor review blocks in this turn. */
  advisorReviewBlocks?: number;
  /** Core Server frontend child selection override; prefer profile inheritance from the parent model. */
  subagentModelOverride?: SubagentRunOptions["modelOverride"];
  modelStepCount: number;
  /** The run-wide budget this turn draws from (specs/dots.md, "Bounded runs"). */
  toolStepBudget?: import("../types.js").ToolStepBudget;
  /** Number of permanent-history assistant/compact artifacts after the current query is successfully written to provider. */
  historyRoundCount: number;
  reactiveCompactAttemptedInCurrentModelStep: boolean;
  repeatedToolCallSignature?: string;
  repeatedToolCallStreakCount: number;
  repeatedFailedToolSignature?: string;
  repeatedFailedToolStreakCount?: number;
  repeatedFailedToolLastModelTurn?: number;
  repeatedToolFailureLimitReached?: boolean;
  pendingStreamRecoveryRequest?: PendingStreamRecoveryRequest;
  stopHookContinuationCount: number;
  /** Finally Success product turn of raw transcript The point of start; only confirming no longer continue Time is valuable. */
  stableProductStartMessageId?: MessageId;
  /** Finally Success assistant boundary; and stableProductStartMessageId The appearance. */
  stableBoundaryAssistantMessageId?: MessageId;
  streamRecoveryRetryCount: number;
  /** Stream rule firings in this turn (specs/stream-rules.md); absent means none. */
  streamRuleFirings?: number;
  /** Steps the loop monitor stopped in this turn (specs/loop-monitor.md); at most one. */
  loopMonitorStops?: number;
  tokenCount: number;
  /** Priced cost of this turn's main requests (specs/model-cost-and-budgets.md). */
  turnCostUsd?: number;
  /** The goal this turn runs for, as accounted at turn start; its budget is checked per request. */
  budgetTarget?: SessionGoal;
  /** The automation run's budget, read once per turn; null when it has none. */
  automationBudget?: RunBudget | null;
  /** Start of the window in which child sessions' usage counts toward this turn's budgets. */
  budgetWindowStartedAt?: number;
  toolCallCount: number;
  /** current Turn of provider-local history; Turn Released directly after the end. */
  turnRequestState: TurnRequestState;
  /** current turn Not to provider the instrument name exposed; registry It remains to be kept for the execution of the border to do deep-screen tests. */
  toolDisallowlist?: readonly string[];
  /** The registered tools this turn withheld from the request, with reasons (specs/turn-tool-withholding.md). */
  withheldTools?: readonly import("../helpers/turn-withheld-tools.js").WithheldToolReportEntry[];
  /** This turn's delegation mode; absent uses the task's setting. */
  subagentDelegation?: import("../../subagent/delegation.js").SubagentDelegationMode;
  /**
   * The tools offered to the model for the current request (and the deferred tools ToolSearch
   * could load in it). Model tool calls outside this set are refused, never run.
   */
  offeredToolNames?: ReadonlySet<string>;
  traceId: TraceId;
  turnAbortSignal: AbortSignal;
  turnId: TurnId;
  turnMachine: TurnMachineImpl;
  /** current Turn captured provider-visible output style; Not expressed subagent model override. */
  turnOutputStyle?: OutputStylePromptConfig;
  /** Every-turn instructions read at the start of this turn (specs/personalization.md). */
  turnAlwaysInstructions?: string;
  /** Tools and skills selected for this turn's request; "" once decided with nothing to say. */
  turnCapabilitySelection?: string;
  /** True once this turn's every-turn and selection reminders were added to the history. */
  turnRemindersCommitted?: boolean;
  turnTraceContext: TraceContext;
  userMessageId: MessageId;
}

export function isAutomationMutationRestrictedTurn(state: RegularTurnLoopState): boolean {
  if (state.automationId?.trim()) return true;
  if (state.turnTraceContext.queryId?.trim().startsWith(AUTOMATION_QUERY_ID_PREFIX)) return true;

  const disallowedTools = new Set(state.toolDisallowlist ?? []);
  // active/busy automation The entrance will be turn-scoped denylist Combined into the present loop; Even the original
  // automationId No more loop The first entry must also continue to communicate the same fact handler implementing the boundaries.
  return AUTOMATION_MUTATION_TOOL_NAMES.every((toolName) => disallowedTools.has(toolName));
}

export function evaluateRapidRefill(
  tracking: CompactLoopTracking | undefined,
): RapidRefillDecision {
  const toolTurnsSinceCompact = tracking?.toolTurnsSinceCompact ?? 0;
  const consecutiveRapidRefills =
    tracking && toolTurnsSinceCompact < RAPID_REFILL_TOOL_TURN_THRESHOLD
      ? tracking.consecutiveRapidRefills + 1
      : 0;

  return {
    consecutiveRapidRefills,
    shouldBlock: consecutiveRapidRefills >= MAX_CONSECUTIVE_RAPID_REFILLS,
    toolTurnsSinceCompact,
  };
}

export function recordCompactSuccess(
  state: RegularTurnLoopState,
  decision: RapidRefillDecision,
): void {
  state.compactTracking = {
    consecutiveRapidRefills: decision.consecutiveRapidRefills,
    toolTurnsSinceCompact: 0,
  };
}

export function recordCompletedToolBatch(state: RegularTurnLoopState): void {
  // previous guard Living in the entire user turn, The full tool remains after the completion of the set used, resulting in the real overflow cannot again reactive compact.
  state.reactiveCompactAttemptedInCurrentModelStep = false;
  if (state.compactTracking) {
    state.compactTracking.toolTurnsSinceCompact += 1;
  }
}

export function recordModelHistoryRound(state: RegularTurnLoopState): void {
  // toolCallCount The parallel tools will be spread by number, and it will not be possible to express the model really in the history round.
  // The calling point is there modelStepCount The submission boundaries, extra accumulated history rounds without changing loop Control of language.
  state.historyRoundCount += 1;
}

export function recordCompactHistoryRound(state: RegularTurnLoopState): void {
  // compact summary is independent provider It is visible a long history, but not a normal model step, accumulated individually once.
  state.historyRoundCount += 1;
}
