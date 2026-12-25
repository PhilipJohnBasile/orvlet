/* oxlint-disable eslint(max-lines) -- Re-home Product: legacy protocol type/message concentrated migration, keeping the single-document contractual side. */
// Re-home product migration (to remove the old protocol trees).
// This file contains the legacy Orvlet Protocol. It still resides in (validation/background-task-notifications/
// v4 consumption types and schema: OrvletSessionInfo / OrvletMessageWithParts /
// OrvletPermissionResponse / OrvletInteractionRequestOrigin. They depend on package closures.
// The legacy convention (after removal from orvlet-protocol/index.ts) is the only survivor of the protocol surface.

import { z } from "zod";
import { modelSelectionSchema } from "./model-selection.js";

const nonEmptyString = z.string().trim().min(1);
const jsonObjectSchema = z.record(z.string(), z.unknown());
const timestampMsSchema = z.number().int().nonnegative();
export const orvletDeliveryKindSchema = z.enum(["desktop-continuous", "web-remote-replayable"]);
export const orvletMessageVisibilitySchema = z.enum(["user-visible", "model-only"]);
export const orvletSyntheticUserMessageSourceSchema = z.enum([
  "background_task",
  "fork",
  "goal_state_change",
  "goal-continuation",
  // Resume after an interrupted turn (specs/interrupted-turns.md).
  "interruption_resume",
  "plugin_reference",
  "composer_context",
  "rewind",
  "selection_side_chat",
  "subagent",
  // Child responses will be model-only synthetic user messages for persistence;
  // The app/agent common weighted message schema must use the same source dictionary as the CLI contracts.
  "subagent_message",
  "todo_reminder",
  // Central source of direct-start workflow start rounds; and contracts.
  // SYNTHETIC_USER_MESSAGE_SOURCES must keep the same wording; otherwise the v3 mapper will truncate the source and tsc will fail.
  "workflow_launch",
  "shared_context",
]);
export const orvletWorkspaceRefSchema = z
  .object({
    workspacePath: z.string().min(1),
    workspaceIdentity: nonEmptyString.optional(),
    remoteSessionId: nonEmptyString.optional(),
    workspaceKey: z.string().min(1),
  })
  .strict();
export const orvletPermissionDecisionSchema = z.enum(["allow", "deny", "escalate", "modify"]);
export const orvletPermissionRuleBehaviorSchema = z.enum(["allow", "deny", "ask"]);
/** Backward-compatible wire/storage key interpreted only for trusted official CUA tools. */
export const OFFICIAL_CUA_PERMISSION_RULE_TOOL_NAME = "orvlet:permission-capability:official_cua";
/**
 * The workflow run's third option in the confirmation window, the "Refine" (rejection and amendment stability) optionId.
 * The CLI-side v4 option synthesis, broker reply, and GUI use the same consistent amount;
 * This option is only placed on the v4 link.
 */
export const WORKFLOW_REFINE_PERMISSION_OPTION_ID = "workflowRefine";
/**
 * "Run" with Full access for this run's workflow actors (specs/dynamic-workflows.md, "Permission
 * mode"). Offered only on the v4 link for a CreateWorkflow/AmendWorkflow confirmation asked in Full
 * access; the desktop shows it as a checkbox that is off by default.
 */
export const WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID = "workflowActorsFullAccess";
export const orvletPermissionRuleValueSchema = z
  .object({
    toolName: nonEmptyString,
    ruleContent: z.string().optional(),
    /** Why the user made the rule (specs/tool-approvals.md, "Rule reasons"). */
    reason: z.string().max(300).optional(),
    /** The MCP tool definition an allow rule was made for (specs/tool-approvals.md). */
    toolDefinition: z
      .object({
        hash: z.string().regex(/^[0-9a-f]{64}$/u),
        description: z.string().max(2000).optional(),
        inputSchema: z.string().max(8000).optional(),
        serverHash: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const orvletPermissionUpdateSchema = z
  .object({
    type: z.literal("addRules"),
    behavior: orvletPermissionRuleBehaviorSchema,
    rules: z.array(orvletPermissionRuleValueSchema).min(1),
  })
  .strict();
export const orvletPermissionResponseSchema = z
  .object({
    decision: orvletPermissionDecisionSchema,
    reason: z.string().optional(),
    modifiedInput: z.unknown().optional(),
    permissionUpdates: z.array(orvletPermissionUpdateSchema).optional(),
  })
  .strict();
export type OrvletPermissionResponse = z.infer<typeof orvletPermissionResponseSchema>;
export const orvletSessionModeSchema = z.enum(["plan", "build", "edit", "yolo", "turbo", "auto"]);
export const orvletSessionStatusSchema = z.enum([
  "idle",
  "running",
  "waiting",
  "paused",
  "completed",
  "error",
]);
export const orvletSessionKindSchema = z.enum([
  "interactive",
  "fork",
  "selection_side_chat",
  "workflow_parent",
  "workflow_child",
  "subagent_child",
  "nested_workflow_child",
]);
export const orvletSessionGoalSchema = z
  .object({
    sessionId: nonEmptyString,
    targetId: nonEmptyString,
    objective: nonEmptyString,
    // The legacy permanent session target does not include summaryTitle.
    // When reading history snapshots, the contract repeatedly returns null to avoid legacy session recovery failures.
    summaryTitle: z.string().min(1).nullable().default(null),
    status: z.enum(["active", "paused", "budget_limited", "complete"]),
    tokenBudget: z.number().int().positive().nullable(),
    tokensUsed: z.number().int().nonnegative(),
    timeUsedSeconds: z.number().int().nonnegative(),
    activeInputId: nonEmptyString.nullable().optional(),
    activeRunStartedAtMs: timestampMsSchema.nullable().optional(),
    activeRunLastSeenAtMs: timestampMsSchema.nullable().optional(),
    createdAt: timestampMsSchema,
    updatedAt: timestampMsSchema,
  })
  .strict();
export const orvletSessionGoalVerificationSchema = z
  .object({
    nextAction: z.string().nullable().optional(),
    passed: z.boolean(),
    reason: z.string(),
  })
  .strict();
export const orvletSessionGoalVerificationTimelineSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("synthetic"),
    type: z.literal("goal_verification"),
    display: z.literal("separator"),
    targetId: nonEmptyString,
    verificationId: nonEmptyString,
    status: z.enum(["started", "completed", "failed_closed", "cancelled"]),
    verification: orvletSessionGoalVerificationSchema.optional(),
    goalIteration: z.number().int().positive().optional(),
    anchorAssistantMessageId: nonEmptyString.optional(),
    anchorTurnId: nonEmptyString.optional(),
    startedAt: timestampMsSchema.optional(),
    updatedAt: timestampMsSchema,
  })
  .strict();
export const orvletSessionInfoSchema = z
  .object({
    sessionId: nonEmptyString,
    workspace: orvletWorkspaceRefSchema,
    parentSessionId: nonEmptyString.optional(),
    traceId: nonEmptyString.optional(),
    sessionKind: orvletSessionKindSchema,
    /** How the session was started (specs/composer-resume-session.md); absent on older agents means app. */
    origin: z.enum(["app", "cli"]).optional(),
    title: z.string(),
    titleSource: z.enum(["default", "first_input", "generated", "custom"]).optional(),
    mode: orvletSessionModeSchema,
    status: orvletSessionStatusSchema,
    model: modelSelectionSchema.optional(),
    target: orvletSessionGoalSchema.nullable().optional(),
    createdAt: timestampMsSchema,
    updatedAt: timestampMsSchema,
    archivedAt: timestampMsSchema.optional(),
  })
  .strict();
export type OrvletSessionInfo = z.infer<typeof orvletSessionInfoSchema>;
export const orvletInteractionRequestOriginSchema = z
  .object({
    kind: z.literal("subagent"),
    agentId: nonEmptyString,
    agentType: nonEmptyString,
    childSessionId: nonEmptyString,
    childTurnId: nonEmptyString.optional(),
    description: z.string().optional(),
    parentSessionId: nonEmptyString,
    parentToolCallId: nonEmptyString.optional(),
    parentTurnId: nonEmptyString.optional(),
  })
  .strict();
export type OrvletInteractionRequestOrigin = z.infer<typeof orvletInteractionRequestOriginSchema>;
const messageTimeSchema = z
  .object({
    created: timestampMsSchema,
    completed: timestampMsSchema.optional(),
  })
  .strict();
export const orvletTokenUsageSchema = z
  .object({
    total: z.number().int().nonnegative().optional(),
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
    reasoning: z.number().int().nonnegative(),
    cache: z
      .object({
        read: z.number().int().nonnegative(),
        write: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export const orvletMessageSemanticsSchema = z
  .object({
    origin: z.enum(["real_user", "agent_runtime", "system", "migration", "import"]),
    kind: z.enum([
      "user_prompt",
      "slash_command",
      "system_reminder",
      "background_notification",
      "subagent_notification",
      "todo_reminder",
      "rewind_notice",
      "fork_notice",
      "timeline_event",
      "compact_summary",
      "shared_context",
      "assistant_response",
    ]),
    source: z.string().optional(),
    commandName: z.string().optional(),
    uiVisibility: z.enum(["visible", "hidden", "debug"]),
    providerVisibility: z.enum(["visible", "hidden"]),
    transcriptVisibility: z.enum(["visible", "hidden"]),
  })
  .strict();
export const orvletUserMessageInfoSchema = z
  .object({
    messageId: nonEmptyString,
    sessionId: nonEmptyString,
    role: z.literal("user"),
    time: messageTimeSchema,
    agent: nonEmptyString,
    // An old message or a synthesized message from a non-linked session may not be a request source; it is not added to the default model.
    model: modelSelectionSchema.optional(),
    system: z.string().optional(),
    tools: z.record(z.string(), z.boolean()).optional(),
    synthetic: z.boolean().optional(),
    source: orvletSyntheticUserMessageSourceSchema.optional(),
    visibility: orvletMessageVisibilitySchema.optional(),
    semantics: orvletMessageSemanticsSchema.optional(),
    metadata: jsonObjectSchema.optional(),
  })
  .strict();
export const orvletAssistantMessageInfoSchema = z
  .object({
    messageId: nonEmptyString,
    sessionId: nonEmptyString,
    role: z.literal("assistant"),
    time: messageTimeSchema,
    parentMessageId: nonEmptyString,
    agent: nonEmptyString,
    model: modelSelectionSchema.optional(),
    path: z
      .object({
        cwd: nonEmptyString,
        root: nonEmptyString,
      })
      .strict(),
    cost: z.number().nonnegative(),
    tokens: orvletTokenUsageSchema,
    finish: z.string().optional(),
    error: jsonObjectSchema.optional(),
    semantics: orvletMessageSemanticsSchema.optional(),
    structured: z.unknown().optional(),
  })
  .strict();
export const orvletMessageInfoSchema = z.discriminatedUnion("role", [
  orvletUserMessageInfoSchema,
  orvletAssistantMessageInfoSchema,
]);
export type OrvletMessageInfo = z.infer<typeof orvletMessageInfoSchema>;
const partBaseSchema = z.object({
  partId: nonEmptyString,
  sessionId: nonEmptyString,
  messageId: nonEmptyString,
});
export const orvletToolStateSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("pending"),
      input: jsonObjectSchema,
      raw: z.string(),
    })
    .strict(),
  z
    .object({
      status: z.literal("running"),
      input: jsonObjectSchema,
      title: z.string().optional(),
      metadata: jsonObjectSchema.optional(),
      startedAt: timestampMsSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal("completed"),
      input: jsonObjectSchema,
      output: z.string(),
      title: z.string(),
      metadata: jsonObjectSchema,
      startedAt: timestampMsSchema,
      completedAt: timestampMsSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal("error"),
      input: jsonObjectSchema,
      error: z.string(),
      metadata: jsonObjectSchema.optional(),
      startedAt: timestampMsSchema,
      completedAt: timestampMsSchema,
    })
    .strict(),
]);
const orvletTimelineModelSelectionSchema = modelSelectionSchema.extend({
  label: z.string().optional(),
});
const orvletTimelinePartTimeSchema = z
  .object({
    start: timestampMsSchema.optional(),
    end: timestampMsSchema.optional(),
  })
  .strict();
export const orvletTimelinePartSchema = partBaseSchema
  .extend({
    type: z.literal("timeline"),
    timelineType: z.enum([
      "context_compaction",
      "goal_verification",
      "session_fork",
      "model_change",
    ]),
    display: z.enum(["separator", "worklog"]),
    status: z.string().optional(),
    anchorMessageId: nonEmptyString.optional(),
    anchorTurnId: nonEmptyString.optional(),
    time: orvletTimelinePartTimeSchema.optional(),
    operationId: z.string().optional(),
    trigger: z.enum(["manual", "auto", "partial", "reactive", "session_memory"]).optional(),
    phase: z.enum(["standalone_turn", "pre_request", "mid_turn", "reactive"]).optional(),
    compactReason: z.string().optional(),
    boundaryId: z.string().optional(),
    summaryMessageId: nonEmptyString.optional(),
    preCompactTokenCount: z.number().int().nonnegative().optional(),
    postCompactTokenCount: z.number().int().nonnegative().optional(),
    truePostCompactTokenCount: z.number().int().nonnegative().optional(),
    attempt: z.number().int().nonnegative().optional(),
    maxAttempts: z.number().int().nonnegative().optional(),
    reason: z.string().optional(),
    targetId: z.string().optional(),
    verificationId: z.string().optional(),
    goalIteration: z.number().int().nonnegative().optional(),
    verification: z
      .object({
        passed: z.boolean(),
        reason: z.string(),
        nextAction: z.string().nullable().optional(),
      })
      .strict()
      .optional(),
    parentSessionId: nonEmptyString.optional(),
    targetMessageId: nonEmptyString.optional(),
    targetCheckpointId: z.string().optional(),
    restoredFileCount: z.number().int().nonnegative().optional(),
    fromModel: orvletTimelineModelSelectionSchema.optional(),
    toModel: orvletTimelineModelSelectionSchema
      .extend({
        label: nonEmptyString,
      })
      .optional(),
  })
  .strict();
export const orvletMessagePartSchema = z.discriminatedUnion("type", [
  partBaseSchema
    .extend({
      type: z.literal("text"),
      text: z.string(),
      synthetic: z.boolean().optional(),
      ignored: z.boolean().optional(),
      metadata: jsonObjectSchema.optional(),
    })
    .strict(),
  partBaseSchema
    .extend({
      type: z.literal("reasoning"),
      text: z.string(),
      metadata: jsonObjectSchema.optional(),
    })
    .strict(),
  partBaseSchema
    .extend({
      type: z.literal("file"),
      mime: nonEmptyString,
      filename: z.string().optional(),
      url: nonEmptyString,
      metadata: jsonObjectSchema.optional(),
    })
    .strict(),
  partBaseSchema
    .extend({
      type: z.literal("tool"),
      callId: nonEmptyString,
      tool: nonEmptyString,
      state: orvletToolStateSchema,
      metadata: jsonObjectSchema.optional(),
    })
    .strict(),
  partBaseSchema
    .extend({ type: z.literal("step-start"), snapshot: z.string().optional() })
    .strict(),
  partBaseSchema
    .extend({
      type: z.literal("step-finish"),
      reason: z.string(),
      snapshot: z.string().optional(),
      cost: z.number().nonnegative(),
      tokens: orvletTokenUsageSchema,
    })
    .strict(),
  partBaseSchema.extend({ type: z.literal("snapshot"), snapshot: z.string() }).strict(),
  partBaseSchema
    .extend({
      type: z.literal("patch"),
      hash: nonEmptyString,
      files: z.array(z.string()),
    })
    .strict(),
  partBaseSchema
    .extend({
      type: z.literal("compaction"),
      auto: z.boolean(),
      reason: z.string().optional(),
      summaryMessageId: nonEmptyString.optional(),
      metadata: jsonObjectSchema.optional(),
    })
    .strict(),
  orvletTimelinePartSchema,
  partBaseSchema
    .extend({
      type: z.literal("subagent"),
      prompt: z.string(),
      description: z.string(),
      agent: nonEmptyString,
      model: modelSelectionSchema.optional(),
      command: z.string().optional(),
    })
    .strict(),
  partBaseSchema.extend({ type: z.literal("agent"), name: nonEmptyString }).strict(),
  partBaseSchema
    .extend({
      type: z.literal("retry"),
      attempt: z.number().int().nonnegative(),
      error: jsonObjectSchema,
    })
    .strict(),
]);
export type OrvletMessagePart = z.infer<typeof orvletMessagePartSchema>;
export const orvletMessageWithPartsSchema = z
  .object({
    info: orvletMessageInfoSchema,
    parts: z.array(orvletMessagePartSchema),
  })
  .strict();
export type OrvletMessageWithParts = z.infer<typeof orvletMessageWithPartsSchema>;
export const orvletSessionApiRetryStatusSchema = z
  .object({
    kind: z.literal("api_retry"),
    attempt: z.number().int().positive(),
    maxRetries: z.number().int().nonnegative(),
    retryDelayMs: z.number().int().nonnegative(),
    errorStatus: z.number().int().nonnegative().nullable(),
    error: z.string(),
  })
  .strict();
export const orvletSessionContextCacheUsageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative(),
    cacheReadTokens: z.number().int().nonnegative(),
    cacheWriteTokens: z.number().int().nonnegative(),
    latestHitRate: z.number().nonnegative().nullable().optional(),
    hitRateRequestCount: z.number().int().nonnegative().optional(),
    totalInputTokens: z.number().int().nonnegative().optional(),
    totalCacheReadTokens: z.number().int().nonnegative().optional(),
    totalCacheWriteTokens: z.number().int().nonnegative().optional(),
    hitRate: z.number().nonnegative().nullable(),
  })
  .strict();
export const orvletContextUsageBreakdownSourceSchema = z.enum([
  "system_prompt",
  "meta_user_context",
  "skills",
  "tool_prompt",
  "system_tool_schemas",
  "mcp_tool_schemas",
  "messages",
  "instructions",
  "memory",
]);
export const orvletContextUsageBreakdownItemSchema = z
  .object({
    source: orvletContextUsageBreakdownSourceSchema,
    chars: z.number().int().nonnegative(),
  })
  .strict();
export type OrvletContextUsageBreakdownItem = z.infer<typeof orvletContextUsageBreakdownItemSchema>;
export const orvletContextUsageBreakdownSchema = z.array(orvletContextUsageBreakdownItemSchema);
/** One named context contributor with the runtime's estimated tokens (specs/session-info-panel.md). */
export const orvletContextUsageDetailItemSchema = z
  .object({
    name: z.string(),
    tokens: z.number().nonnegative(),
    serverName: z.string().optional(),
    path: z.string().optional(),
  })
  .strict();
export type OrvletContextUsageDetailItem = z.infer<typeof orvletContextUsageDetailItemSchema>;
export const orvletContextUsageDetailSchema = z
  .object({
    autoCompactThresholdTokens: z.number().nonnegative().nullable(),
    mcpTools: z.array(orvletContextUsageDetailItemSchema),
    deferredTools: z.array(orvletContextUsageDetailItemSchema),
    memoryFiles: z.array(orvletContextUsageDetailItemSchema),
    /** Skills selected for on-demand loading; their instructions are not in the request (specs/skill-on-demand-loading.md). */
    onDemandSkills: z.array(orvletContextUsageDetailItemSchema).optional(),
  })
  .strict();
export type OrvletContextUsageDetail = z.infer<typeof orvletContextUsageDetailSchema>;
export const orvletSessionContextUsageSchema = z
  .object({
    used: z.number().int().nonnegative(),
    size: z.number().int().positive(),
    cost: z
      .object({
        amount: z.number().nonnegative(),
        currency: nonEmptyString,
      })
      .strict()
      .nullable()
      .optional(),
    cache: orvletSessionContextCacheUsageSchema.optional(),
    breakdown: orvletContextUsageBreakdownSchema.optional(),
  })
  .strict();
export const orvletSessionRuntimeStateSchema = z
  .object({
    eventSeq: z.number().int().nonnegative(),
    stateRevision: z.number().int().nonnegative(),
    deliveryKind: orvletDeliveryKindSchema.optional(),
    activeTurnId: nonEmptyString.optional(),
    activeTurnKind: z.enum(["regular", "compact", "rewind"]).optional(),
    pendingRequestIds: z.array(nonEmptyString),
    apiRetry: orvletSessionApiRetryStatusSchema.nullable().optional(),
    contextUsage: orvletSessionContextUsageSchema.optional(),
    goalVerifications: z.array(orvletSessionGoalVerificationSchema).optional(),
    goalVerificationTimeline: z.array(orvletSessionGoalVerificationTimelineSchema).optional(),
  })
  .strict();
export type OrvletSessionRuntimeState = z.infer<typeof orvletSessionRuntimeStateSchema>;
export type OrvletSessionActiveTurnKind = NonNullable<OrvletSessionRuntimeState["activeTurnKind"]>;
export function textFromOrvletMessageParts(parts: readonly OrvletMessagePart[]): string {
  return parts
    .filter((part): part is Extract<OrvletMessagePart, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("");
}
