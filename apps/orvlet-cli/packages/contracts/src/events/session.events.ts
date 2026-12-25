import type { LoopMonitorMetrics } from "@orvlet/shared/loop-monitor";
import type { TaskRoutingState } from "@orvlet/shared/task-routing";
import type { ExecutionOutputPreview } from "../interfaces/execution.port.js";
import type { RuntimeInputPresentation } from "../interfaces/runtime-input-presentation.js";
import type {
  ApprovalReviewerApproval,
  ApprovalReviewerDenial,
  ApprovalReviewerState,
} from "@orvlet/shared/approval-reviewer";
/* eslint-disable max-lines -- session event contract focuses on a single document export, avoiding protocol types becoming scattered after the app/agent move. */
// ============================================================
// Session Events - All event types for the agent loop
// ============================================================

import type {
  EventId,
  InteractionRequestOrigin,
  MessageId,
  PartId,
  QueryId,
  SessionId,
  TraceId,
  ToolCallId,
  TurnId,
} from "../interfaces/shared.js";
import type {
  CollaborationMode,
  RiskLevel,
  TurnSteerCommandKind,
  TurnSteerDeliveryMode,
  TurnSteerHoldReason,
  TurnSteerRejectReason,
  TurnSteerSource,
  TurnInputIntentMetadata,
} from "../interfaces/session.port.js";
import type {
  ModelNetworkStatusEvent,
  ModelSelection,
  ModelUsage,
  ModelUsageSummary,
} from "../model/index.js";
import type { HttpClientEgressInfo } from "../interfaces/http-client.port.js";
import type { McpToolProgress } from "../interfaces/mcp.port.js";
import { createModelUsageSummary } from "../model/index.js";
import type { ModelApiErrorPhase, ModelFailureExceptionKind } from "../telemetry/index.js";
import type {
  CompactBoundaryPayload,
  CompactTimelinePayload,
  MicrocompactBoundaryPayload,
} from "../compact/index.js";
import type { HookRunLifecyclePayload } from "../hooks/index.js";
import type { CheckpointCreatedPayload, RewindTriggeredPayload } from "../rewind/index.js";
import type { GoalCompletionVerificationOutput, SessionGoal } from "../tools/target.js";
import type { ToolSideEffectScope } from "../tools/contract.js";
import type { ToolResultDisplayPayload } from "../tools/tool-result-metadata.js";
import type { SkillTelemetryMetadata } from "../skills/index.js";
import type {
  MessageVisibility,
  SessionTitleSource,
  SyntheticUserMessageSource,
} from "../interfaces/session-store.port.js";
import type { SavedWorkflowScope } from "../tools/saved-workflow.js";
import type { PermissionOptionsPolicy, PermissionUpdate } from "../interfaces/permission.port.js";
import type {
  StreamRecoveryAnchorPayload,
  StreamRecoveryAnchorSelectedPayload,
  StreamRecoveryBlockedPayload,
  StreamRecoveryRetryStartedPayload,
  StreamRecoveryStartedPayload,
  StreamRecoveryTailDiscardedPayload,
  StreamingToolLedgerPayload,
} from "./stream-recovery.events.js";

// Re-export for convenience
export type { CollaborationMode, RiskLevel } from "../interfaces/session.port.js";

// Re-export ModelToolCall as ToolCall for core usage
export type { ModelToolCall as ToolCall } from "../model/index.js";

// Base Event
export interface SessionEvent {
  id: EventId;
  sessionId: SessionId;
  turnId?: TurnId;
  type: SessionEventType;
  timestamp: Date;
  traceId: TraceId;
  sequenceNumber: number;
  payload: unknown;
}

export const SessionEventType = {
  SessionCreated: "session_created",
  SessionResumed: "session_resumed",
  SessionForked: "session_forked",
  SessionCompacted: "session_compacted",
  SessionTitleUpdated: "session_title_updated",
  SessionModeChanged: "session_mode_changed",
  SessionEnded: "session_ended",
  TurnStarted: "turn_started",
  TurnInputReceived: "turn_input_received",
  TurnSteerQueued: "turn_steer_queued",
  // guide Not found available tool batch In the time of receipt, the intent The place is normal queue.
  TurnSteerDeliveryChanged: "turn_steer_delivery_changed",
  // sendQueuedNow The atomic elevation: reservation/promoting/rollback All of them entered the incident stream, and the projections were not locally guessed.
  TurnSteerDispatchChanged: "turn_steer_dispatch_changed",
  TurnSteerDrained: "turn_steer_drained",
  TurnSteerRejected: "turn_steer_rejected",
  TurnSteerDiscarded: "turn_steer_discarded",
  // session_input and user message/parts already in the same matter promotion; CommandInbox Safe to dissolve pin.
  SessionInputPromoted: "session_input_promoted",
  // v4 queue The rearrangement: queue Changes in order ( reducer by orderedPendingInputIds rearranged queue rows).
  TurnSteerReordered: "turn_steer_reordered",
  // v4 Control of entrance: queue autoDrain The connection ( held The Driving heldQueueInputRequiresChoice of the authorization).
  QueueAutoDrainChanged: "queue_auto_drain_changed",
  // v4 Control of entrance: followup The routing mode ( running when enqueue vs guide).
  FollowupModeChanged: "followup_mode_changed",
  // Per-task MCP servers turned off from the composer (specs/composer-controls.md, "Connectors for this task").
  TaskMcpServersChanged: "task_mcp_servers_changed",
  /** The agent that carries out the task changed (specs/external-agents.md, "Switching agents"). */
  ExternalAgentChanged: "external_agent_changed",
  /** The bound agent announced a new command/skill catalog (specs/external-agent-composer-commands-row3096.md). */
  ExternalAgentCommandsChanged: "external_agent_commands_changed",
  AiChanged: "ai_changed",
  /**
   * The runtime accepted a user Stop for one foreground execution and is aborting it (specs/stop.md,
   * "Feedback"). Projected as `control.stopState: "stopping"`; memory only. Never means the run ended.
   */
  TurnStopRequested: "turn_stop_requested",
  TurnComplete: "turn_complete",
  TurnError: "turn_error",
  UserMessage: "user_message",
  AssistantMessage: "assistant_message",
  AssistantFeedbackUpdated: "assistant_feedback_updated",
  /** An AssistantDisplay hook rewrote or hid how an assistant message is shown (specs/hooks.md, "Display hooks"). */
  AssistantDisplayUpdated: "assistant_display_updated",
  /** The user edited the answer and/or thinking text of a finished assistant message (specs/assistant-message-edit.md). */
  AssistantMessageEdited: "assistant_message_edited",
  SystemMessage: "system_message",
  ModelRequest: "model_request",
  ModelSelected: "model_selected",
  ModelStreaming: "model_streaming",
  StreamingToolLedgerUpdated: "streaming_tool_ledger_updated",
  StreamRecoveryAnchorCreated: "stream_recovery_anchor_created",
  StreamRecoveryStarted: "stream_recovery_started",
  StreamRecoveryAnchorSelected: "stream_recovery_anchor_selected",
  StreamRecoveryTailDiscarded: "stream_recovery_tail_discarded",
  StreamRecoveryRetryStarted: "stream_recovery_retry_started",
  StreamRecoveryBlocked: "stream_recovery_blocked",
  ModelNetworkStatus: "model_network_status",
  ModelAnomalyWarning: "model_anomaly_warning",
  // A turn switched to a fallback model after a rate-limit, overload or server failure
  // (specs/provider-neutral-models.md "Model fallback"). Shown as a notice row; memory only.
  ModelFallback: "model_fallback",
  // The task's budget across every AI and child stopped new work (specs/multi-ai-chat.md, row 3231). Shown as a notice row.
  TaskBudgetStopped: "task_budget_stopped",
  // A model rejected the images of a request; the step was repeated without them
  // (specs/provider-neutral-models.md "Images a model rejects"). Shown as a notice row; memory only.
  ModelImagesOffloaded: "model_images_offloaded",
  // An unattended turn in Full access was evaluated in Ask before changes
  // (specs/dec-2026-audit-council-upgrades.md, "No Full access in an unattended turn"). Durable notice row.
  UnattendedFullAccessAttenuated: "unattended_full_access_attenuated",
  /** An external agent could not resume its stored session and started a new one (row 3227); a live-only turn notice. */
  ExternalAgentResumeFallback: "external_agent_resume_fallback",
  ExternalAgentFolderTrust: "external_agent_folder_trust",
  VideoAnalysisProgress: "video_analysis_progress",
  // `/reload` read the task's instructions, skills and memory index again (specs/reload-command.md).
  ContextReloaded: "context_reloaded",
  // `/cd` or `/pwd` replied (specs/core-slash-commands.md, "Working folder"). Shown as a notice row; memory only.
  WorkingFolderReported: "working_folder_reported",
  // `/decide` answered (specs/typed-decisions.md). Shown as a notice row; memory only.
  DecisionReported: "decision_reported",
  // A stream rule matched the streamed text; the step is retried with a correction
  // (specs/stream-rules.md). Shown as a notice row; memory only.
  StreamRuleFired: "stream_rule_fired",
  // Per-task model routing and review loops (specs/model-routing-and-review-loops.md). All memory only:
  // the routing setting changed (the session entry is durable), a step was routed to another model,
  // a model refused a request, and a review loop's outcome. Shown as notice rows.
  TaskRoutingChanged: "task_routing_changed",
  ModelRouted: "model_routed",
  ModelRefused: "model_refused",
  ReviewLoopResult: "review_loop_result",
  NetworkRequestStatus: "network_request_status",
  ModelComplete: "model_complete",
  TurnFileChangesCaptured: "turn_file_changes_captured",
  ModelError: "model_error",
  ToolCallScheduled: "tool_call_scheduled",
  ToolCallStarted: "tool_call_started",
  ToolCallProgress: "tool_call_progress",
  ToolCallResult: "tool_call_result",
  ToolCallError: "tool_call_error",
  ToolBatchComplete: "tool_batch_complete",
  BackgroundTaskStarted: "background_task_started",
  BackgroundTaskUpdated: "background_task_updated",
  BackgroundTaskCompleted: "background_task_completed",
  // workflow run Real-time progress: one engine RunEvent One event, adding to**Father Session**(run I don’t have a session.
  // v4 The side is agreed workflowRuns the state key; v3 on the side shouldExposeSessionEventToProtocol to dissolve.
  // Name by intention dynamic_: legacy `Workflow` The tools script run The event ( workflow_started /
  // workflow_completed, script-workflow-runtime.ts)It is another set of logs, the same name will really be confused.
  DynamicWorkflowRunProgress: "dynamic_workflow_run_progress",
  PermissionRequested: "permission_requested",
  PermissionResolved: "permission_resolved",
  PermissionDenied: "permission_denied",
  UserInputAutoResolutionUpdated: "user_input_auto_resolution_updated",
  // Approval reviewer state of one pending permission request (specs/approval-reviewer.md). Memory only.
  PermissionReviewerUpdated: "permission_reviewer_updated",
  WorkspaceHookReviewRequested: "workspace_hook_review_requested",
  WorkspaceHookReviewSettled: "workspace_hook_review_settled",
  WorkspaceHookReviewSuperseded: "workspace_hook_review_superseded",
  // The soft door prohibited:Release when access status changes,pendingCount=0 The projection is empty snapshot The field.
  WorkspaceHookAdmissionUpdated: "workspace_hook_admission_updated",
  // Interrupted turn state of the session (specs/interrupted-turns.md). Memory only; derived from the store.
  TurnInterruptionChanged: "turn_interruption_changed",
  // The transcript could not be saved (specs/transcript-save-warning.md). Memory only; sticky.
  TranscriptSaveChanged: "transcript_save_changed",
  // The task's advisor model changed (specs/advisor-model.md). Memory only; the session entry is durable.
  AdvisorModelChanged: "advisor_model_changed",
  /** Per-task memory switch changed (specs/instruction-controls.md); memory-only. */
  TaskMemoryChanged: "task_memory_changed",
  /** The task profile's generation defaults were refreshed from the saved profile (specs/agent-profiles.md); memory-only. */
  AgentProfileDefaultsChanged: "agent_profile_defaults_changed",
  /** The task's processing-tier selection changed (specs/session-fast-mode.md); memory-only. */
  TaskServiceTierChanged: "task_service_tier_changed",
  /** The task's requested provider service tier changed (specs/session-fast-mode.md); memory-only. */
  FastModeChanged: "fast_mode_changed",
  /** A memory tool changed the project memory folder (specs/agent-memory.md); memory-only, undoable. */
  MemoryChanged: "memory_changed",
  /** The user undid a memory change (specs/agent-memory.md); memory-only. */
  MemoryChangeUndone: "memory_change_undone",
  /** Memories were recalled into a user turn automatically (specs/memory-auto-recall.md); memory-only. */
  MemoryRecalled: "memory_recalled",
  /** One retry of a user-denied tool call was admitted (specs/denied-action-retry.md); memory-only. */
  DeniedActionRetryAdmitted: "denied_action_retry_admitted",
  TurnBriefChanged: "turn_brief_changed",
  HookRunStarted: "hook_run_started",
  HookRunProgress: "hook_run_progress",
  HookRunCompleted: "hook_run_completed",
  HookRunFailed: "hook_run_failed",
  HookRunBlocked: "hook_run_blocked",
  CompactStarted: "compact_started",
  CompactCompleted: "compact_completed",
  CompactFailed: "compact_failed",
  CompactBoundary: "compact_boundary",
  MicrocompactBoundary: "microcompact_boundary",
  RewindTriggered: "rewind_triggered",
  CheckpointCreated: "checkpoint_created",
  TargetChanged: "target_changed",
  TargetCompletionVerification: "target_completion_verification",
  SubagentSpawned: "subagent_spawned",
  SubagentMessage: "subagent_message",
  SubagentStopped: "subagent_stopped",
  Interrupt: "interrupt",
  Cancel: "cancel",
  Resume: "resume",
  Error: "error",
} as const;

export type SessionEventType = (typeof SessionEventType)[keyof typeof SessionEventType];

// -----------------------------------------------
// Event Payloads
// -----------------------------------------------

export interface SessionCreatedPayload {
  planEnabled?: boolean;
  mode: CollaborationMode;
  contextWindow: number;
}

export interface SessionResumedPayload {
  directory: string;
  interruptedToolCount: number;
  messageCount: number;
  partCount: number;
  recoveredCompactTimelineCount?: number;
  recoveredSteerInputCount?: number;
  resumedTodoCount?: number;
}

export interface SessionForkedPayload {
  forkedSessionId?: SessionId;
  originalSessionId: SessionId;
  restoredFileCount?: number;
  restoredSnapshotRef?: string;
  strategy?: "fork_required";
  targetCheckpointId?: string;
  targetMessageId?: MessageId;
  /** @deprecated Use targetMessageId for message-level forks. */
  forkPoint: number;
}

export interface SessionCompactedPayload {
  compactBoundary: CompactBoundaryPayload;
  summary?: string;
  preservedEventCount?: number;
  removedEventCount?: number;
}

export type CompactLifecyclePayload = CompactTimelinePayload;

export type MicrocompactBoundaryEventPayload = MicrocompactBoundaryPayload;

/**
 * Additional Rendering ( additive): The user enters the lightly displayed annex information, following TurnStarted to down,
 * v4 The project is filled userInput row of attachments.
 * Only carry the fields required to display, not containing the content (content) resolve/persist go to FilePart/artifact).
 */
export interface TurnAttachmentMeta {
  fileName: string;
  mime: string;
  bytes: number;
  /** Local Route (Local Route) / artifact URI); data URL Unstable reference is missing. */
  ref?: string;
}

/**
 * workflow Structured load of notification.
 * The shuttle side, with boundaries ( summary≤500 / result≤4000 / error≤2000 / reports.preview by section≤500, ≤8 The line /
 * artifacts ≤8 The article, title≤120 / question·context≤4000); and shared of
 * workflowNotificationMetaSchema Maintain manual synchronization.
 * The bulk notification wheel does not deliberately carry — one round one manifest the corresponding relationship is not established under the quantity.
 */
export type WorkflowNotificationMeta =
  | {
      kind: "terminal";
      status: "completed" | "errored" | "stopped";
      /** `status === "stopped"` Just present. */
      stopReason?: "user" | "model" | "provider" | "interrupted" | "superseded";
      summary: string;
      result?: string;
      resultForm?: "prose" | "json";
      resultTruncated?: true;
      error?: string;
      reports?: { count: number; shown: number; preview: string[] };
      /**
       * The user’s product chips The load:≤ 8 The article,
       * Out of (including filtering of the type) `artifactsTruncated`.
       *
       * ⚠ The term: here artifact It is a script `artifact.*` Published to the user to see the product, on the same load
       * `result`(The scripture’s top layer returns the value, the engine inside also calls artifact)There are two different things.
       */
      artifacts?: {
        id: string;
        kind: "file" | "markdown" | "chart" | "table" | "metrics" | "board";
        title?: string;
        version: number;
        contentType?: string;
        /** run the delivery; the list leads to it. only it brings `description`(The delivery of the card is completed). */
        primary?: true;
        description?: string;
      }[];
      artifactsTruncated?: true;
      durationMs?: number;
    }
  | {
      kind: "escalation";
      qid: string;
      actor: string;
      question: string;
      context?: string;
      askedAt?: number;
    }
  /** run Level stagnation: each stall Part one, not a final. */
  | {
      kind: "stall";
      sinceMs: number;
      reason?: string;
      cap?: number;
    };

/** Independent background result wheels show the data; mass wheels can be reused representative task identity and synthesized title, Not to reverse analysis from the text notification. */
export interface BackgroundResultOriginMeta {
  /** `workflow` is dynamic-workflow run (workId ≡ runId), Repeat the entire backboard notification pipeline. */
  backgroundSource: "bash" | "subagent" | "workflow";
  workId: string;
  title: string;
  /** only when backgroundSource === "workflow" The single notification is present on the wheel; manifest The only source of data rendering. */
  workflowNotification?: WorkflowNotificationMeta;
}

/**
 * Whether the turn is actually executed by the agent. controlOnly creates a timeline limit for visible control input only,
 * not to advance session running/activeWorks; it should not be "in the work"/the work state.
 */
export type TurnExecutionKind = "agent" | "controlOnly";

export type TurnBackgroundAttribution =
  | { automationId: string }
  | { automationId?: undefined };

/**
 * The center directly starts the stored workflow’s start wheel data. the same copy is written simultaneously user message of `metadata`(Cold recovery and `TurnStarted`
 * payload (Source of Live Projection) — cold-heat homogeneity, projections according to it paint the start card instead of displaying the text.
 */
/** Start on the data display Only allowed create_workflow This project (and shared to schema the same form). */
export type WorkflowLaunchDisplay = Extract<ToolResultDisplayPayload, { kind: "create_workflow" }>;

/**
 * Sets the "what changed" diff: only changed settings are present,
 * and for each from / to, a missing end is the default end (model = session model, ceiling = the route limit). `ceiling` is the upper bound,
 * so "13 → 4" is read and shared in the same form as `workflowSettingsAmendMetaSchema`.
 */
export interface WorkflowSettingsAmendMeta {
  /** The one that was replaced (or then run) by this adjustment run. */
  predecessorRunId: string;
  subagentModel?: { from?: string; to?: string };
  maxConcurrency?: { from?: number; to?: number };
  ceiling?: number;
}

export interface WorkflowLaunchMeta {
  /** run The identity (≡ backgroundTaskId ≡ cancelBackgroundWork of workId). */
  runId: string;
  /**
   * Start this time run The synthesis toolCall id (The center starts `launch-<uuid>`, Set the wheel `settings-<uuid>`;
   * The tool card → Detailed page link key).
   */
  toolCallId: string;
  /**
   * Workflow names (analysis results, not users)/The model can be overwritten; start card captions and session titles take it. The hub starts to stay in the field; set rotations are taken
   * Adjusted run Your name, unnamed run The absence ( UI Replace the word, don’t take it run id The title).
   */
  name?: string;
  /** The actual action field (not that may be absent in the request) scope). It is only the central start: the set-up wheel does not save the file to indicate. */
  scope?: SavedWorkflowScope;
  /** Save the file to detail/Diagnosis; not involved in the implementation; belongs only to the central start. */
  path?: string;
  /** This time run the realign (haver been tested according to the statement and returned the default value); {@link boundWorkflowLaunchMeta}. */
  args?: Record<string, unknown>;
  /** The workflow describes ( saved The data description), There are boundaries ≤ 500 The characters. */
  description?: string;
  /**
   * Compiled before starting `create_workflow` Results display (There is a cause map + Diagnosis and CreateWorkflow The tools
   * `display` the same project, the same structure function. run detailed side tables toolCallId find the “start” map — direct start no
   * The tool line, the picture is taken from here.
   */
  display?: WorkflowLaunchDisplay;
  /**
   * This time run The original script is actually executed (and `port.submit.scriptText` The tool path puts it into the tool
   * `input.script` to the side board Script The area read, here is the start point of the same fact; there is a line of view
   * {@link WORKFLOW_LAUNCH_SCRIPT_MAX_CHARS}(Total absence, side board Script The area is absent).
   */
  script?: string;
  /** Set the wheel: This time run What is the “configuration” from? run modified or changed. */
  amend?: WorkflowSettingsAmendMeta;
}

/** {@link WorkflowLaunchMeta.args} of JSON The upper boundary (bit) is lost and replaced with a mark key. */
export const WORKFLOW_LAUNCH_ARGS_MAX_BYTES = 4_096;
/** {@link WorkflowLaunchMeta.description} The characters above. */
export const WORKFLOW_LAUNCH_DESCRIPTION_MAX_CHARS = 500;
/**
 * {@link WorkflowLaunchMeta.script} The character above the line. tool path `input.script` I would not be able to rewrite the book
 * Take a much greater than anything reasonable dwf Screenshots, and can block the upper limit of the entire warehouse; over-the-line total absence rather than cutting down
 * (Half scripts Script The area is not meaningful, the picture is still display by R).
 */
export const WORKFLOW_LAUNCH_SCRIPT_MAX_CHARS = 256_000;
/**
 * args The real real sign always goes the model page standard phrase (the piece is not cut off), here the metadata only feeds the start card;
 * One big to 4KB The real insert pocket on the card is no way to show, so the whole replaces it with a single line readable label rather than hard-covered
 * The key: it falls `SAVED_WORKFLOW_NAME_PATTERN` There is no possibility of confrontation with the real name.
 */
export const WORKFLOW_LAUNCH_ARGS_TRUNCATED_KEY = "…";

/**
 * Get the start-up data within the boundary. args Over the sequence {@link WORKFLOW_LAUNCH_ARGS_MAX_BYTES} That is the whole
 * Change to `{ "…": "arguments omitted (N bytes)" }` Signs (see the {@link WORKFLOW_LAUNCH_ARGS_TRUNCATED_KEY});
 * description super {@link WORKFLOW_LAUNCH_DESCRIPTION_MAX_CHARS} and to the ground, to the ground; to the ground
 * let message metadata and TurnStarted payload Get the same limit value.
 */
export function boundWorkflowLaunchMeta(input: WorkflowLaunchMeta): WorkflowLaunchMeta {
  const bounded: WorkflowLaunchMeta = {
    runId: input.runId,
    toolCallId: input.toolCallId,
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.scope === undefined ? {} : { scope: input.scope }),
    ...(input.path === undefined ? {} : { path: input.path }),
  };
  if (input.args !== undefined) {
    const serialized = JSON.stringify(input.args);
    const bytes = serialized === undefined ? 0 : Buffer.byteLength(serialized, "utf8");
    bounded.args =
      bytes > WORKFLOW_LAUNCH_ARGS_MAX_BYTES
        ? { [WORKFLOW_LAUNCH_ARGS_TRUNCATED_KEY]: `arguments omitted (${bytes} bytes)` }
        : input.args;
  }
  if (input.description !== undefined) {
    bounded.description =
      input.description.length > WORKFLOW_LAUNCH_DESCRIPTION_MAX_CHARS
        ? `${input.description.slice(0, WORKFLOW_LAUNCH_DESCRIPTION_MAX_CHARS - 1)}…`
        : input.description;
  }
  // display It is in the building ( createCreateWorkflowDisplay + boundCausalityGraph)The length, as it was.
  if (input.display !== undefined) bounded.display = input.display;
  if (input.script !== undefined && input.script.length <= WORKFLOW_LAUNCH_SCRIPT_MAX_CHARS) {
    bounded.script = input.script;
  }
  // amend The block itself has a boundary (two model lines are taken by the caller from the standard form that has been analyzed, and run the same level).
  if (input.amend !== undefined) bounded.amend = input.amend;
  return bounded;
}

export interface TurnStartedPayloadBase {
  /** Execution of the entrance epoch a millisecond; hooks/Persistence TurnStarted Before the publication, it cannot be re-touched by the publication time. */
  executionStartedAt?: number;
  turnNumber: number;
  input: string;
  /**
   * v4 The document is summarized by turn rowId Started query, but workspace checkpoint using user messageId
   * to restore the point; TurnStarted Must be carrying the same permanent id, Projects can be userInput row
   * Check the correspondence checkpoint.
   */
  messageId?: MessageId;
  inputId?: string;
  /** only admission Transmitted to no text telemetry fact; cannot from session It is repressed. */
  /** the same runtime command Inside coverage primary turn → goal verify/continue Stability cancelled identity. */
  foregroundExecutionId?: string;
  queryId?: QueryId;
  inputSource?: SyntheticUserMessageSource;
  inputVisibility?: MessageVisibility;
  /**
   * Central direct start data of the stored workflow of the start wheel (`inputSource === "workflow_launch"` The time is present).
   * Live projection according to it painting the start card; with the message metadata The same combination (cold heat equation) in it.
   */
  workflowLaunch?: WorkflowLaunchMeta;
  /** The lack of agent, Compatibility between old events and history transcript. */
  executionKind?: TurnExecutionKind;
  /** Who carries out this turn (specs/multi-ai-chat.md); absent on old events and non-task turns. */
  ai?: import("@orvlet/shared/ai-participants").AiAttribution;
  /**
   * `input` This is the engine add-on ( dwf ask Following / nudge), GUI put it into disclosure; 0 = The whole is;
   * The absence = No. with news metadata The same combination (cold heat equation) in it.
   */
  epilogueStart?: number;
  /** idle background wake the structurated sources; active-loop Unity does not create independence TurnStarted. */
  originMeta?: BackgroundResultOriginMeta;
  /** Only one background notification batch All member sources are consistently communicated; mixed sources remain empty. */
  backgroundSource?: BackgroundResultOriginMeta["backgroundSource"];
  targetId?: string;
  /** Additional information entered by the user in this round (disappeared when no additions are included). */
  attachments?: TurnAttachmentMeta[];
  /** CLI admission metadata; inputId Continued as sourceCommandId compatible with the point. */
  intent?: TurnInputIntentMetadata;
}

export type TurnStartedPayload = TurnStartedPayloadBase & TurnBackgroundAttribution;

export interface TurnInputReceivedPayload {
  input: string;
  attachments?: Attachment[];
}

export interface TurnSteerQueuedPayload {
  pendingInputId: string;
  inputId?: string;
  queryId?: QueryId;
  input: string;
  inputPreview: string;
  inputSize: number;
  commandKind?: TurnSteerCommandKind;
  source?: TurnSteerSource;
  inputPresentation?: RuntimeInputPresentation;
  /** The current consumption line is not to provider The instrument name. */
  toolDisallowlist?: readonly string[];
  /** Submitted to Word: queue=New time for consumption product turn; guide=The current round. */
  delivery?: TurnSteerDeliveryMode;
  targetTurnId: TurnId;
  queueLength: number;
  intent?: TurnInputIntentMetadata;
  /** Held instead of started; persisted with the admitted input (specs/worktrees.md). */
  holdReason?: TurnSteerHoldReason;
}

export interface TurnSteerDeliveryChangedPayload {
  pendingInputId: string;
  targetTurnId: TurnId;
  requestedDelivery: "guide";
  admittedDelivery: "queue";
  fallbackReasonCode: string;
  /** Complete after modification intent; reducer/cold replay Not to guess from the side delivery. */
  intent?: TurnInputIntentMetadata;
}

export interface TurnSteerReorderedPayload {
  orderedPendingInputIds: string[];
  targetTurnId: TurnId;
}

export interface TurnSteerDispatchChangedPayload {
  pendingInputId: string;
  reservationId?: string;
  state: "queued" | "reserved" | "promoting";
  targetTurnId: TurnId;
}

/** Why a queue is held; the same values as the projected `queue.pauseReason`. */
export type QueuePauseReason = "stopped" | "manual" | "error";

export interface QueueAutoDrainChangedPayload {
  autoDrain: boolean;
  /** A hold restored after a restart keeps its reason; absent means `manual`. */
  pauseReason?: QueuePauseReason;
}

export interface ExternalAgentChangedPayload {
  /** The external agent now carrying out the task; null means Orvlet. */
  externalAgent: {
    id: string;
    title: string;
    executionRole?: "text-only" | "read-only";
    worktree?: { path: string; branch: string };
    idleCompactionMode?: import("../interfaces/external-agent.port.js").ExternalAgentIdleCompactionMode;
    lastPromptAt?: number;
    lastTurnEndedAt?: number;
    compactionHandledForPromptAt?: number;
    /** Increments on every runtime binding installation, including a same-agent-id replacement. */
    bindingGeneration?: number;
    /** The agent's current announced commands; absence means an empty catalog. */
    commands?: import("../interfaces/external-agent.port.js").ExternalAgentCommandInfo[];
    /** The agent's reported options and the user's saved choices (row 3095). */
    options?: import("../interfaces/external-agent.port.js").ExternalAgentOption[];
    selectedOptions?: Record<string, string>;
  } | null;
}

/**
 * The bound external agent announced a new command/skill catalog (row 3096). The runtime fences it
 * by agent id and binding generation; the projection accepts it only for the current binding.
 */
export interface ExternalAgentCommandsChangedPayload {
  agentId: string;
  title: string;
  bindingGeneration: number;
  commands: import("../interfaces/external-agent.port.js").ExternalAgentCommandInfo[];
  /** The agent's current reported options (row 3095); absent means unchanged from before this field existed. */
  options?: import("../interfaces/external-agent.port.js").ExternalAgentOption[];
  selectedOptions?: Record<string, string>;
}

/** The task's current AI and what it can do (specs/multi-ai-chat.md); projected as `config.ai`. */
export type AiChangedPayload = import("@orvlet/shared/ai-participants").SessionAi;

export interface TaskMcpServersChangedPayload {
  /** MCP servers (configured names) whose tools this task does not offer. */
  disabledServers: string[];
}

export interface FollowupModeChangedPayload {
  mode: "queue" | "guide";
}

export interface TurnSteerDrainedPayload {
  pendingInputIds: string[];
  queryIds?: QueryId[];
  targetTurnId: TurnId;
  injectedMessageIds: MessageId[];
  /**
   * drain Facts with text and permanent messageId, The project is no longer dependent
   * memory queue Not found (not found) queue item Lose the silence user and the
   * delivery Decision of Closing Language; lack of queue (Every one of the rounds).
   */
  drainedInputs?: Array<{
    pendingInputId: string;
    messageId: MessageId;
    text: string;
    delivery?: TurnSteerDeliveryMode;
    intent?: TurnInputIntentMetadata;
    toolDisallowlist?: readonly string[];
  }>;
}

export interface TurnSteerRejectedPayload {
  reason: TurnSteerRejectReason;
  activeTurnId?: TurnId;
  expectedTurnId?: TurnId;
  inputPreview?: string;
  inputSize?: number;
}

export interface TurnSteerDiscardedPayload {
  pendingInputIds: string[];
  targetTurnId: TurnId;
  // user_removed (v4 queue Unlimited: User appears from queue Removing a difference from turn The life cycle is abandoned.
  // promoted: sendQueuedNow The authority has been granted, only from queue The project is removed; session_input must continue
  // preserve admitted, until user message The Atomic promotion (or after reboot discarded).
  reason: "turn_cancelled" | "turn_failed" | "session_resumed" | "user_removed" | "promoted";
}

export interface SessionInputPromotedPayload {
  pendingInputId: string;
  sourceCommandId: string;
  messageId: MessageId;
}

export interface TurnStopRequestedPayload {
  /** The foreground execution the accepted Stop aborts. */
  foregroundExecutionId: string;
}

export interface TurnCompletePayload {
  response: string;
  tokenCount: number;
  usage?: ModelUsageSummary;
  toolCallCount: number;
  /** current query Successfully submitted provider The number of model products with a long history is visible. */
  historyRoundCount?: number;
  duration: number;
  inputId?: string;
  resultType: TurnResultType;
  /** current turn Consumption is a source subagent notification of background results. */
  backgroundSubagentResultConsumed?: boolean;
  /** current turn Consumption is a source workflow (dynamic-workflow run)The background notification. */
  workflowResultConsumed?: boolean;
  /** Internal occupation (as sendQueuedNow)Ending the Current turn, It is not the same as the user’s manual Stop The team. */
  preserveQueueAutoDrainOnCancel?: boolean;
  /** Validated structured JSON output submitted via `submit_output` during this turn (specs/typed-turn-outputs.md). */
  output?: unknown;
}

export interface TurnErrorPayload {
  error: ErrorPayload;
  turnPhase: string;
  inputId?: string;
  /** current turn Consumption is a source subagent notification of background results. */
  backgroundSubagentResultConsumed?: boolean;
  /** current turn Consumption is a source workflow (dynamic-workflow run)The background notification. */
  workflowResultConsumed?: boolean;
}

export type TurnResultType =
  | "success"
  // "cancelled": The user is interrupted ( TurnCancelled)The normal end, reuse TurnComplete Not reporting TurnError.
  | "cancelled"
  | "error_max_turns"
  | "error_max_budget"
  | "error_during_execution"
  | "error_max_tool_calls";

export interface UserMessagePayload {
  content: string;
  attachments?: Attachment[];
}

export interface AssistantMessagePayload {
  content: string;
  toolCalls?: ToolCallPayload[];
}

export interface AssistantFeedbackUpdatedPayload {
  entityId: string;
  feedback: "like" | "dislike" | null;
}

/** The stored answer and/or thinking text of an assistant message was replaced; later model requests see the new text. */
export interface AssistantMessageEditedPayload {
  /** The assistant message id. */
  entityId: string;
  /** The new answer text, when it was edited. */
  text?: string;
  /** The new thinking text, when it was edited. */
  reasoning?: string;
}

/** How an assistant message is shown; the stored message text is unchanged. */
export interface AssistantDisplayUpdatedPayload {
  /** The assistant message id. */
  entityId: string;
  /** The text shown instead of the stored text. */
  text?: string;
  /** The message is hidden from the user. */
  hidden?: boolean;
}

export interface SystemMessagePayload {
  type: "init" | "compact_boundary" | "interrupted";
  content: string;
  compactBoundary?: CompactBoundaryPayload;
}

export interface SessionTitleUpdatedPayload {
  /** Canonical stored creation time, supplied by first persistence before live indexing. */
  sessionCreatedAt?: number;
  messageID?: MessageId;
  previousTitle: string;
  source: SessionTitleSource;
  title: string;
}

export interface SessionModeChangedPayload {
  permissionGrant?: { interactionId: string; queueItemIds: string[] };
  planEnabled?: boolean;
  previousPlanEnabled?: boolean;
  mode: CollaborationMode;
  previousMode: CollaborationMode;
  source: "tool" | "command" | "system";
  toolCallId?: ToolCallId;
}

export type TargetCompletionVerificationStatus =
  | "started"
  | "completed"
  | "failed_closed"
  | "cancelled";

export interface TargetCompletionVerificationPayload {
  targetId: string;
  status: TargetCompletionVerificationStatus;
  verificationId: string;
  /** The front of the verification runtime command Shared, for the Stop do it stale guard. */
  foregroundExecutionId?: string;
  /** sendQueuedNow Received verifier Time only suspended goal, not suspended future queue. */
  preserveQueueAutoDrainOnCancel?: boolean;
  verification?: GoalCompletionVerificationOutput;
  goalIteration?: number;
  anchorAssistantMessageId?: MessageId;
  anchorTurnId?: TurnId;
}

export interface ModelRequestPayload {
  messages: ModelMessage[];
  providerId: string;
  modelId: string;
  querySource?: string;
  temperature?: number;
  maxTokens?: number;
}

export type ModelSelectionOrigin = "registryFallback";

export interface ModelSelectedPayload {
  modelSelection: ModelSelection;
  /** Active Model has been analyzed reasoning, Only for the fact/Showing projections, not to be rare Selection. */
  effectiveReasoningLevel?: string;
  /** The defect indicates only updating the current option; null expressed clearly ∅→selection The model border. */
  previousModelSelection?: ModelSelection | null;
  /** only Agent Carry the automatic recovery model when it is carried; the defect indicates the ordinary type or the old event. */
  origin?: ModelSelectionOrigin;
  /** current selection The corresponding thinking archive ability; with the model selection with the event atoms released. */
  supportedThoughtLevels?: string[];
  /** current selection in runtime The actual application of the upper-to-down window; null It represents clear cleansing, the fields lack compatibility with the old event. */
  contextWindow?: number | null;
  /** The context limit the user set for this task in tokens; null clears it. Absent in older events (row 2624). */
  contextLimit?: number | null;
}

export type ModelStreamingKind =
  | "start"
  | "text_start"
  | "text_delta"
  | "text_end"
  | "reasoning_start"
  | "reasoning_delta"
  | "reasoning_end"
  | "tool_input_start"
  | "tool_input_delta"
  | "tool_input_end"
  | "tool_call"
  | "finish"
  | "error";

export interface ModelStreamingPayload {
  tasteAttribution?: import("@orvlet/shared").TasteReplyAttribution;
  delta: string;
  done: boolean;
  kind?: ModelStreamingKind;
  /** Rolling, numbers-only diagnostics for the transcript strip; absent for ordinary requests. */
  tokenMetrics?: LoopMonitorMetrics;
  /** On reasoning_start: the provider returns only a summary of the reasoning (specs/transcript-views.md). */
  reasoningFormat?: "summary";
  assistantMessageId?: MessageId;
  partId?: PartId;
  toolCallId?: ToolCallId;
  toolName?: string;
  input?: unknown;
  providerExecuted?: boolean;
  /**
   * On tool_input_start of an MCP tool that links an MCP App (`appResourceUri`): the tool's display,
   * so the row can offer the app while its arguments still stream (specs/mcp-apps.md, row 1960).
   */
  display?: ToolResultDisplayPayload;
}

export type ModelNetworkStatusPayload = ModelNetworkStatusEvent;

export type ModelAnomalyWarningCategory =
  | "tool_call_budget"
  | "repeated_tool_call"
  | "provider_finish_mismatch"
  | "malformed_tool_call";

export type ModelAnomalyWarningSeverity = "info" | "warning";

export interface StreamRuleFiredPayload {
  ruleId: string;
  ruleName: string;
  source: "user" | "project";
  /** This firing's number in the turn, starting at 1. */
  attempt: number;
  maxRetries: number;
  /** Up to 80 characters of the matched text. */
  excerpt: string;
  /** The assistant message whose partial output was discarded. */
  assistantMessageId: string;
}

/** specs/model-routing-and-review-loops.md: the task's routing setting (null = off). */
export interface TaskRoutingChangedPayload {
  routing: TaskRoutingState | null;
}

export interface ModelRoutedPayload {
  fromModel: { providerId: string; modelId: string };
  toModel: { providerId: string; modelId: string };
  rule: "lead" | "planner" | "editor" | "refusal" | "confidence" | "adaptive" | "predictive" | "difficulty" | "finished_work";
  /**
   * Predictive routes only (row 1595): a display copy of the stored decision receipt, at most nine
   * English lines of at most 300 characters (header, then one line per ranked candidate).
   */
  explanation?: string[];
}

export interface ModelRefusedPayload {
  model: { providerId: string; modelId: string };
}

export interface ReviewLoopResultPayload {
  kind: "advisor" | "self_critique" | "tool_call" | "routing" | "confidence" | "loop" | "design";
  outcome: "ok" | "concern" | "blocked" | "failed" | "skipped";
  /** Plain text shown in the notice (notes, violations, reason or error), at most 2,000 characters. */
  summary: string;
  model?: { providerId: string; modelId: string };
  /** 1-based round of a blocking review within the turn. */
  round?: number;
  toolName?: string;
  /**
   * Loop monitor stop only (specs/loop-monitor.md): the assistant message of the step that was
   * discarded together with this notice. The conversation projection retracts that step's
   * provisional streamed rows (never-admitted tool proposals) when it applies the notice.
   */
  discardedAssistantMessageId?: string;
  usage?: { inputTokens: number; outputTokens: number };
  costUsd?: number;
}

/** What stopped new work: which limit, how much was used, and the limit (row 3231). */
export interface TaskBudgetStoppedPayload {
  kind: "tokens" | "cost" | "time";
  /** Used and limit in the limit's own unit: tokens, US dollars, or seconds. */
  used: number;
  limit: number;
  /** The full sentence, as the user sees it in the turn error. */
  reason: string;
  /** What was about to start: a turn of the built-in agent, a turn of an external agent, or a subagent. */
  blocked: "turn" | "external-turn" | "subagent";
}

export interface ModelFallbackPayload {
  fromModel: { providerId: string; modelId: string };
  toModel: { providerId: string; modelId: string };
  /** What the failed model returned: its HTTP status ("429") or a short phrase ("a rate limit"). */
  cause: string;
  /** The adapter's failure reason (`rate_limited`, `provider_overloaded`, `server_error`). */
  reason: string;
  statusCode?: number;
}

export interface VideoAnalysisProgressPayload {
  analysisId: string;
  filename: string;
  processedSeconds: number;
  totalSeconds: number;
  status: "running" | "complete" | "partial" | "error";
  detail: string;
  reportUri?: string;
}

export interface ExternalAgentResumeFallbackPayload {
  agentTitle: string;
}

export interface ExternalAgentFolderTrustPayload {
  agentTitle: string;
  trusted: boolean;
}

export interface UnattendedFullAccessAttenuatedPayload {
  origin: "routine-cron" | "remote-bridge" | "subagent" | "automatic";
  /** The task's stored Full access mode, which is left unchanged. */
  storedMode: "yolo" | "turbo";
  /** The mode the turn was evaluated in. */
  effectiveMode: "build";
  /** The plain notice shown in the transcript. */
  summary: string;
}

export interface ModelImagesOffloadedPayload {
  model: { providerId: string; modelId: string };
  /** Images the repeated request left out. */
  omittedImageCount: number;
  /** New requests distinguish described images from images that remain unread. */
  describedImageCount?: number;
  visionModel?: { providerId: string; modelId: string };
  statusCode?: number;
}

export interface WorkingFolderReportedPayload {
  /** The local reply of `/cd` or `/pwd`, for example "Working folder: /repo/app". */
  summary: string;
  /** The task's working folder after the command. */
  workingDirectory: string;
}

export interface DecisionReportedPayload {
  /** The local reply of `/decide`, for example "Decision: yes (local/qwen)". */
  summary: string;
  status: "decided" | "failed";
  /** The chosen option (decided). */
  choice?: unknown;
  index?: number;
  model?: { providerId: string; modelId: string };
  constrained?: boolean;
  /** The failure code (failed). */
  code?: string;
  /**
   * `/classify` only: the reviewable decision record (`orvlet.policy-decision/1`,
   * specs/content-policy-classification.md). It names the policy version and digest and the
   * content's hash, never the content.
   */
  policyDecision?: Record<string, unknown>;
}

export type ContextCapacityNoticeDetails =
  | { outcome: "expanded"; previousContextTokens: number; contextTokens: number }
  | { outcome: "refused"; contextTokens: number }
  | { outcome: "unavailable" };

export interface ContextReloadedPayload {
  /** The local reply of `/reload`, for example "Reloaded instructions (1 file, changed), …". */
  summary: string;
  /** Automatic serving-capacity notices alone are durable and anchored to their user input. */
  capacityNotice?: { anchorMessageId: MessageId } & ContextCapacityNoticeDetails;
}

export interface ModelAnomalyWarningPayload {
  category: ModelAnomalyWarningCategory;
  severity: ModelAnomalyWarningSeverity;
  observedCount?: number;
  threshold?: number;
  toolName?: string;
  toolCallId?: ToolCallId;
  warningInjected: boolean;
  modelVisibleMessageId?: MessageId;
}

export type NetworkRequestSource = "http_client" | "model" | "tool" | "mcp" | "plugin" | "unknown";

export type NetworkRequestLifecycleStatus = "pending" | "complete" | "error";

export interface NetworkRequestStatusPayload {
  requestId: string;
  source: NetworkRequestSource;
  status: NetworkRequestLifecycleStatus;
  method: string;
  url: string;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  statusCode?: number;
  error?: string;
  toolCallId?: ToolCallId | string;
  toolName?: string;
  attempt?: number;
  egress?: HttpClientEgressInfo;
}

export interface ModelCompletePayload {
  cacheHit?: {
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    latestHitRate: number | null;
    hitRate: number | null;
    hitRateRequestCount: number;
    totalInputTokens: number;
    totalCacheReadTokens: number;
    totalCacheWriteTokens: number;
  };
  content: string;
  contextUsageBreakdown?: ContextUsageBreakdownItem[];
  /** Named contributors and the auto-compact threshold of this request (specs/session-info-panel.md); main turn only. */
  contextUsageDetail?: ContextUsageDetail;
  contextWindow?: number;
  /**
   * Prompt size in tokens at which this session's automatic compaction starts (its agent's own
   * threshold for a subagent session); absent when compaction is off or the window is unknown.
   */
  autoCompactThresholdTokens?: number;
  fileChanges?: TurnFileChangeSummary;
  /** Serving model and its priced cost (specs/model-cost-and-budgets.md); old events lack it. */
  cost?: ModelRequestCost;
  /** Local timing of this request, measured by the runtime for display only; old events lack it. */
  performance?: ModelRequestPerformance;
  /**
   * Placeholders (never values) the privacy filter used in this session's requests since its
   * previous model response (specs/privacy-filter.md, "Reporting"); old events lack it.
   */
  privacyRedactions?: {
    placeholders: string[];
    /**
     * The optional neural lane (specs/privacy-filter.md, "Neural detection"): "ran", or
     * "unavailable" when the local model could not run and only the deterministic detectors masked
     * these requests. Absent when the lane is off.
     */
    neural?: { status: "ran" | "unavailable"; reason?: string };
  };
  querySource?: string;
  stopReason: string;
  /** The current model requires the complete set tool call Number; old events may be missing. */
  toolCallCount?: number;
  usage: TokenUsage | ModelUsage;
}

/** See specs/model-cost-and-budgets.md. Local only; `costUsd` is absent when the model has no price. */
export interface ModelRequestCost {
  providerId: string;
  modelId: string;
  costUsd?: number;
}

/** See specs/provider-neutral-models.md "Turn performance". Never sent off this machine. */
export interface ModelRequestPerformance {
  /** Milliseconds from the request start to the first streamed text, reasoning or tool-input delta. */
  timeToFirstTokenMs?: number;
  /** Milliseconds from that first streamed delta to the end of the response. */
  generationMs?: number;
  /** Server-reported timings (llama.cpp `timings`): prompt tokens processed and the time it took. */
  serverPromptTokens?: number;
  serverPromptMs?: number;
  /** Server-reported output tokens and the time between the first and the last. */
  serverPredictedTokens?: number;
  serverPredictedMs?: number;
  /** Server-reported context shift (the Orvlet Engine): shifts, discarded and truncated prompt tokens. */
  serverContextShifts?: number;
  serverDiscardedTokens?: number;
  serverTruncatedTokens?: number;
}

export interface TurnFileChangesCapturedPayload {
  messageId: string;
  fileChanges: TurnFileChangeSummary;
}

export interface TurnFileChangeSummary {
  additions: number;
  deletions: number;
  files: number;
  items: TurnFileChangeSummaryItem[];
  /**
   * Shell-inclusive tracking (specs/review-and-diff.md, "Last turn"): whether the turn's start and
   * end worktree trees were captured. "unavailable" means only file-tool edits are listed.
   */
  shell?: TurnShellTracking;
}

export interface TurnShellTracking {
  status: "tracked" | "unavailable";
  /** Why tracking was unavailable (not a Git work tree, capture refused or failed). */
  reason?: string;
  /** Git work tree top folder, project folder relative to it, and the two tree ids (tracked only). */
  root?: string;
  scope?: string;
  startTree?: string;
  endTree?: string;
}

export interface TurnFileChangeSummaryItem {
  additions: number;
  deletions: number;
  path: string;
  toolNames?: string[];
  /** "shell": found only by the worktree tree comparison, not by a file tool. */
  origin?: "shell";
  /** For origin "shell": the path relative to `shell.root`, used to read the file's hunks from the trees. */
  treePath?: string;
  writeCount: number;
}

export type ContextUsageBreakdownSource =
  | "system_prompt"
  | "meta_user_context"
  | "skills"
  | "tool_prompt"
  | "system_tool_schemas"
  | "mcp_tool_schemas"
  | "messages"
  | "instructions"
  | "memory";

export interface ContextUsageBreakdownItem {
  source: ContextUsageBreakdownSource;
  chars: number;
}

/** One named part of a request's context, with the runtime's estimated tokens (orvlet.estimateTokens.v1). */
export interface ContextUsageDetailItem {
  name: string;
  tokens: number;
  serverName?: string;
  path?: string;
}

/** See specs/session-info-panel.md "Runtime measurement". */
export interface ContextUsageDetail {
  /** The threshold the auto-compact decision uses for this model; null when auto-compaction is off. */
  autoCompactThresholdTokens: number | null;
  /** MCP tools whose schemas were sent with the request. */
  mcpTools: ContextUsageDetailItem[];
  /** Tools held behind ToolSearch for this request; not in the context. */
  deferredTools: ContextUsageDetailItem[];
  /** Instruction files (AGENTS.md and the like) and the project memory index. */
  memoryFiles: ContextUsageDetailItem[];
  /** Skills selected for on-demand loading: their instructions stay out of the request until the model asks; tokens are what they would cost (specs/skill-on-demand-loading.md). */
  onDemandSkills?: ContextUsageDetailItem[];
}

export interface ModelErrorPayload {
  error: ErrorPayload;
  retryable: boolean;
}

export interface ToolCallScheduledPayload {
  toolCallId: ToolCallId;
  assistantMessageId?: MessageId;
  toolName: string;
  input: unknown;
  dependencies?: ToolCallId[];
  parallelGroupIndex?: number;
  canRunParallel?: boolean;
  display?: ToolResultDisplayPayload;
  schedule: ToolSchedulePayload;
}

export interface ToolCallStartedPayload {
  toolCallId: ToolCallId;
  toolName?: string;
  startedAt: Date;
  display?: ToolResultDisplayPayload;
  /**
   * Side effect classification of this tool call after resolving input parameters (e.g. read-only bash).
   * Emitted before handler execution so subscribers know mutability before changes take place.
   * Dynamic workflow drivers use this to invalidate amend-resume import caches.
   */
  readOnly?: boolean;
  sideEffectScope?: ToolSideEffectScope;
}

export interface ToolCallProgressPayload {
  toolCallId: ToolCallId;
  toolName?: string;
  elapsedMs?: number;
  pid?: number;
  stdoutBytes?: number;
  stderrBytes?: number;
  outputBytes?: number;
  outputPreview?: ExecutionOutputPreview;
  stdoutTail?: string;
  stderrTail?: string;
  /** Latest progress report of a running MCP tool call (specs/mcp-tool-progress.md). */
  mcpProgress?: McpToolProgress;
}

export interface ToolCallResultPayload {
  toolCallId: ToolCallId;
  result: ToolResultPayload;
  duration: number;
  /** Skill metadata only used for telemetry, Not visible in the model result.content. */
  skillMetadata?: SkillTelemetryMetadata;
}

export interface ToolCallErrorPayload {
  toolCallId: ToolCallId;
  error: ErrorPayload;
  /** Skill metadata only used for telemetry, Do not enter the model visible error original text. */
  skillMetadata?: SkillTelemetryMetadata;
}

export interface ToolBatchCompletePayload {
  toolCallIds: ToolCallId[];
  successCount: number;
  errorCount: number;
}

export type BackgroundTaskStatus =
  | "running"
  | "completed"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "spawn_error"
  | "lost";

export interface BackgroundTaskPayloadBase {
  taskId: string;
  toolCallId?: ToolCallId | string;
  toolName?: string;
  // "workflow" = workflow run (CreateWorkflow). The tracker’s behavior has been per-tool lifecycleProvider
  // The Division, taskKind It only determines the panel grouping with the icons, so the enlargement is purely showing the corrections, without changing any life cycle meaning.
  taskKind?: "bash" | "subagent" | "workflow" | "monitor";
  childSessionId?: SessionId | string;
  blocked?: boolean;
  blockedReason?: "interactive_prompt_detected" | "no_output_progress" | string;
  cancellable?: boolean;
  cancelRequestedAt?: Date;
  /** Who asked for the stop: the user, or the agent through TaskStop (row 2841). */
  stoppedBy?: "user" | "agent";
  command?: string;
  description?: string;
  status: BackgroundTaskStatus;
  pid?: number;
  startedAt?: Date;
  completedAt?: Date;
  outputPath?: string;
  stderrPersistedOutputPath?: string;
  stdoutPersistedOutputPath?: string;
  outputBytes?: number;
  outputTruncated?: boolean;
  outputTail?: string;
  stderrBytes?: number;
  stderrTail?: string;
  stdoutBytes?: number;
  stdoutTail?: string;
  terminalId?: string;
  /** Tokens a finished background agent spent (absent while it runs and for other task kinds). */
  totalTokens?: number;
}

export type BackgroundTaskStartedPayload = BackgroundTaskPayloadBase & {
  status: "running";
};

export type BackgroundTaskUpdatedPayload = BackgroundTaskPayloadBase;

export type BackgroundTaskCompletedPayload = BackgroundTaskPayloadBase & {
  status: Exclude<BackgroundTaskStatus, "running">;
};

/**
 * one one workflow run progress event (father session). Field and {@link DynamicWorkflowRunEvent} the similar —
 * **One console, two consumers**: `listEvents` The event page is the same as the session event here with the same border load
 * Therefore, the reading does not require two sets of interpretation rules.`type` Has been taken over by the session event envelope, so the engine event type is called `eventType`.
 */
export interface DynamicWorkflowRunProgressPayload {
  runId: string;
  /** Start this time run of CreateWorkflow Tools Calling (tools card) → The link key on the detail page). */
  toolCallId?: ToolCallId | string;
  /** journal sequence (`appendEvent` The event record; the event record; cursor The same foot with it. */
  sequence: number;
  /** Type of Engine Events: run-started / actor-created / node-* / usage-updated / log / report / phase-entered / run-settled. */
  eventType: string;
  payload: Record<string, unknown>;
  truncated?: boolean;
  /** The field ( toProgressPayload): `actor-created` At the meeting of the representative id (driver made by `sess_dwf-…`). */
  actorSessionId?: string;
  /**
   * The field (and `actorSessionId` similarly, see toProgressPayload): to be run of `run-launched.inputId`.
   * Only hanging `actor-created` / `run-settled` In the two cases, the subcontinent will return to the start run Before the upgrade run no `run-launched`, The field is absent.
   */
  launchInputId?: string;
}

export interface PermissionRequestedPayload {
  requestId?: string;
  toolCallId: ToolCallId;
  toolName: string;
  riskLevel: RiskLevel;
  reason: string;
  input: unknown;
  /** sha256 of the canonical `{ requestId, toolName, input }` the prompt describes (row 1967). */
  actionDigest?: string;
  suggestedPermissionUpdates?: PermissionUpdate[];
  origin?: InteractionRequestOrigin;
  /**
   * The instrument of self-confirmation pre-view, by `prepareApproval` The result is recurring display The project,
   * let ask Share the same set of boundary shapes with the result card, not adding new boundary fields.
   */
  display?: ToolResultDisplayPayload;
  fullAccessSupported?: boolean;
  optionsPolicy?: PermissionOptionsPolicy;
  /** False when the asker cannot receive written feedback (external agents, specs/external-agents.md). */
  feedbackSupported?: boolean;
  /** Server-computed origin for the per-task browser site option (see PermissionBrokerRequest). */
  browserSiteOrigin?: string;
  /** The confirmation may allow Full access for the run's workflow actors (see PermissionBrokerRequest). */
  workflowActorsFullAccessOffered?: boolean;
}

export interface PermissionResolvedPayload {
  requestId?: string;
  toolCallId: ToolCallId;
  decision: PermissionDecision;
  reason?: string;
  modifiedInput?: unknown;
  /** Present only when the approval reviewer approved the request (specs/approval-reviewer.md). */
  reviewerApproval?: ApprovalReviewerApproval;
  reviewerDenial?: ApprovalReviewerDenial;
  /** The user explicitly denied the request in Orvlet (specs/denied-action-retry.md). */
  deniedByUser?: true;
  /** One fresh retry of exactly this action may be approved; the action's digest. */
  retryActionDigest?: string;
}

/** Approval reviewer state of a pending permission request (specs/approval-reviewer.md). */
export interface PermissionReviewerUpdatedPayload {
  requestId: string;
  toolCallId: ToolCallId;
  state: ApprovalReviewerState;
}

export interface PermissionDeniedPayload {
  toolCallId: ToolCallId;
  toolName: string;
  reason: string;
  inputSummary?: unknown;
}

export type UserInputAutoResolutionState =
  | {
      state: "hiddenGrace" | "visibleCountdown";
      startedAt: number;
      visibleAt: number;
      deadlineAt: number;
    }
  | {
      state: "snoozed";
      startedAt: number;
      snoozedAt: number;
    };

export interface UserInputAutoResolutionUpdatedPayload {
  interactionId: string;
  toolCallId: ToolCallId;
  autoResolution: UserInputAutoResolutionState;
}

export interface WorkspaceHookReviewRequestedPayload {
  request: unknown;
}

export interface WorkspaceHookReviewSettledPayload {
  interactionId: string;
  state: "resolved" | "timed_out" | "configuration_error";
  reasonCode?: string;
}

export interface WorkspaceHookReviewSupersededPayload {
  interactionId: string;
  supersededByInteractionId: string;
}

// The soft door prohibited:Access level after completion of the evaluation pending The state.
// pendingCount = configuredEnabled && admissionClass === "pending" Number of Statements;
// pendingCount === 0 → The project will snapshot.workspaceHookAdmission put it null(The message disappears).
export interface WorkspaceHookAdmissionUpdatedPayload {
  pendingCount: number;
  bundleDigest: string;
  workspaceIdentity?: string;
}

/** An interrupted turn the user may resume or discard (specs/interrupted-turns.md). */
export interface TurnInterruptionState {
  anchorMessageId: string;
  reason: "ended" | "sleep" | "network";
  interruptedAt: number;
  unknownToolCalls: Array<{ toolCallId: string; toolName: string; title?: string; outputTail?: string }>;
  pendingModelStep: boolean;
  /** Why the turn stopped, in the reporter's words (row 3107: an external agent's limit text). Display only. */
  failureDetail?: string;
  /** Background Bash commands the turn started without a reported result (specs/interrupted-turns.md). */
  backgroundCommands?: Array<{ toolCallId: string; title?: string; state?: "running" | "unknown"; outputTail?: string }>;
  /** Files changed since the turn started (specs/interrupted-turns.md, "Working-tree snapshots"). */
  files?: { takenAt: number; late: boolean; changedCount: number; changedPaths: string[]; restoredAt?: number };
  /** Recent text of the project's terminals from the owning Host (specs/interrupted-terminal-scrollback-v153-row-1230.md). */
  terminals?: {
    capturedAt: number;
    tabs: Array<{ terminalId: string; label: string; outputTail: string; truncated: boolean }>;
  };
}

export interface TranscriptSaveChangedPayload {
  state: "failed" | "disabled";
  since: number;
  reason?: string;
}

export interface TurnInterruptionChangedPayload {
  interruption: TurnInterruptionState | null;
}

export interface AdvisorModelChangedPayload {
  modelSelection: { providerId: string; modelId: string } | null;
}

export interface AgentProfileDefaultsChangedPayload {
  generationDefaults: import("@orvlet/shared").AgentGenerationDefaults | null;
}

export interface TaskMemoryChangedPayload {
  enabled: boolean;
}

/** The task's priority service-tier request (specs/session-fast-mode.md). */
export interface FastModeChangedPayload {
  enabled: boolean;
}

/** The task's explicit provider processing-tier selection (specs/session-fast-mode.md). */
export interface TaskServiceTierChangedPayload {
  selection: "inherit" | "priority" | "default" | "flex";
}

/** One change a memory tool made to the project memory folder (specs/agent-memory.md). */
export interface MemoryChangedPayload {
  /** Id of the undo journal (`<memoryRoot>/.memory-undo/<changeId>.json`). */
  changeId: string;
  toolName: string;
  /** `retain`, or the MemoryEdit action (`update`, `pin`, `forget`, …). */
  action: string;
  /** Memory names the change touched. */
  names: string[];
  /** One English line for the conversation, for example "Memory saved: deploy-order". */
  summary: string;
  toolCallId?: string;
}

export interface MemoryChangeUndonePayload {
  changeId: string;
  names: string[];
}

/** Why automatic recall chose a memory (specs/memory-auto-recall.md, "The bar"). */
export type MemoryRecallMatch = "keywords" | "meaning" | "keywordsAndMeaning";

/** Memories added to a user turn by automatic recall (specs/memory-auto-recall.md). */
export interface MemoryRecalledPayload {
  /** Memory names in the order they were added. */
  names: string[];
  /** `matchedBy[i]` is why `names[i]` qualified: shared words, similarity, or both. */
  matchedBy: MemoryRecallMatch[];
  /** `hybrid` when vectors from the local encoder were used to rank, else `keywords`. */
  mode: "hybrid" | "keywords";
  /** Memories ranked by keywords only because they are not encoded yet. */
  pending: number;
  /** One English line for the conversation, for example "Recalled from memory: deploy-order". */
  summary: string;
  /** The task that wrote each of `names` (same order, null for a memory the user wrote); row 1873. */
  sourceTasks?: Array<string | null>;
}

/** One fresh retry of the denied call `toolCallId` runs as `retryToolCallId` (specs/denied-action-retry.md). */
export interface DeniedActionRetryAdmittedPayload {
  toolCallId: ToolCallId;
  retryToolCallId: string;
}

export type PermissionDecision = "allow" | "deny" | "escalate" | "modify";

export type TargetChangedAction =
  | "set"
  | "status_updated"
  | "cleared"
  | "usage_accounted"
  | "run_started"
  | "run_finished"
  | "summary_updated";

export type TargetChangedSource = "command" | "tool" | "runtime";

export interface TargetChangedPayload {
  action: TargetChangedAction;
  source: TargetChangedSource;
  target: SessionGoal | null;
  previousTarget?: SessionGoal | null;
}

// -----------------------------------------------
// Supporting Types
// -----------------------------------------------

export interface Attachment {
  type: "file" | "image" | "pdf" | "url";
  path?: string;
  content?: string;
  mimeType?: string;
}

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCalls?: ToolCallPayload[];
  toolCallId?: string;
}

export interface ToolCallPayload {
  id: ToolCallId;
  name: string;
  input: unknown;
}

export interface ToolResultPayload {
  success: boolean;
  content: string;
  display?: ToolResultDisplayPayload;
  perf?: import("../tools/performance.js").ToolExecutionTelemetry;
  error?: ErrorPayload;
  truncated?: boolean;
  originalBytes?: number;
  returnedBytes?: number;
  budgetStrategy?: string;
  artifactPath?: string;
  /** Content-aware reduction of a saved output, with original and reduced token estimates. */
  reduction?: import("../tools/tool-result-metadata.js").ToolResultReductionMetadata;
}

export interface ToolSchedulePayload {
  parallelGroups: ToolCallId[][];
  executionOrder: ToolCallId[];
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheTokens?: number;
}

export interface ErrorPayload {
  code?: string;
  detail?: string;
  /** The deepest error chain wrapper frame The primary message, For client telemetry positioning the root. */
  underlyingErrorMessage?: string;
  /** The same bottom frame of detail/errorDetails/details The content. */
  underlyingErrorDetail?: string;
  type: string;
  message: string;
  attribution?: ErrorAttribution;
  retryable?: boolean;
  stack?: string;
  data?: unknown;
}

/** It only carries the accumulable failure facts, does not include the request original, evidence, URL or monitoring strategy. */
export interface ErrorAttribution {
  source?: "provider" | "runtime" | "tool" | "network";
  reason?: string;
  errorPhase?: ModelApiErrorPhase;
  exceptionKind?: ModelFailureExceptionKind;
  providerId?: string;
  modelId?: string;
  providerKind?: string;
  transport?: "http" | "sse" | "websocket";
  statusCode?: number;
  providerErrorCode?: string;
  retryable?: boolean;
}

// CollaborationMode and RiskLevel are re-exported from ports

// -----------------------------------------------
// Event Factory
// -----------------------------------------------

export function createSessionEvent<T>(
  type: SessionEventType,
  sessionId: SessionId,
  payload: T,
  options?: {
    turnId?: TurnId;
    traceId?: TraceId;
    sequenceNumber?: number;
  },
): SessionEvent {
  return {
    id: crypto.randomUUID() as EventId,
    sessionId,
    turnId: options?.turnId,
    type,
    timestamp: new Date(),
    traceId: options?.traceId ?? (crypto.randomUUID() as TraceId),
    sequenceNumber: options?.sequenceNumber ?? 0,
    payload,
  };
}

export function createModelUsageSummaryFromEvents(
  events: readonly SessionEvent[],
): ModelUsageSummary | undefined {
  const usages: ModelUsage[] = [];

  for (const event of events) {
    if (event.type !== SessionEventType.ModelComplete) continue;
    const payload = event.payload as Partial<ModelCompletePayload>;
    if (payload.usage) {
      usages.push(payload.usage as ModelUsage);
    }
  }

  return createModelUsageSummary(usages);
}

export type SessionEventPayload =
  | SessionCreatedPayload
  | SessionResumedPayload
  | SessionForkedPayload
  | SessionCompactedPayload
  | SessionTitleUpdatedPayload
  | SessionModeChangedPayload
  | TurnStartedPayload
  | TurnInputReceivedPayload
  | TurnSteerQueuedPayload
  | TurnSteerDeliveryChangedPayload
  | TurnSteerDispatchChangedPayload
  | TurnSteerDrainedPayload
  | TurnSteerReorderedPayload
  | QueueAutoDrainChangedPayload
  | FollowupModeChangedPayload
  | TaskMcpServersChangedPayload
  | ExternalAgentChangedPayload
  | ExternalAgentCommandsChangedPayload
  | AiChangedPayload
  | TurnSteerRejectedPayload
  | TurnSteerDiscardedPayload
  | TurnStopRequestedPayload
  | SessionInputPromotedPayload
  | TurnCompletePayload
  | TurnErrorPayload
  | UserMessagePayload
  | AssistantMessagePayload
  | SystemMessagePayload
  | ModelRequestPayload
  | ModelSelectedPayload
  | ModelStreamingPayload
  | StreamingToolLedgerPayload
  | StreamRecoveryAnchorPayload
  | StreamRecoveryStartedPayload
  | StreamRecoveryAnchorSelectedPayload
  | StreamRecoveryTailDiscardedPayload
  | StreamRecoveryRetryStartedPayload
  | StreamRecoveryBlockedPayload
  | ModelNetworkStatusPayload
  | ModelAnomalyWarningPayload
  | ModelFallbackPayload
  | TaskBudgetStoppedPayload
  | TaskRoutingChangedPayload
  | FastModeChangedPayload
  | TaskServiceTierChangedPayload
  | ModelRoutedPayload
  | ModelRefusedPayload
  | ReviewLoopResultPayload
  | ModelImagesOffloadedPayload
  | UnattendedFullAccessAttenuatedPayload
  | ExternalAgentResumeFallbackPayload
  | ExternalAgentFolderTrustPayload
  | VideoAnalysisProgressPayload
  | ContextReloadedPayload
  | WorkingFolderReportedPayload
  | DecisionReportedPayload
  | StreamRuleFiredPayload
  | NetworkRequestStatusPayload
  | ModelCompletePayload
  | TurnFileChangesCapturedPayload
  | TargetCompletionVerificationPayload
  | ModelErrorPayload
  | ToolCallScheduledPayload
  | ToolCallStartedPayload
  | ToolCallProgressPayload
  | ToolCallResultPayload
  | ToolCallErrorPayload
  | ToolBatchCompletePayload
  | BackgroundTaskStartedPayload
  | BackgroundTaskUpdatedPayload
  | BackgroundTaskCompletedPayload
  | DynamicWorkflowRunProgressPayload
  | PermissionRequestedPayload
  | PermissionResolvedPayload
  | PermissionDeniedPayload
  | DeniedActionRetryAdmittedPayload
  | UserInputAutoResolutionUpdatedPayload
  | PermissionReviewerUpdatedPayload
  | WorkspaceHookReviewRequestedPayload
  | WorkspaceHookReviewSettledPayload
  | WorkspaceHookReviewSupersededPayload
  | WorkspaceHookAdmissionUpdatedPayload
  | HookRunLifecyclePayload
  | CompactLifecyclePayload
  | MicrocompactBoundaryEventPayload
  | CheckpointCreatedPayload
  | RewindTriggeredPayload
  | CompactBoundaryPayload;
