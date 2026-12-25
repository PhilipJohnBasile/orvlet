// Result, option and state types of AgentRuntime methods, declared apart from their implementations so
// the runtime's method interfaces (internal*.ts, resilience-methods.ts) and AgentRuntimeInternal can name
// them without importing the implementations, which import AgentRuntimeInternal (no import cycle).
// Each implementation file re-exports its own types from here.
import type {
  Model,
  ModelCatalogEntry,
  ModelSelection,
  ModelSwitchSource,
  SubagentSendMessageDelivery,
  TaskServiceTierSelection,
  TraceContext,
} from "@orvlet/contracts";
import type { TaskRoutingModelRef, TaskRoutingState } from "@orvlet/shared/task-routing";
import type { ApprovalReviewerActiveMode } from "@orvlet/shared/approval-reviewer";
import type { ApprovalReviewerRules } from "@orvlet/shared/approval-reviewer-rules";
import type {
  ChangeReviewFile,
  ChangeReviewMode,
  ChangeReviewProgressPhase,
  ChangeReviewReviewer,
  ChangeReviewRules,
} from "@orvlet/shared/change-review";
import type { RoomTurnParams, RoomTurnProgress } from "@orvlet/shared/model-rooms";
import type { FallbackModelRef } from "@orvlet/shared/model-config";
import type { ApprovalReviewerRecentOutcome } from "../permission/reviewer/prompt.js";

export type SetAdvisorModelResult =
  | { status: "applied"; modelSelection: ModelSelection | null }
  | { status: "unavailable" };

export interface InterruptionResumeFacts {
  reason: "ended" | "sleep" | "network";
  unknownToolCalls: ReadonlyArray<{ toolCallId: string; toolName: string; title?: string }>;
  pendingModelStep: boolean;
}

export interface ResumeInterruptedTurnOptions extends InterruptionResumeFacts {
  abortSignal?: AbortSignal;
  inputId?: string;
  traceContext?: TraceContext;
  /** The origin of the command that resumes the turn; absent: the person's own (row #3453). */
  turnOrigin?: import("@orvlet/shared/dec2026-audit-hardening").TurnOrigin;
}

export type SetTaskMemoryResult =
  | { status: "applied"; enabled: boolean; changed: boolean }
  | { status: "unavailable" };

export interface TaskMemoryState {
  enabled: boolean;
}

export interface FastModeState {
  enabled: boolean;
}

export type SetFastModeResult =
  | { status: "applied"; enabled: boolean; changed: boolean }
  | { status: "unavailable" };

export type SetTaskServiceTierResult =
  | { status: "applied"; selection: TaskServiceTierSelection; changed: boolean }
  | { status: "unavailable" };

export type UndoMemoryChangeResult =
  | { status: "undone"; names: string[] }
  | { status: "unavailable" }
  | { status: "failed"; message: string };

export type SubagentUserMessageRejection =
  | "empty_message"
  | "message_too_long"
  | "not_found"
  | "unsupported"
  | "delivery_failed";

export type SubagentUserMessageResult =
  | { ok: true; delivery: SubagentSendMessageDelivery; agentId: string; childSessionId: string }
  | { ok: false; reason: SubagentUserMessageRejection; message: string };

export type SetTaskRoutingResult =
  | { status: "applied"; routing: TaskRoutingState | null }
  | { status: "unavailable"; model: TaskRoutingModelRef }
  | { status: "noAdvisor" }
  | { status: "promotionRequired" }
  | { status: "adaptiveNoCandidates" };

export interface DeniedActionRetryTurnOptions {
  abortSignal?: AbortSignal;
  inputId?: string;
  traceContext?: TraceContext;
}

export type ModelSwitchAdmission = { allowed: true } | { allowed: false; reason: string };

export interface ModelSwitchHookInput {
  from: ModelSelection | undefined;
  to: ModelSelection;
  source: ModelSwitchSource;
  traceContext?: TraceContext;
  signal?: AbortSignal;
}

export interface SendNowJoinResult {
  /** Subagent task ids moved to the background. */
  agents: string[];
  /** Whether running Bash commands and MCP calls were asked to continue in the background. */
  shellsSignalled: boolean;
}

export interface MainRequestUsageFact {
  /** When the provider answered the request (ms since the epoch). */
  at: number;
  /** The request's whole input, cached part included. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The task's latest measured prefill speed (server timings), when one was reported. */
  prefillTokensPerSecond?: number;
}

export interface ContextCheckpointRecord {
  id: string;
  label: string;
  toolCallId: string;
  used: boolean;
}

export interface ContextRewindState {
  checkpoints: Map<string, ContextCheckpointRecord>;
  nextId: number;
  pending?: { checkpointId: string; report: string; toolCallId: string };
}

export interface VisionAssistState {
  branchGeneration: number;
  descriptions: Map<string, { text: string; helper: ModelCatalogEntry } | null>;
  lastNotice?: string;
}

export interface ApprovalReviewRequest {
  readonly mode: ApprovalReviewerActiveMode;
  readonly timeoutMs: number;
  readonly toolName: string;
  readonly input: unknown;
  readonly riskLevel: string;
  readonly optionsPolicy?: string;
  /** Used to expand `~` in paths. */
  readonly homeDirectory?: string;
  readonly recentOutcomes?: readonly ApprovalReviewerRecentOutcome[];
  /** The user's review instructions from the reviewer settings. */
  readonly instructions?: string;
  /** Per-workspace environment notes from the one-minute environment setup (row 1701). */
  readonly environmentNotes?: string;
  readonly environmentNotesByWorkspace?: Readonly<Record<string, string>>;
  readonly workspaceIdentity?: string;
  /** The user's Auto mode rules (row 1819). */
  readonly rules?: ApprovalReviewerRules;
}

export interface ChangeReviewRequest {
  readonly sourceLabel: string;
  readonly files: readonly ChangeReviewFile[];
  /** 2–3 parallel reviewers (specs/multi-agent-commands.md); absent means one reviewer. */
  readonly reviewers?: readonly ChangeReviewReviewer[];
  /**
   * The repository review rules (specs/change-review.md, "Repository review rules"), loaded by the
   * app from the trusted folder's instruction files; absent means none were loaded.
   */
  readonly reviewRules?: ChangeReviewRules;
  /** `simplify` proposes cleanup edits (specs/simplify-changes.md); absent means `review`. */
  readonly mode?: ChangeReviewMode;
  /** One reviewer's focus (specs/security-gate.md uses `security`); parallel reviewers carry their own. */
  readonly focus?: ChangeReviewReviewer["focus"];
  /** The one reviewer's model (the `/review` model setting); a model that is not usable refuses the review. */
  readonly modelSelection?: ChangeReviewReviewer["modelSelection"];
}

export interface ChangeReviewOptions {
  readonly signal: AbortSignal;
  readonly traceContext?: TraceContext;
  readonly onProgress?: (progress: { phase: ChangeReviewProgressPhase; detail?: string }) => void;
  /** Completes a selection with the registry's model options (the app facade supplies it). */
  readonly normalizeSelection?: (selection: ModelSelection) => ModelSelection;
  /**
   * Stops the review once the priced cost of its requests reaches this many US dollars
   * (specs/security-gate.md, "Time and cost caps"); an unpriced model is never stopped by it.
   */
  readonly maxCostUsd?: number;
}

export type RoomTurnRequest = Omit<RoomTurnParams, "workspace" | "operationId">;

export type ProgressWithoutId<T> = T extends RoomTurnProgress ? Omit<T, "operationId"> : never;

export type RoomTurnProgressEvent = ProgressWithoutId<RoomTurnProgress>;

export interface RoomTurnOptions {
  readonly signal: AbortSignal;
  readonly traceContext?: TraceContext;
  readonly onProgress: (progress: RoomTurnProgressEvent) => void;
  /** Asks the user in the room; resolves "deny" when the room stops. */
  readonly requestApproval: (request: { requestId: string; toolName: string; title: string; subject?: string }) => Promise<"allow" | "deny">;
  /** Completes a selection with the registry's model options (the app facade supplies it). */
  readonly normalizeSelection?: (selection: ModelSelection) => ModelSelection;
}

export interface TurnModelFallbackState {
  /** The model whose list the turn follows (its first model, or the model the user switched to). */
  readonly originKey: string;
  readonly chain: readonly FallbackModelRef[];
  /** Models this turn already used or rejected; each is tried at most once. */
  readonly tried: Set<string>;
  /** The next usable fallback, resolved once and kept until it is used. */
  next?: { readonly model: Model; readonly selection: ModelSelection } | null;
}
