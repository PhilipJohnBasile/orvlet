import { tasteReplyAttributionSchema } from "../taste-reply-attribution.js";
import { turnBriefSchema } from "../turn-briefs.js";
/* eslint-disable max-lines -- Wave 8 integration: the v4 conversation row schemas are one discriminated union; splitting it would split the wire contract. */
// ConversationRow: The type contains itself.
// Three structural rules: a row is self-contained (rendering any line does not need to see any other line);
// Structural changes (row.upserted), text growth append (row.delta); turn is a row label, not a container.
import { z } from "zod";
import { executionOutputPreviewSchema } from "../execution-output-preview.js";
import { approvalReviewerApprovalSchema, approvalReviewerDenialSchema } from "../approval-reviewer.js";
import { aiAttributionSchema } from "../ai-participants.js";
import { timestampSchema } from "./core.js";
import { backgroundResultOriginMetaSchema, workflowLaunchMetaSchema } from "./workflow-row-meta.js";

// RowBase.rowId: unique within the session, never reused; the event log's determinism is a pure function.
const rowBaseFields = {
  rowId: z.number(),
  turnId: z.string(),
  // canonical identity: must always be provided by the new CLI; optional only for compatibility with older versions.
  // entityId establishes a permanent entity; productTurnId is a product turn, not something for the UI to guess.
  entityId: z.string().min(1).optional(),
  productTurnId: z.string().min(1).optional(),
  visibility: z.literal("visible").optional(),
  // Every row of a private `!!command` turn (specs/composer-context-references.md): shown to the
  // owner, never model input, never shared. Set on the user row, its Bash row and any other row.
  privateShell: z.literal(true).optional(),
  createdAt: timestampSchema,
  // Recorded message instant; absent for legacy or estimated hydration clocks.
  recordedAt: timestampSchema.optional(),
  createdAtSeq: z.number(),
  // Absent means false; only send the key when true. canRewind is not handled here (rewind = the UI entry point for editUserQuery).
  actions: z
    .object({
      canFork: z.literal(true).optional(),
      canEdit: z.literal(true).optional(),
      canRetry: z.literal(true).optional(),
      canRewindFiles: z.literal(true).optional(),
      editDisposition: z.enum(["rewind", "fork"]).optional(),
    })
    .optional(),
} as const;

export const rowActionsSchema = rowBaseFields.actions;
export type RowActions = NonNullable<z.infer<typeof rowActionsSchema>>;

// workflow turn data is split into workflow-row-meta.ts (max-lines); the name appears here again.
export {
  backgroundResultOriginMetaSchema,
  workflowLaunchMetaSchema,
  workflowNotificationMetaSchema,
  workflowSettingsAmendMetaSchema,
  type BackgroundResultOriginMeta,
  type WorkflowLaunchMeta,
  type WorkflowNotificationMeta,
  type WorkflowSettingsAmendMeta,
} from "./workflow-row-meta.js";

export const turnWorkSegmentSchema = z.object({
  segmentId: z.string().min(1),
  triggerEntityId: z.string().min(1).optional(),
  startedAt: timestampSchema,
  endedAt: timestampSchema.optional(),
  activeMs: z.number().nonnegative().optional(),
});
export type TurnWorkSegment = z.infer<typeof turnWorkSegmentSchema>;

// Local model speed for one turn (specs/provider-neutral-models.md "Turn performance").
// Aggregated by the CLI projection from main-session model_complete events; display only.
// A missing field means the runtime did not measure it or the server did not report it.
export const turnPerformanceSchema = z.object({
  modelRequestCount: z.number().int().nonnegative(),
  timeToFirstTokenMs: z.number().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  promptTokens: z.number().int().nonnegative().optional(),
  cachedPromptTokens: z.number().int().nonnegative().optional(),
  // Output tokens after each request's first token, and the time they took to stream.
  decodeTokens: z.number().int().nonnegative().optional(),
  decodeMs: z.number().nonnegative().optional(),
  // Server-reported timings (llama.cpp `timings`): prompt tokens processed and their time, and output
  // tokens after the first with the time between the first and the last.
  serverPromptTokens: z.number().int().nonnegative().optional(),
  serverPromptMs: z.number().nonnegative().optional(),
  serverDecodeTokens: z.number().int().nonnegative().optional(),
  serverDecodeMs: z.number().nonnegative().optional(),
  // Context shift the server made (the Orvlet Engine, specs/orvlet-engine-context-shift.md).
  serverContextShifts: z.number().int().nonnegative().optional(),
  serverDiscardedTokens: z.number().int().nonnegative().optional(),
  serverTruncatedTokens: z.number().int().nonnegative().optional(),
});
export type TurnPerformance = z.infer<typeof turnPerformanceSchema>;

/** One bounded, numbers-only snapshot of a main model step's streamed token diagnostics. */
export const tokenMetricsSchema = z.object({
  tokens: z.number().int().positive(),
  confidence: z.number().finite().min(0).max(1),
  entropy: z.number().finite().min(0).max(1).optional(),
  perplexity: z.number().finite().min(1).optional(),
});
export type TokenMetrics = z.infer<typeof tokenMetricsSchema>;

// Priced cost of one turn's main-session requests (specs/model-cost-and-budgets.md). `costUsd` is
// absent when no request of the turn had a price; `unpricedTokens` counts tokens of the others.
export const turnCostSchema = z.object({
  costUsd: z.number().nonnegative().optional(),
  unpricedTokens: z.number().int().nonnegative(),
});
export type TurnCost = z.infer<typeof turnCostSchema>;

// Placeholders the privacy filter used in this turn's requests (specs/privacy-filter.md,
// "Reporting"): placeholders only, never values; at most 500. Display only.
export const turnPrivacySchema = z.object({
  placeholders: z.array(z.string().max(32)).max(500),
  /**
   * The optional neural lane (specs/privacy-filter.md, "Neural detection"): "unavailable" when the
   * local model could not run for at least one of the turn's requests, so only the deterministic
   * detectors masked it. Absent when the lane is off.
   */
  neural: z.object({ status: z.enum(["ran", "unavailable"]), reason: z.string().max(300).optional() }).optional(),
});
export type TurnPrivacy = z.infer<typeof turnPrivacySchema>;

// Why a failed turn failed (specs/failed-turn-notice.md). Persisted in the transcript, so the CLI writes
// only the error code and a redacted message cut to TURN_FAILURE_MESSAGE_MAX_CHARS; never the detail or
// the underlying error. `code` stays a free string so new codes never break an older client's parse.
export const TURN_FAILURE_MESSAGE_MAX_CHARS = 300;
export const turnFailureSchema = z.object({
  code: z.string().max(200),
  // The schema allows headroom over the writer's cap so a slightly longer record never drops the row.
  message: z.string().max(2000),
});
export type TurnFailure = z.infer<typeof turnFailureSchema>;

// turnHeader: product turn boundary + authority time + per-turn documents.
// guide internal boundaries are explained by workSegments; the association remains a CLI decision, and the client has zero attribution logic.
export const turnHeaderRowSchema = z.object({
  ...rowBaseFields,
  kind: z.literal("turnHeader"),
  brief: turnBriefSchema.optional(),
  // workflowLaunch: the center directly starts a controlOnly turn.
  // Recorded case: adding a value to a closed collection → old table + new CLI, the parse failure is lost (see below).
  // backgroundSource: "workflow" takes the same value; the CLI accepts it together with table group publishing.
  origin: z.enum([
    "userInput",
    "backgroundResult",
    "goalContinuation",
    "editRerun",
    "workflowLaunch",
  ]),
  // Execution is decided by the language CLI project; the UI must not be constrained by text or duration.
  // Optional; only for the old compatibility snapshot. The new turnHeader is always explicitly written.
  executionKind: z.enum(["agent", "controlOnly"]).optional(),
  // current query The number of orders and the number of historical rounds; optional Compatible with old transcript/snapshot.
  sourceCommandId: z.string().optional(),
  historyRoundCount: z.number().int().nonnegative().optional(),
  state: z.enum(["running", "completedSuccess", "completedInterrupted", "failed"]),
  startedAt: timestampSchema,
  endedAt: timestampSchema.optional(),
  recordedEndedAt: timestampSchema.optional(),
  // Authority time: Excluding authority waiting/User entries waiting/verifier Waiting to.
  activeMs: z.number().optional(),
  // guide Not counted product turn, But each accepted guide Opening of independent visual workspaces.
  // Normal turn Lack to keep old snapshot Compatibility; once it appears guide, CLI Responsible for the full first and subsequent project.
  workSegments: z.array(turnWorkSegmentSchema).optional(),
  originMeta: backgroundResultOriginMetaSchema.optional(),
  // origin === "workflowLaunch" The rounds are present (live projections source); and originMeta and not re-use its shape.
  workflowLaunch: workflowLaunchMetaSchema.optional(),
  fileChanges: z
    .object({
      additions: z.number(),
      deletions: z.number(),
      files: z.number(),
      state: z.enum(["active", "reverted"]).optional(),
      // Shell-inclusive receipts: "tracked" when the start and end worktree trees were compared,
      // "unavailable" when only file-tool edits are listed; shellFiles counts the shell-origin files.
      shell: z.enum(["tracked", "unavailable"]).optional(),
      shellFiles: z.number().int().nonnegative().optional(),
    })
    .optional(),
  performance: turnPerformanceSchema.optional(),
  cost: turnCostSchema.optional(),
  privacy: turnPrivacySchema.optional(),
  // Who carried out this turn (specs/multi-ai-chat.md); absent on turns from before attribution.
  ai: aiAttributionSchema.optional(),
  // Validated structured JSON output submitted via submit_output during this turn (specs/typed-turn-outputs.md).
  structuredOutput: z.unknown().optional(),
  // Present only on a turn that ended failed, written by a CLI that records the reason (specs/failed-turn-notice.md).
  failure: turnFailureSchema.optional(),
});
export type TurnHeaderRow = z.infer<typeof turnHeaderRowSchema>;

// userInput. originMeta Delete the text smell detector.
export const userInputRowSchema = z.object({
  ...rowBaseFields,
  kind: z.literal("userInput"),
  text: z.string(),
  // text This is the engine add-on ( dwf ask Following /
  // nudge), GUI put it into the default-collected disclosure; 0 = The whole is; the absence = No (Old translation, non-workflow sessions)
  epilogueStart: z.number().int().nonnegative().optional(),
  // workflowLaunch: The user to the center directly start the wheel is visible.
  // The text is still in text (The old client / TUI The low-level presentation is that standard phrase in English; the new client uses the bottom
  // workflowLaunch The data painting run Card rather than bubble. closed set of added value turnHeader.origin The Note.
  origin: z.enum([
    "realUser",
    "backgroundResult",
    "goalContinuation",
    "mailbox",
    "synthetic",
    "workflowLaunch",
  ]),
  originMeta: z
    .object({
      // and backgroundResultOriginMetaSchema The same amount of value (including workflow run of "workflow").
      backgroundSource: z.enum(["bash", "subagent", "workflow"]).optional(),
      workId: z.string().optional(),
      senderSessionId: z.string().optional(),
      senderLabel: z.string().optional(),
    })
    .optional(),
  // origin === "workflowLaunch" The present; and originMeta Together, with turnHeader on the same part.
  workflowLaunch: workflowLaunchMetaSchema.optional(),
  // by turn-steer Injection of ( guideModeTurnSteer).
  guided: z.literal(true).optional(),
  // realUser/guided It is necessary; system sources are lacking. overlay Take the point.
  sourceCommandId: z.string().optional(),
  // edit/retry They will create new sourceCommandId; The field is fixed canonical input The root,
  // Use of one-time restore budget lineage The old judgment transcript The province is missing.
  rootSourceCommandId: z.string().optional(),
  // Submitted identity by CLI admission It is written; old transcript The province is missing.
  clientId: z.string().optional(),
  attachments: z
    .array(
      z.object({
        ref: z.string(),
        fileName: z.string(),
        mime: z.string(),
        bytes: z.number(),
        previewRef: z.string().optional(),
      }),
    )
    .optional(),
});
export type UserInputRow = z.infer<typeof userInputRowSchema>;

// assistantText / reasoning.
// No variable: Added only can enter state="streaming" New; Normal New response Necessarily new rowId. The only exception is
// ProductProjection has been length/zero-tool Facts confirmed output-token Continue, It will be reopened turn
// The vision is nearby assistantText row; The client only observes the standards row.upserted + row.delta.
export const assistantTextRowSchema = z.object({
  ...rowBaseFields,
  kind: z.literal("assistantText"),
  // The same model response The original text and tools share this ID; optional Compatible with old snapshot.
  assistantResponseId: z.string().min(1).optional(),
  text: z.string(),
  state: z.enum(["streaming", "complete", "interrupted", "failed"]),
  model: z.string().optional(),
  tokenMetrics: tokenMetricsSchema.optional(),
  feedback: z.enum(["like", "dislike"]).optional(),
  tasteAttribution: tasteReplyAttributionSchema.optional(),
  /** An AssistantDisplay hook changed how this message is shown; the stored text is unchanged. */
  displayRewritten: z.boolean().optional(),
  /** An AssistantDisplay hook hid this message from the user. */
  hidden: z.boolean().optional(),
});
export type AssistantTextRow = z.infer<typeof assistantTextRowSchema>;

export const reasoningRowSchema = z.object({
  ...rowBaseFields,
  kind: z.literal("reasoning"),
  // The same model response Thinking, text and tools share this ID; optional Compatible with old snapshot.
  assistantResponseId: z.string().min(1).optional(),
  text: z.string(),
  state: z.enum(["streaming", "complete", "interrupted"]),
  durationMs: z.number().optional(),
  // Additive (specs/transcript-views.md, "Reasoning summaries"): the provider returned a summary of
  // the reasoning, not the reasoning itself.
  format: z.literal("summary").optional(),
});
export type ReasoningRow = z.infer<typeof reasoningRowSchema>;

// toolCall The display layer schema has been dissolved ./toolDisplay.ts (rows.ts to be max-lines The limitation).
import { mcpToolProgressSchema, toolCallDisplaySchema, toolOutputSchema, toolProgressSchema } from "./toolDisplay.js";

export const cuaAppIdentitySchema = z
  .object({
    pid: z.number().int().positive(),
    name: z.string().trim().min(1).max(256),
    bundleId: z.string().trim().min(1).max(512).optional(),
  })
  .strict();
export type CuaAppIdentity = z.infer<typeof cuaAppIdentitySchema>;

export const toolCallRowSchema = z.object({
  ...rowBaseFields,
  kind: z.literal("toolCall"),
  // The same model response The original text and tools share this ID; optional Compatible with old snapshot.
  assistantResponseId: z.string().min(1).optional(),
  toolCallId: z.string(),
  toolName: z.string(),
  status: z.enum(["inputStreaming", "pendingApproval", "running", "success", "error", "cancelled"]),
  inputText: z.string(),
  input: z.unknown().optional(),
  cuaApp: cuaAppIdentitySchema.optional(),
  output: toolOutputSchema.optional(),
  display: toolCallDisplaySchema.optional(),
  // status=error It must be brought.
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  // only replayable The archive appears in operation, the terminal cleansing.
  progress: toolProgressSchema.optional(),
  // continuous/replayable The common boundary Bash The content, the terminal or the background are deleted when transferred.
  outputPreview: executionOutputPreviewSchema.optional(),
  // Running MCP tool only; removed when the row settles (specs/mcp-tool-progress.md).
  mcpProgress: mcpToolProgressSchema.optional(),
  // status=pendingApproval Time to indicate pendingInteractions The item.
  approvalInteractionId: z.string().optional(),
  // Set when the approval reviewer approved this call (specs/approval-reviewer.md).
  reviewerApproval: approvalReviewerApprovalSchema
    .extend({ interactionId: z.string().min(1).optional() })
    .optional(),
  reviewerDenial: approvalReviewerDenialSchema
    .extend({ interactionId: z.string().min(1).optional() })
    .optional(),
  // The user denied this call's request in the current run (specs/denied-action-retry.md):
  // retryActionDigest while one fresh retry may be approved, retriedAs once it was.
  userDenied: z
    .object({
      retryActionDigest: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
      retriedAs: z.string().min(1).optional(),
    })
    .strict()
    .optional(),
  backgrounded: z.literal(true).optional(),
  workId: z.string().optional(),
  startedAt: timestampSchema.optional(),
  endedAt: timestampSchema.optional(),
});
export type ToolCallRow = z.infer<typeof toolCallRowSchema>;

// Sharing the result is part of the session’s official projection; ref In the local projection Host the authorized read reference,
// Public sharing projections must be replaced by orvlet-artifact://share/:id, It is forbidden to pass local routes.
export const conversationArtifactTypeSchema = z.enum([
  "pdf",
  "pptx",
  "docx",
  "xlsx",
  "image",
  "html",
  "md",
  "text",
]);
export type ConversationArtifactType = z.infer<typeof conversationArtifactTypeSchema>;

export const artifactRowSchema = z.object({
  ...rowBaseFields,
  kind: z.literal("artifact"),
  artifactVersionId: z.string().trim().min(1),
  logicalArtifactKey: z.string().trim().min(1),
  displayName: z.string().trim().min(1),
  artifactType: conversationArtifactTypeSchema,
  mimeType: z.string().trim().min(1),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  ref: z.string().trim().min(1),
  state: z.literal("current"),
});
export type ArtifactRow = z.infer<typeof artifactRowSchema>;

// subagent. The prerequisite: subagent Mirror events must be in the event log.
export const subagentRowSchema = z.object({
  ...rowBaseFields,
  kind: z.literal("subagent"),
  // Incentivating the intelligent body Agent/Task Tools of calling; joining spawn The order cannot be used as a linked basis.
  parentToolCallId: z.string().optional(),
  subagentType: z.string(),
  // The model the subagent runs on, from its spawn event (absent when the runtime did not name one).
  model: z.string().optional(),
  // The permission mode the child really runs in, never above its parent's (row 3230).
  permissionMode: z.string().optional(),
  status: z.enum(["running", "success", "failed", "cancelled"]),
  summaryText: z.string(),
  // existing → UI Can be submitted conversation/<childSessionId>(not embedded child rows).
  childSessionId: z.string().optional(),
  backgrounded: z.literal(true).optional(),
  workId: z.string().optional(),
  startedAt: timestampSchema.optional(),
  endedAt: timestampSchema.optional(),
  // Waiting for memory before a local model starts (specs/local-model-agent-aids.md).
  memoryWait: z.object({ startedAt: timestampSchema }).optional(),
  // Waiting for a free slot of the provider's Parallel requests limit (specs/local-model-agent-aids.md).
  slotWait: z.object({ startedAt: timestampSchema }).optional(),
});
export type SubagentRow = z.infer<typeof subagentRowSchema>;

// Hook runtime descriptor Only used CLI event/projection Compatibility with dialogue wire row Use below
// client-safe summary, Not carrying orders, absolute path, stdin/stdout/stderr/tool input or environmental variables.
export const hookExecutionDescriptorSchema = z
  .object({
    clientVisible: z.literal(true),
    sourceKind: z.enum(["user", "plugin", "project", "managed", "internal"]),
    sourcePath: z.string().optional(),
    pluginId: z.string().optional(),
    pluginName: z.string().optional(),
    statusMessage: z.string().optional(),
    executionType: z.enum(["process", "command"]),
    executionMode: z.enum(["foreground", "background"]),
    commandDisplay: z.string(),
    timeoutMs: z.number().int().positive(),
  })
  .strict();
export type HookExecutionDescriptor = z.infer<typeof hookExecutionDescriptorSchema>;

export const hookExecutionProjectionSchema = z
  .object({
    hookRunId: z.string().min(1),
    hookIndex: z.number().int().nonnegative(),
    // the same runId has been observed HookRunStarted Only for true; admission-only blocked for false.
    didExecute: z.boolean(),
    state: z.enum(["running", "completed", "failed"]),
    outcome: z.enum(["success", "blocked", "failed", "cancelled", "timed_out"]).optional(),
    blockReason: z.string().trim().min(1).optional(),
    startedAt: timestampSchema,
    endedAt: timestampSchema.optional(),
    durationMs: z.number().nonnegative().optional(),
    displayName: z.string().trim().min(1),
    // `managed`: the administrator's managed-requirements.json (specs/managed-policy.md, "Managed hooks").
    sourceKind: z.enum(["user", "plugin", "project", "managed"]),
    pluginName: z.string().optional(),
    toolName: z.string().optional(),
  })
  .strict();
export type HookExecutionProjection = z.infer<typeof hookExecutionProjectionSchema>;

export const hookInvocationRowSchema = z.object({
  ...rowBaseFields,
  kind: z.literal("hookInvocation"),
  hookInvocationId: z.string().min(1),
  hookEventName: z.enum([
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PermissionRequest",
    "PostToolUse",
    "PostToolUseFailure",
    "Stop",
    "SubagentStop",
    "PreCompact",
    "SessionEnd",
    "Notification",
    "PreModelSwitch",
    "PostModelSwitch",
    "Interrupt",
    "PostCompact",
    "CwdChanged",
    "FileChanged",
    "InstructionsLoaded",
    "ConfigChange",
    "WorkspaceFolderAdded",
    "StopFailure",
    "TaskCreated",
    "ElicitationResult",
    "PermissionDenied",
    "AssistantDisplay",
  ]),
  hookCount: z.number().int().positive(),
  state: z.enum(["running", "completed", "failed"]),
  startedAt: timestampSchema,
  endedAt: timestampSchema.optional(),
  durationMs: z.number().nonnegative().optional(),
  lane: z.enum(["assistantWork", "toolBefore", "toolAfter"]),
  anchorToolCallId: z.string().optional(),
  executions: z.array(hookExecutionProjectionSchema),
});
export type HookInvocationRow = z.infer<typeof hookInvocationRowSchema>;

// timelineMarker.
// compact.status=cancelled stated auto compact being stop; The end of failure failed.
export const timelineMarkerPayloadSchema = z.union([
  z.object({
    type: z.literal("compact"),
    origin: z.enum(["manual", "auto"]),
    status: z.enum(["running", "success", "failed", "noop", "cancelled"]),
    tokensBefore: z.number().optional(),
    tokensAfter: z.number().optional(),
    summaryRef: z.string().optional(),
    // The summary that replaced the older messages, shown when the marker is opened (specs/model-context-compaction.md, row 2422).
    summaryText: z.string().max(20_000).optional(),
    // Compaction strategy that produced this marker (specs/model-context-compaction.md); absent = summarize.
    strategy: z.enum(["summarize", "clear-tool-results", "truncate", "clear", "ask"]).optional(),
    // Present while an automatic attempt failed and the next one is waiting (specs/compaction-retry-indicator.md).
    retry: z
      .object({ attempt: z.number().int().positive(), maxAttempts: z.number().int().positive(), retryAt: z.number().nonnegative().optional() })
      .optional(),
  }),
  // appeared now child Session First forkTimelineIsBoundary).
  z.object({
    type: z.literal("forkNotice"),
    parentSessionId: z.string(),
    parentRowId: z.number(),
  }),
  // appeared now parent (The option is displayed).
  z.object({
    type: z.literal("forkCreated"),
    childSessionId: z.string(),
    atRowId: z.number(),
  }),
  z.object({
    type: z.literal("modelChange"),
    fromProvider: z.string(),
    fromModel: z.string(),
    toProvider: z.string(),
    toModel: z.string(),
    toThought: z.string(),
    // Optional config-change notice fields (specs/conversation-actions.md): the previous reasoning
    // level when it changed, and the collaboration mode before/after when it changed.
    fromThought: z.string().optional(),
    fromMode: z.string().optional(),
    toMode: z.string().optional(),
  }),
  z.object({
    type: z.literal("modelChange"),
    // explicit ∅→X The model boundaries have no source; never To ensure that two source fields cannot only appear one,
    // avoid renderer received half provider/model The group.
    fromProvider: z.never().optional(),
    fromModel: z.never().optional(),
    toProvider: z.string(),
    toModel: z.string(),
    toThought: z.string(),
  }),
  // A turn switched to a fallback model (specs/provider-neutral-models.md "Model fallback"):
  // "Switched to B after A returned 429". `cause` is the HTTP status or a short phrase.
  z.object({
    type: z.literal("modelFallback"),
    fromProvider: z.string(),
    fromModel: z.string(),
    toProvider: z.string(),
    toModel: z.string(),
    cause: z.string(),
  }),
  // The task's budget across every AI and child stopped new work (specs/multi-ai-chat.md, row 3231):
  // "Stopped: token budget reached (15 of 1 tokens)" with an action that opens the budget. `used` and `limit` are in the unit of `kind`.
  z.object({
    type: z.literal("taskBudgetStopped"),
    kind: z.enum(["tokens", "cost", "time"]),
    used: z.number(),
    limit: z.number(),
    blocked: z.enum(["turn", "external-turn", "subagent"]),
  }),
  // Model routing and review loops (specs/model-routing-and-review-loops.md): a step routed to
  // another model, a model's refusal (with Retry with another model), and a review's outcome.
  z.object({
    type: z.literal("modelRouted"),
    fromProvider: z.string(),
    fromModel: z.string(),
    toProvider: z.string(),
    toModel: z.string(),
    rule: z.enum(["lead", "planner", "editor", "refusal", "confidence", "adaptive", "predictive", "difficulty", "finished_work"]),
    /** Predictive routes (row 1595): display lines copied from the stored decision receipt. */
    explanation: z.array(z.string().max(300)).max(9).optional(),
  }),
  z.object({
    type: z.literal("modelRefused"),
    provider: z.string(),
    model: z.string(),
  }),
  // The reply stopped at the model's maximum output tokens (specs/output-limit-continue.md).
  z.object({
    type: z.literal("outputLimit"),
    outputTokens: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("reviewLoop"),
    kind: z.enum(["advisor", "self_critique", "tool_call", "routing", "confidence", "loop", "design"]),
    outcome: z.enum(["ok", "concern", "blocked", "failed", "skipped"]),
    summary: z.string(),
    provider: z.string().optional(),
    model: z.string().optional(),
    round: z.number().optional(),
    toolName: z.string().optional(),
    costUsd: z.number().optional(),
  }),
  // A model rejected a request's images and the step ran again without them
  // (specs/provider-neutral-models.md "Images a model rejects").
  z.object({
    type: z.literal("videoAnalysis"),
    analysisId: z.string(), filename: z.string(), processedSeconds: z.number().nonnegative(),
    totalSeconds: z.number().nonnegative(), status: z.enum(["running", "complete", "partial", "error"]),
    detail: z.string(), reportUri: z.string().optional(),
  }),
  // An external agent could not resume its stored session and started a new one with a bounded selection (row 3227).
  z.object({
    type: z.literal("resumeFallback"),
    agentTitle: z.string().max(80),
  }),
  // An external agent's own project files are not (or are) trusted for the task's folder (row 3115).
  z.object({
    type: z.literal("folderTrust"),
    agentTitle: z.string().max(80),
    trusted: z.boolean(),
  }),
  z.object({
    type: z.literal("imagesOffloaded"),
    provider: z.string(),
    model: z.string(),
    count: z.number(),
    describedCount: z.number().int().nonnegative().optional(),
    visionProvider: z.string().optional(),
    visionModel: z.string().optional(),
  }),
  // An unattended turn in Full access ran in Ask before changes; the saved mode is unchanged
  // (specs/dec-2026-audit-council-upgrades.md, "No Full access in an unattended turn").
  z.object({
    type: z.literal("unattendedFullAccess"),
    origin: z.enum(["routine-cron", "remote-bridge", "subagent", "automatic"]),
    storedMode: z.enum(["yolo", "turbo"]),
    summary: z.string().max(400),
  }),
  // `/reload` read the task's instructions, skills and memory index again
  // (specs/reload-command.md); `summary` is the command's local reply.
  z.object({
    type: z.literal("contextReloaded"),
    summary: z.string(),
  }),
  // `/cd` or `/pwd` replied (specs/core-slash-commands.md, "Working folder"); `summary` is the reply.
  z.object({
    type: z.literal("workingFolder"),
    summary: z.string(),
  }),
  // `/decide` answered (specs/typed-decisions.md); `summary` is the reply.
  z.object({
    type: z.literal("decision"),
    summary: z.string(),
    failed: z.boolean(),
  }),
  // A stream rule matched and the step was retried (specs/stream-rules.md):
  // "Stream rule “No TODOs” matched; retrying (1 of 2)".
  z.object({
    type: z.literal("streamRuleFired"),
    ruleName: z.string(),
    source: z.enum(["user", "project"]),
    attempt: z.number(),
    maxRetries: z.number(),
  }),
  // A memory tool changed the project memory (specs/agent-memory.md): "Memory saved: deploy-order",
  // with Undo until `undone`.
  z.object({
    type: z.literal("memoryChanged"),
    changeId: z.string(),
    summary: z.string(),
    undone: z.boolean(),
  }),
  // Memories recalled into the user turn automatically (specs/memory-auto-recall.md):
  // "Recalled from memory: deploy-order"; `matchedBy[i]` is why `names[i]` was chosen (shared
  // words, similarity or both), not the ranking mode (specs/memory-auto-recall.md).
  z.object({
    type: z.literal("memoryRecalled"),
    names: z.array(z.string()).max(20),
    matchedBy: z.array(z.enum(["keywords", "meaning", "keywordsAndMeaning"])).max(20),
    summary: z.string(),
    // The task that wrote each memory (row 1873); null for a memory the user wrote.
    sourceTasks: z.array(z.string().nullable()).max(20).optional(),
  }),
  z.object({
    type: z.literal("goalSet"),
    objective: z.string(),
    previousObjective: z.string().optional(),
  }),
  z.object({
    type: z.literal("goalVerify"),
    iteration: z.number(),
    outcome: z.enum(["running", "pass", "notSatisfied", "failed"]),
    detail: z.string().optional(),
  }),
  z.object({
    type: z.literal("retryNotice"),
    attempt: z.number(),
    reasonCode: z.string(),
  }),
  // workspace Area movements are reversed on the time line.
  z.object({
    type: z.literal("checkpointRestored"),
    checkpointId: z.string(),
  }),
]);
export type TimelineMarkerPayload = z.infer<typeof timelineMarkerPayloadSchema>;

/**
 * Marker swimlanes:
 * Assigned by CLI projection; UI renders according to lane without inferring from marker type.
 * - assistantWork: assistant work activity markers (compact), grouped in "worked" cluster;
 * - turnTailBoundary: boundary markers at the end of a turn (e.g. goalVerify, forkNotice);
 * - lightBoundary: boundary markers before user turns (e.g. modelChange).
 * optional = backwards compatibility with old snapshots.
 */
export const timelineMarkerLaneSchema = z.enum([
  "assistantWork",
  "turnTailBoundary",
  "lightBoundary",
]);
export type TimelineMarkerLane = z.infer<typeof timelineMarkerLaneSchema>;

export const timelineMarkerRowSchema = z.object({
  ...rowBaseFields,
  kind: z.literal("timelineMarker"),
  // The user is triggered marker must be brought.
  sourceCommandId: z.string().optional(),
  lane: timelineMarkerLaneSchema.optional(),
  marker: timelineMarkerPayloadSchema,
});
export type TimelineMarkerRow = z.infer<typeof timelineMarkerRowSchema>;

export const conversationRowSchema = z.discriminatedUnion("kind", [
  turnHeaderRowSchema,
  userInputRowSchema,
  assistantTextRowSchema,
  reasoningRowSchema,
  toolCallRowSchema,
  artifactRowSchema,
  subagentRowSchema,
  hookInvocationRowSchema,
  timelineMarkerRowSchema,
]);
export type ConversationRow = z.infer<typeof conversationRowSchema>;
export type ConversationRowKind = ConversationRow["kind"];
