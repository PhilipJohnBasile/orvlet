/* oxlint-disable max-lines -- v4 snapshot schema is a frozen cross-process contract; additions stay grouped here. */
// The ConversationSnapshot A area.
// Update semantics for a region: the entire field is replaced (`state.updated`), never deep-merged — deep merge is the mother of confusion.
import { z } from "zod";
import { blockedDialogDescriptorSchema } from "../cli-and-ops/terminal-osc7577-and-notices.js";
import { sharedContextImportStateSchema } from "./shared-context-import.js";
export { sharedContextImportStateSchema } from "./shared-context-import.js";
import { conversationInputDispatchSchema, conversationInputIntentSchema } from "./input-intent.js";
import {
  orvletContextUsageBreakdownSchema,
  orvletContextUsageDetailSchema,
  orvletInteractionRequestOriginSchema,
  orvletPermissionResponseSchema,
  orvletSessionContextCacheUsageSchema,
} from "../orvlet-protocol-legacy-types.js";
import { approvalReviewerStateSchema } from "../approval-reviewer.js";
import { mcpElicitationFormSchema, mcpElicitationUrlSchema } from "../mcp-elicitation.js";
import { timestampSchema } from "./core.js";
import { conversationRowSchema } from "./rows.js";
import { toolCallDisplaySchema } from "./toolDisplay.js";

import { workspaceHookReviewRequestPayloadSchema } from "./workspace-hook-review.js";
import { workflowRunsStateSchema } from "./workflow-runs.js";
import { sessionConfigStateSchema, sessionModelTransitionSchema } from "./session-config.js";
export {
  sessionConfigStateSchema,
  sessionModelTransitionSchema,
  type SessionConfigState,
  type SessionModelTransition,
} from "./session-config.js";
// ── SessionControl ──
export const sessionPhaseSchema = z.enum([
  // The draft judgment is retained — pure memory, seen by sessions-index, no row,
  // Not persisted; disappears on CLI restart; when firstInput arrives → prewarming/running.
  // Exception: a first input held for worktree setup readiness is admitted to the durable queue
  // while the phase stays draft; its summary carries hasQueuedInput and it is a listed task.
  "draft",
  "prewarming",
  "running",
  "completedSuccess",
  "completedInterrupted",
  "error",
]);
export type SessionPhase = z.infer<typeof sessionPhaseSchema>;

export const stopTargetKindSchema = z.enum([
  "assistant",
  "tool",
  "subagent",
  "compact",
  "goalVerifier",
  "goalContinuation",
  "turnSteer",
  "mixed",
  "unknown",
]);
export type StopTargetKind = z.infer<typeof stopTargetKindSchema>;

export const activeWorkSummarySchema = z.object({
  kind: z.enum([
    "primaryTurn",
    "foregroundSubagent",
    "compact",
    "goalVerifier",
    "goalContinuation",
    "turnSteer",
  ]),
  foregroundExecutionId: z.string().min(1).optional(),
  startedAt: timestampSchema,
});
export type ActiveWorkSummary = z.infer<typeof activeWorkSummarySchema>;

// The error code is divided into fault.*, proto.* and guard.*.
export const errorAttributionSchema = z
  .object({
    source: z.enum(["provider", "runtime", "tool", "network"]).optional(),
    reason: z.string().min(1).max(160).optional(),
    errorPhase: z
      .enum([
        "prepare",
        "configuration",
        "connect",
        "response",
        "stream",
        "parse",
        "validation",
        "unhandled",
      ])
      .optional(),
    exceptionKind: z
      .enum([
        "api_call",
        "generic",
        "protocol",
        "provider_business",
        "transport",
        "type_error",
        "validation",
      ])
      .optional(),
    providerId: z.string().min(1).max(160).optional(),
    modelId: z.string().min(1).max(160).optional(),
    providerKind: z.string().min(1).max(160).optional(),
    transport: z.enum(["http", "sse", "websocket"]).optional(),
    statusCode: z.number().int().min(100).max(599).optional(),
    providerErrorCode: z.string().min(1).max(160).optional(),
    retryable: z.boolean().optional(),
  })
  .strict();
export type ErrorAttribution = z.infer<typeof errorAttributionSchema>;

export const sessionErrorInfoSchema = z.object({
  code: z.string(),
  message: z.string(),
  recoverable: z.boolean(),
  at: timestampSchema,
  source: z.enum(["provider", "runtime", "tool", "network"]),
  traceId: z.string().optional(),
  detail: z.string().optional(),
  underlyingErrorMessage: z.string().optional(),
  underlyingErrorDetail: z.string().optional(),
  attribution: errorAttributionSchema.optional(),
});
export type SessionErrorInfo = z.infer<typeof sessionErrorInfoSchema>;

export const apiRetryStateSchema = z.object({
  attempt: z.number(),
  maxAttempts: z.number(),
  nextRetryAt: timestampSchema,
  reasonCode: z.string(),
});
export type ApiRetryState = z.infer<typeof apiRetryStateSchema>;

// specs/provider-neutral-models.md "Waiting for the first token": a main-turn model request has
// started and has not streamed its first token yet. Absent when no request is waiting.
export const modelWaitStateSchema = z.object({
  startedAt: timestampSchema,
  /** Prompt positions processed of the prompt's total, when the server streams progress. */
  progress: z.object({ processed: z.number().int().nonnegative(), total: z.number().int().positive() }).optional(),
});
export type ModelWaitState = z.infer<typeof modelWaitStateSchema>;

export const sessionControlSchema = z.object({
  phase: sessionPhaseSchema,
  // The value (= phase ∈ completed*) is easy for the UI to keep.
  sessionEnded: z.boolean(),
  canStop: z.boolean(),
  stopState: z.enum(["idle", "stoppable", "stopping"]),
  stopTargetKind: stopTargetKindSchema,
  // Light evidence / suspension is a recommendation; the UI should not treat it as a suggested flag.
  // `hasBackgroundWork` is not in the payload: the client derives it from `backgroundWorks.some(w => w.status === "running")`.
  activeWorks: z.array(activeWorkSummarySchema),
  lastError: sessionErrorInfoSchema.nullable(),
  apiRetry: apiRetryStateSchema.nullable(),
  modelWait: modelWaitStateSchema.nullable().optional(),
});
export type SessionControl = z.infer<typeof sessionControlSchema>;

// ── availability and inputRouting ──
export const actionAvailabilitySchema = z.discriminatedUnion("allowed", [
  z.object({ allowed: z.literal(true) }),
  // reasonCode = product-protocol guard id; drives the disabled tooltip.
  z.object({ allowed: z.literal(false), reasonCode: z.string() }),
]);
export type ActionAvailability = z.infer<typeof actionAvailabilitySchema>;

export const sessionActionAvailabilitySchema = z.object({
  fork: actionAvailabilitySchema,
  compact: actionAvailabilitySchema,
  switchModelConfig: actionAvailabilitySchema,
  setFollowupMode: actionAvailabilitySchema,
  queueEdit: actionAvailabilitySchema,
  sendQueuedNow: actionAvailabilitySchema,
  pauseGoal: actionAvailabilitySchema,
  resumeGoal: actionAvailabilitySchema,
});
export type SessionActionAvailability = z.infer<typeof sessionActionAvailabilitySchema>;

export const inputRoutingSchema = z.object({
  // choice: held dropdown when completed + queue > 0 + autoDrain = false.
  // The entry is silent within the team; the client shows a "clean" queue after sending, and retaining the queue sends immediately.
  mode: z.enum(["startNow", "enqueue", "guide", "reject", "choice"]),
  // mode=reject will be carried; enqueue/guide/choice may also be carried (the reason for not returning it as guide does not hold).
  reasonCode: z.string().optional(),
});
export type InputRouting = z.infer<typeof inputRoutingSchema>;

// ── meta (session-level metadata: title). renameSession/automatic title is handled here. ──
export const sessionMetaStateSchema = z.object({
  title: z.string(),
  // default = not named; generated = automatically created by the model; custom = manually renamed by the user (no longer covered by the automatic title).
  titleSource: z.enum(["default", "generated", "custom"]),
});
export type SessionMetaState = z.infer<typeof sessionMetaStateSchema>;

/**
 * Shares the imported read-only source tags.
 *
 * shared_context The original text is used only for the model and cannot be passed userInput row Fascinating to the session bubble;
 * This is additive The data give Desktop In the new session, it is still clear to tell users where the following text comes from.
 */
export type { SharedContextImportState } from "./shared-context-import.js";

// ── usage. conflation: Value is not changed──
export const sessionUsageStateSchema = z.object({
  contextWindow: z
    .object({
      usedTokens: z.number(),
      maxTokens: z.number(),
      autoCompactThresholdTokens: z.number().nullable(),
      cache: orvletSessionContextCacheUsageSchema.optional(),
      breakdown: orvletContextUsageBreakdownSchema.optional(),
      /** Named contributors of the last main-session request (specs/session-info-panel.md). */
      detail: orvletContextUsageDetailSchema.optional(),
    })
    .nullable(),
  cumulative: z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheReadTokens: z.number(),
    cacheWriteTokens: z.number(),
  }),
});
export type SessionUsageState = z.infer<typeof sessionUsageStateSchema>;

// ── queue (No, persistence, rule: CLI (Process is dead, client, re-release is decided by the user after reconciliation)──
export const queueItemSchema = conversationInputIntentSchema.extend({
  editLock: z.object({
    editorId: z.string().min(1).max(128),
    leaseId: z.string().min(1).max(128),
    lockedAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative(),
  }).strict().optional(),
  dispatch: conversationInputDispatchSchema.extend({
    state: z.enum(["queued", "reserved", "promoting"]),
  }),
  toolDisallowlist: z.array(z.string().min(1)).optional(),
});
export type QueueItem = z.infer<typeof queueItemSchema>;

export const queueStateSchema = z.object({
  items: z.array(queueItemSchema),
  // stop after = false (suspending the line; setAutoDrain to recover.
  autoDrain: z.boolean(),
  // additive: When the old is missing UI Use of the General Suspension Document; Stop/TurnError The cause document can be shown.
  pauseReason: z.enum(["stopped", "manual", "error"]).optional(),
});
export type QueueState = z.infer<typeof queueStateSchema>;

// ── pendingInteractions (blocking interaction → The state)──
export const MAX_PERMISSION_FEEDBACK_CHARS = 4_096;

export const PERMISSION_FULL_ACCESS_OPTION_ID = "fullAccess";
const permissionOptionSchema = z.object({
  optionId: z.string(),
  label: z.string(),
  kind: z.enum(["allowOnce", "allowAlways", "deny", "custom"]),
  response: orvletPermissionResponseSchema.optional(),
});

export const permissionRequestPayloadSchema = z.object({
  kind: z.literal("permission"),
  toolCallId: z.string(),
  toolName: z.string(),
  summary: z.string(),
  detail: z.unknown(),
  // The exact action this answer binds (row 1967): sha256 of { requestId, toolName, input }.
  actionDigest: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  // additive: previous snapshot The lack of province UI Not displaying feedback input; V4 The new projection is opened.
  freeText: z.boolean().optional(),
  origin: orvletInteractionRequestOriginSchema.optional(),
  /** Row #3401: semantic blocked dialog kind (`approval`, `credential`, `sandbox`, `network`, `policy`, `owner_prerequisite`, `question`); Pi aliases normalize on parse. */
  blockedKind: blockedDialogDescriptorSchema.shape.blockedKind.optional(),
  // Confirmation of the tool self-inquiry preview, reuse row of display Projects (the same form of limit) = pure text ask.
  display: toolCallDisplaySchema.optional(),
  // Independence additive Capacity: Old UI Ignoring this field, it remains only showing the original options, There is no semi-performance authorized entrance.
  fullAccessOption: permissionOptionSchema
    .extend({
      optionId: z.literal(PERMISSION_FULL_ACCESS_OPTION_ID),
      kind: z.literal("custom"),
    })
    .optional(),
  options: z.array(permissionOptionSchema),
});
export type PermissionRequestPayload = z.infer<typeof permissionRequestPayloadSchema>;

export const userInputOptionPayloadSchema = z.object({
  value: z.string(),
  label: z.string(),
  description: z.string().optional(),
  preview: z.string().optional(),
});
export type UserInputOptionPayload = z.infer<typeof userInputOptionPayloadSchema>;

export const userInputQuestionPayloadSchema = z.object({
  question: z.string(),
  header: z.string(),
  options: z.array(userInputOptionPayloadSchema),
  multiSelect: z.boolean().optional(),
});
export type UserInputQuestionPayload = z.infer<typeof userInputQuestionPayloadSchema>;

export const userInputRequestPayloadSchema = z.object({
  kind: z.literal("userInput"),
  prompt: z.string(),
  freeText: z.boolean(),
  options: z.array(z.object({ optionId: z.string(), label: z.string() })).optional(),
  // true → Input box is password-based, client is not in draft/The history.
  sensitive: z.boolean().optional(),
  toolName: z.string().optional(),
  toolCallId: z.string().optional(),
  traceId: z.string().optional(),
  input: z.unknown().optional(),
  schema: z.unknown().optional(),
  questions: z.array(userInputQuestionPayloadSchema).optional(),
  currentQuestionIndex: z.number().optional(),
  answerDrafts: z.record(z.string(), z.array(z.string())).optional(),
  origin: orvletInteractionRequestOriginSchema.optional(),
  /** Row #3401: semantic blocked dialog kind (`question`, `credential`, `approval`, etc.); Pi aliases normalize on parse. */
  blockedKind: blockedDialogDescriptorSchema.shape.blockedKind.optional(),
  // Additive MCP requests (specs/mcp-elicitation.md). Old UIs ignore these and have no accept path;
  // URL payloads contain sensitive query strings and are delivered only in the live interaction.
  mcpElicitation: mcpElicitationFormSchema.optional(),
  mcpElicitationUrl: mcpElicitationUrlSchema.optional(),
}).superRefine((payload, context) => {
  if (payload.mcpElicitation && payload.mcpElicitationUrl) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["mcpElicitationUrl"], message: "An MCP interaction must have one mode" });
  }
});
export type UserInputRequestPayload = z.infer<typeof userInputRequestPayloadSchema>;

export const interactionAutoResolutionSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.enum(["hiddenGrace", "visibleCountdown"]),
    startedAt: timestampSchema,
    visibleAt: timestampSchema,
    deadlineAt: timestampSchema,
  }),
  z.object({
    state: z.literal("snoozed"),
    startedAt: timestampSchema,
    snoozedAt: timestampSchema,
  }),
]);
export type InteractionAutoResolution = z.infer<typeof interactionAutoResolutionSchema>;

export const pendingInteractionSchema = z
  .object({
    interactionId: z.string(),
    kind: z.enum(["permission", "userInput", "workspaceHookReview"]),
    // null = Session Level (e.g., session level) provider Interaction and workspace Hook review).
    anchorRowId: z.number().nullable(),
    createdAt: timestampSchema,
    autoResolution: interactionAutoResolutionSchema.optional(),
    // Approval reviewer state of a permission request (specs/approval-reviewer.md).
    reviewer: approvalReviewerStateSchema.optional(),
    payload: z.discriminatedUnion("kind", [
      permissionRequestPayloadSchema,
      userInputRequestPayloadSchema,
      workspaceHookReviewRequestPayloadSchema,
    ]),
  })
  .superRefine((interaction, context) => {
    if (interaction.kind !== interaction.payload.kind) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["kind"],
        message: "pending interaction kind must match payload kind",
      });
    }
    if (interaction.kind !== "permission" && interaction.reviewer) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reviewer"],
        message: "only permission interactions carry approval reviewer state",
      });
    }
    if (interaction.kind === "workspaceHookReview" && interaction.autoResolution) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["autoResolution"],
        message: "workspaceHookReview cannot use AskUserQuestion auto-resolution",
      });
    }
    if (
      interaction.payload.kind === "workspaceHookReview" &&
      interaction.interactionId !== interaction.payload.interactionId
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["interactionId"],
        message: "workspaceHookReview interaction id must match its immutable payload",
      });
    }
  });
export type PendingInteraction = z.infer<typeof pendingInteractionSchema>;

// ── pendingCommands / backgroundWorks ──
export const commandStateSummarySchema = z.object({
  commandId: z.string(),
  clientId: z.string(),
  type: z.string(),
  state: z.enum(["accepted", "executing"]),
  at: timestampSchema,
});
export type CommandStateSummary = z.infer<typeof commandStateSummarySchema>;

/** Longest command text a background work summary carries; longer commands are cut. */
export const BACKGROUND_WORK_COMMAND_MAX_CHARS = 4000;

export const backgroundWorkSummarySchema = z.object({
  workId: z.string(),
  // workflow = workflow run (CreateWorkflow).**Closed value added cost**:
  // The old desk receives an unknown value state.updated patch Analysis failure (the illegal value of the known key is erroneous, not disconnected),
  // So the whole was assembler rejected and resync of snapshot give the same value, the same failure — it cannot be elegantly lowered.
  // CLI The publication with the desktop makes it acceptable.
  kind: z.enum(["bash", "subagent", "workflow", "monitor"]),
  title: z.string(),
  // resultPending = It is done, the result is continuation inbox Waiting for the front room;
  // The post post disappears (the result becomes origin=backgroundResult of userInput row).
  status: z.enum(["running", "resultPending", "failed", "cancelled"]),
  startedAt: timestampSchema,
  endedAt: timestampSchema.optional(),
  cancellable: z.boolean().optional(),
  // Who stopped a cancelled work: the user, or the agent through TaskStop (row 2841).
  stoppedBy: z.enum(["user", "agent"]).optional(),
  blocked: z.boolean().optional(),
  anchorRowId: z.number().nullable(),
  childSessionId: z.string().optional(),
  // The shell command of a `bash` work (specs/background-tasks.md, Copy command). Optional:
  // older runtimes omit it and the desktop then offers no copy action.
  command: z.string().max(BACKGROUND_WORK_COMMAND_MAX_CHARS).optional(),
  // Tokens a finished background agent spent (specs/background-tasks.md). Absent while it runs.
  totalTokens: z.number().int().nonnegative().optional(),
});
export type BackgroundWorkSummary = z.infer<typeof backgroundWorkSummarySchema>;

// subagent The operation belongs conversation Projects of authority, not renderer Question of cache.
// ended Detailed Keeping cursor query; snapshot Only carry the total number of directories, to avoid the number of co-operation depending on the query time order.
export const runningSubagentSummarySchema = z.object({
  childSessionId: z.string(),
  agentId: z.string().optional(),
  toolCallId: z.string().optional(),
  subagentType: z.string(),
  title: z.string(),
  summary: z.string().optional(),
  status: z.enum(["running", "waiting", "blocked"]),
  startedAt: timestampSchema.optional(),
});
export type RunningSubagentSummary = z.infer<typeof runningSubagentSummarySchema>;

export const subagentProjectionStateSchema = z.object({
  revision: z.number().int().nonnegative(),
  childSessionIds: z.array(z.string()),
  running: z.array(runningSubagentSummarySchema),
  endedTotal: z.number().int().nonnegative(),
});
export type SubagentProjectionState = z.infer<typeof subagentProjectionStateSchema>;

// ── goal / plan ──
export const planItemSchema = z.object({
  id: z.string(),
  content: z.string(),
  status: z.enum(["pending", "inProgress", "completed"]),
});
export type PlanItem = z.infer<typeof planItemSchema>;

export const goalIterationStateSchema = z.object({
  iteration: z.number().int().positive(),
  items: z.array(planItemSchema),
  updatedAt: timestampSchema,
});
export type GoalIterationState = z.infer<typeof goalIterationStateSchema>;

export const goalStateSchema = z.object({
  // default Compatible only for old fast images; new projections always carry the current target Identity and time facts.
  targetId: z.string().default(""),
  objective: z.string(),
  summaryTitle: z.string().nullable().default(null),
  // Goal budgets (specs/model-cost-and-budgets.md "Goal budget"); absent from agents of earlier builds.
  tokenBudget: z.number().int().positive().nullable().optional(),
  costBudgetUsd: z.number().positive().nullable().optional(),
  timeUsedSeconds: z.number().int().nonnegative().default(0),
  activeRunStartedAtMs: z.number().int().nonnegative().nullable().default(null),
  // paused: stop Effect on any foreground work when target Forced entry ( stopPausesActiveGoalTarget).
  // notSatisfied and failed Separation: The first is effective conclusion, the latter is verification process failure.
  status: z.enum(["active", "paused", "verifying", "verified", "notSatisfied", "failed"]),
  iteration: z.number(),
  verifications: z.array(
    z.object({
      iteration: z.number(),
      outcome: z.enum(["pass", "notSatisfied", "failed"]),
      at: timestampSchema,
      anchorRowId: z.number().nullable(),
      reason: z.string().optional(),
      nextAction: z.string().optional(),
    }),
  ),
  iterations: z.array(goalIterationStateSchema).default([]),
});
export type GoalState = z.infer<typeof goalStateSchema>;

export const planStateSchema = z.object({
  items: z.array(planItemSchema),
  updatedAt: timestampSchema,
});
export type PlanState = z.infer<typeof planStateSchema>;

// ── Snapshot The general ──
export const rowsWindowSchema = z.object({
  // The back window, rowId The order.
  window: z.array(conversationRowSchema),
  // Current full line number (which will be reduced after cutting; only for rolling line estimates).
  totalCount: z.number(),
  // The whole line rowId; window First is equal to it ⇔ It has reached the top (Travel page determined).
  firstRowId: z.number().nullable(),
});
export type RowsWindow = z.infer<typeof rowsWindowSchema>;

// The soft door prohibited(Soft Gate): Session level pending review hook state of access.
// snapshot and StatePatch(delta.ts)shared,Guaranteed the projection pattern and the fast-sight field synchronization.
export const workspaceHookAdmissionStateSchema = z.object({
  pendingCount: z.number().int().nonnegative(),
  bundleDigest: z.string(),
  workspaceIdentity: z.string().optional(),
});
export type WorkspaceHookAdmissionSnapshotState = z.infer<typeof workspaceHookAdmissionStateSchema>;

// An interrupted turn the user may resume or discard (specs/interrupted-turns.md). Owned by the
// agent CLI of the session; derived from the stored transcript and its interruption entries.
export const turnInterruptionStateSchema = z.object({
  anchorMessageId: z.string().min(1),
  reason: z.enum(["ended", "sleep", "network"]),
  interruptedAt: timestampSchema,
  unknownToolCalls: z
    .array(
      z.object({
        toolCallId: z.string(),
        toolName: z.string(),
        title: z.string().optional(),
        // The last lines of a Bash call's output file, which survives a crash (at most 4,000 characters).
        outputTail: z.string().max(4000).optional(),
      }),
    )
    .max(20),
  pendingModelStep: z.boolean(),
  // Why the turn stopped, in the words of whoever reported it (row 3107: an external agent's
  // subscription-limit text with its reset time). Display text only; never sent to a model.
  failureDetail: z.string().min(1).max(500).optional(),
  // Background Bash commands the interrupted turn started without a reported result
  // (specs/interrupted-turns.md): "running" per the live agent, "unknown" when the agent that
  // started them has ended.
  backgroundCommands: z
    .array(
      z.object({
        toolCallId: z.string(),
        title: z.string().optional(),
        state: z.enum(["running", "unknown"]).optional(),
        outputTail: z.string().max(4000).optional(),
      }),
    )
    .max(20)
    .optional(),
  // Recent text of the window's integrated terminals of this project, captured once by the owning
  // Host when the interruption was detected (specs/interrupted-terminal-scrollback-v153-row-1230.md).
  // Readable, redacted text only; never a command to re-run.
  terminals: z
    .object({
      capturedAt: timestampSchema,
      tabs: z
        .array(
          z.object({
            terminalId: z.string().min(1).max(64),
            label: z.string().max(120),
            outputTail: z.string().max(4000),
            truncated: z.boolean(),
          }),
        )
        .min(1)
        .max(4),
    })
    .optional(),
  // Files changed since the turn started, from its working-tree snapshot (specs/interrupted-turns.md,
  // "Working-tree snapshots and Restore files"). Absent without a snapshot or without a change.
  files: z
    .object({
      takenAt: timestampSchema,
      // The snapshot finished after a tool call of the turn had started.
      late: z.boolean(),
      changedCount: z.number().int().nonnegative(),
      changedPaths: z.array(z.string()).max(50),
      // Set after Restore files; Undo restore puts the files back to how they were before it.
      restoredAt: timestampSchema.optional(),
    })
    .optional(),
});
// Additive (specs/transcript-save-warning.md): null while the transcript is being saved.
export const transcriptSaveStateSchema = z.object({
  state: z.enum(["failed", "disabled"]),
  since: z.number(),
  reason: z.string().optional(),
});
export type TranscriptSaveSnapshotState = z.infer<typeof transcriptSaveStateSchema>;

export type TurnInterruptionSnapshotState = z.infer<typeof turnInterruptionStateSchema>;

// Sync of an imported conversation stopped (specs/imported-agent-chat-sync-v153-row-1395.md).
export const importSyncStateSchema = z.object({
  source: z.literal("cursor"),
  message: z.string().max(300),
  at: timestampSchema,
});
export type ImportSyncSnapshotState = z.infer<typeof importSyncStateSchema>;

export const conversationSnapshotSchema = z.object({
  protocolVersion: z.literal(1),
  sessionId: z.string(),
  logEpoch: z.string(),
  // The water level (= where the toSeq; The atomic value is derived from the memory).
  seq: z.number(),
  revision: z.number(),
  // A The District
  control: sessionControlSchema,
  availability: sessionActionAvailabilitySchema,
  inputRouting: inputRoutingSchema,
  // meta is frozen schema after that
  // additive added, must be brought default not to destroy the old picture/analysis of the old shipping end — the backup branch has set it up
  // must be filled, shared of round-trip The test was always red on that branch (not running at the time) root vitest The network).
  meta: sessionMetaStateSchema.default({ title: "", titleSource: "default" }),
  // Additive: previous CLI/The old fast picture is still processed according to the usual session when it does not take the field.
  sharedContextImport: sharedContextImportStateSchema.optional(),
  config: sessionConfigStateSchema,
  // Sustainable Facts of Stability live The client identifies one-time tips; the old fast-looking fields do not trigger when they lack.
  modelTransition: sessionModelTransitionSchema.nullable().default(null),
  usage: sessionUsageStateSchema,
  queue: queueStateSchema,
  pendingInteractions: z.array(pendingInteractionSchema),
  pendingCommands: z.array(commandStateSummarySchema),
  backgroundWorks: z.array(backgroundWorkSummarySchema),
  // optional Only old photos wire Compatibility; New CLI The initial position and every projection always carries the field.
  subagents: subagentProjectionStateSchema.optional(),
  // Cold photographs must be carried workflowRuns: Remove this, update it/He is running after re-connection run Silence will disappear
  // (The page is empty, and run It is still flying.) optional Just serving old photos wire and compatible.
  workflowRuns: workflowRunsStateSchema.optional(),
  goal: goalStateSchema.nullable(),
  plan: planStateSchema.nullable(),
  // The soft door prohibited(Soft Gate): additive field,must be brought default(null).
  // The old quick picture/The old shipping end does not carry this field → to analyze null,Not to damage compatibility(Respecting the Cold Rules).
  // pendingCount === 0 The projection layer null(The message disappears).
  workspaceHookAdmission: workspaceHookAdmissionStateSchema.nullable().default(null),
  // Additive (specs/interrupted-turns.md): null when the last turn was not interrupted.
  interruption: turnInterruptionStateSchema.nullable().default(null),
  transcriptSave: transcriptSaveStateSchema.nullable().default(null),
  // Additive (specs/imported-agent-chat-sync-v153-row-1395.md): present while sync needs review.
  importSync: importSyncStateSchema.optional(),
  // B The District
  rows: rowsWindowSchema,
});
export type ConversationSnapshot = z.infer<typeof conversationSnapshotSchema>;
