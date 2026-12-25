/* oxlint-disable eslint(max-lines) -- Complete wire-event validation stays alongside its shared union. */
/** Runtime validation for the complete task-stream event contract.
 * Keep every event field validated before forwarding across Host/window boundaries.
 * The compile-time assignment below rejects drift from the shared event types.
 */
import { z } from "zod";
import type { TaskStreamMirrorableEvent } from "./orvlet-task-types-core.js";
import { orvletPermissionResponseSchema } from "./orvlet-protocol-legacy-types.js";
import { orvletInteractionRequestOriginSchema } from "./orvlet-protocol-legacy-types.js";
import { toolCallDisplaySchema } from "./orvlet-protocol-v4/toolDisplay.js";
import { errorAttributionSchema } from "./orvlet-protocol-v4/snapshot.js";
import { orvletContextUsageBreakdownItemSchema } from "./orvlet-protocol-legacy-types.js";

const traceIdSchema = z.string().trim().min(1);

const inputIdSchema = z.string();

const orvletTimelineStatusSchema = z.union([
  z.literal("started"),
  z.literal("retrying"),
  z.literal("skipped"),
  z.literal("completed"),
  z.literal("failed"),
  z.literal("interrupted"),
]);

const orvletTimelineTriggerSchema = z.union([
  z.literal("manual"),
  z.literal("auto"),
  z.literal("reactive"),
  z.literal("partial"),
  z.literal("session_memory"),
]);

const orvletContextCompactionTimelinePhaseSchema = z.union([
  z.literal("standalone_turn"),
  z.literal("pre_request"),
  z.literal("mid_turn"),
  z.literal("reactive"),
]);

const orvletContextCompactionTimelineMetaSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("synthetic"),
    type: z.literal("context_compaction"),
    operationId: z.string(),
    status: orvletTimelineStatusSchema,
    trigger: orvletTimelineTriggerSchema,
    display: z.literal("separator"),
    inputId: inputIdSchema.optional(),
    command: z.string().optional(),
    replace: z.boolean().optional(),
    reason: z.string().optional(),
    boundaryId: z.string().optional(),
    summaryMessageId: z.string().optional(),
    preCompactTokenCount: z.number().finite().optional(),
    postCompactTokenCount: z.number().finite().optional(),
    truePostCompactTokenCount: z.number().finite().optional(),
    attempt: z.number().finite().optional(),
    maxAttempts: z.number().finite().optional(),
    phase: orvletContextCompactionTimelinePhaseSchema.optional(),
    startedAt: z.number().finite().optional(),
    endedAt: z.number().finite().optional(),
  })
  .passthrough();

const orvletGoalVerificationTimelineStatusSchema = z.union([
  z.literal("started"),
  z.literal("completed"),
  z.literal("failed_closed"),
  z.literal("cancelled"),
]);

const orvletGoalVerificationSchema = z
  .object({
    nextAction: z.union([z.string(), z.null()]).optional(),
    passed: z.boolean(),
    reason: z.string(),
  })
  .passthrough();

const orvletGoalVerificationTimelineMetaSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("synthetic"),
    type: z.literal("goal_verification"),
    display: z.literal("separator"),
    targetId: z.string(),
    verificationId: z.string(),
    status: orvletGoalVerificationTimelineStatusSchema,
    verification: orvletGoalVerificationSchema.optional(),
    goalIteration: z.number().finite().optional(),
    anchorAssistantMessageId: z.string().optional(),
    anchorTurnId: z.string().optional(),
    startedAt: z.number().finite().optional(),
    updatedAt: z.number().finite(),
  })
  .passthrough();

const orvletSessionForkTimelineMetaSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("synthetic"),
    type: z.literal("session_fork"),
    display: z.literal("separator"),
    parentSessionId: z.string(),
    targetMessageId: z.string(),
    targetCheckpointId: z.string().optional(),
    restoredFileCount: z.number().finite().optional(),
  })
  .passthrough();

const orvletTimelineMetaSchema = z.union([
  orvletContextCompactionTimelineMetaSchema,
  orvletGoalVerificationTimelineMetaSchema,
  orvletSessionForkTimelineMetaSchema,
]);

const orvletAgentMessageChunkSchema = z
  .object({
    type: z.literal("agent_message_chunk"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    parentToolUseId: z.union([z.string(), z.null()]).optional(),
    messageId: z.string().optional(),
    content: z.string(),
    orvletTimeline: orvletTimelineMetaSchema.optional(),
  })
  .passthrough();

const orvletAgentThoughtChunkSchema = z
  .object({
    type: z.literal("agent_thought_chunk"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    parentToolUseId: z.union([z.string(), z.null()]).optional(),
    content: z.string(),
  })
  .passthrough();

const orvletToolCallSchema = z
  .object({
    type: z.literal("tool_call"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    toolId: z.string(),
    parentToolUseId: z.union([z.string(), z.null()]).optional(),
    input: z.unknown(),
    toolName: z.string().optional(),
    kind: z.string(),
    title: z.string(),
    raw: z.unknown(),
    skillMetadata: z
      .object({
        qualifiedName: z.string().optional(),
        pluginId: z.string().optional(),
        source: z
          .union([
            z.literal("agents"),
            z.literal("orvlet"),
            z.literal("bundled"),
            z.literal("plugin"),
            z.literal("remote"),
          ])
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const orvletToolCallUpdateSchema = z
  .object({
    type: z.literal("tool_call_update"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    toolId: z.string(),
    parentToolUseId: z.union([z.string(), z.null()]).optional(),
    status: z.union([
      z.literal("pending"),
      z.literal("in_progress"),
      z.literal("completed"),
      z.literal("failed"),
      z.literal("denied"),
      z.literal("stopped"),
    ]),
    title: z.string().optional(),
    toolName: z.string().optional(),
    kind: z.string().optional(),
    input: z.unknown().optional(),
    content: z.unknown().optional(),
    error: z.string().optional(),
    raw: z.unknown(),
    skillMetadata: z
      .object({
        qualifiedName: z.string().optional(),
        pluginId: z.string().optional(),
        source: z
          .union([
            z.literal("agents"),
            z.literal("orvlet"),
            z.literal("bundled"),
            z.literal("plugin"),
            z.literal("remote"),
          ])
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const orvletPlanStepSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    status: z.union([z.literal("pending"), z.literal("in_progress"), z.literal("completed")]),
  })
  .passthrough();

const orvletPlanSchema = z
  .object({
    type: z.literal("plan"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    steps: z.array(orvletPlanStepSchema),
  })
  .passthrough();

const orvletPermissionOptionSchema = z
  .object({
    optionId: z.string(),
    kind: z.string(),
    name: z.string(),
    description: z.string().optional(),
    response: orvletPermissionResponseSchema,
  })
  .passthrough();

const orvletPermissionRequestSchema = z
  .object({
    type: z.literal("permission_request"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    requestId: z.string(),
    description: z.string(),
    kind: z.string(),
    title: z.string().optional(),
    options: z.array(orvletPermissionOptionSchema),
    freeText: z.boolean().optional(),
    origin: orvletInteractionRequestOriginSchema.optional(),
    display: toolCallDisplaySchema.optional(),
    raw: z.unknown(),
  })
  .passthrough();

const orvletTaskPermissionResponseSchema = z
  .object({
    type: z.literal("permission_response"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    requestId: z.string(),
    optionId: z.string(),
    response: orvletPermissionResponseSchema,
  })
  .passthrough();

const orvletElicitationOptionSchema = z
  .object({
    value: z.string(),
    label: z.string(),
    description: z.string().optional(),
  })
  .passthrough();

const orvletElicitationQuestionSchema = z
  .object({
    question: z.string(),
    header: z.string(),
    options: z.array(orvletElicitationOptionSchema),
    multiSelect: z.boolean().optional(),
  })
  .passthrough();

const orvletElicitationRequestSchema = z
  .object({
    type: z.literal("elicitation_request"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    requestId: z.string(),
    message: z.string(),
    header: z.string().optional(),
    options: z.array(orvletElicitationOptionSchema),
    multiSelect: z.boolean().optional(),
    questions: z.array(orvletElicitationQuestionSchema).optional(),
    currentQuestionIndex: z.number().finite().optional(),
    answerDrafts: z.record(z.string(), z.array(z.string())).optional(),
    origin: orvletInteractionRequestOriginSchema.optional(),
    schema: z.unknown().optional(),
  })
  .passthrough();

const orvletElicitationResponseSchema = z
  .object({
    type: z.literal("elicitation_response"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    requestId: z.string(),
    action: z.union([z.literal("accept"), z.literal("decline"), z.literal("cancel")]),
    content: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const orvletUsageSchema = z
  .object({
    inputTokens: z.number().finite(),
    outputTokens: z.number().finite(),
    totalTokens: z.number().finite(),
    reasoningTokens: z.number().finite().optional(),
    cachedInputTokens: z.number().finite().optional(),
    cachedWriteInputTokens: z.number().finite().optional(),
  })
  .passthrough();

const orvletTaskCompleteSchema = z
  .object({
    type: z.literal("task_complete"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    stopReason: z.string(),
    usage: orvletUsageSchema.optional(),
  })
  .passthrough();

const orvletTaskRunStartedSchema = z
  .object({
    type: z.literal("task_run_started"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    turnId: z.string().optional(),
    startedAt: z.number().finite(),
  })
  .passthrough();

const orvletTaskWarningSchema = z
  .object({
    type: z.literal("task_warning"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    warning: z.string(),
    code: z.string().optional(),
    detail: z.string().optional(),
  })
  .passthrough();

const orvletTaskErrorSchema = z
  .object({
    type: z.literal("task_error"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    error: z.string(),
    code: z.string().optional(),
    detail: z.string().optional(),
    attribution: errorAttributionSchema.optional(),
  })
  .passthrough();

const orvletConfigSelectValueSchema = z
  .object({
    value: z.string(),
    name: z.string(),
    description: z.string().optional(),
    origin: z.union([z.literal("native"), z.literal("injected")]).optional(),
    modelProviderId: z.string().optional(),
    modelProviderName: z.string().optional(),
    modelThoughtLevels: z.array(z.string()).optional(),
    modelDefaultThoughtLevel: z.string().optional(),
  })
  .passthrough();

const orvletConfigOptionSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string().optional(),
    category: z.string().optional(),
    type: z.union([z.literal("select"), z.literal("boolean")]),
    currentValue: z.union([z.string(), z.boolean()]),
    options: z.array(orvletConfigSelectValueSchema).optional(),
  })
  .passthrough();

const orvletConfigOptionUpdateSchema = z
  .object({
    type: z.literal("config_option_update"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    configOptions: z.array(orvletConfigOptionSchema),
  })
  .passthrough();

const orvletSlashCommandSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    inputHint: z.string().optional(),
    source: z.union([z.literal("builtin"), z.literal("custom")]).optional(),
  })
  .passthrough();

const orvletAvailableCommandsUpdateSchema = z
  .object({
    type: z.literal("available_commands_update"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    commands: z.array(orvletSlashCommandSchema),
    /** External agent binding identity and generation (row 3096); absent for Orvlet's own catalog. */
    agentId: z.string().optional(),
    agentTitle: z.string().optional(),
    bindingGeneration: z.number().int().nonnegative().optional(),
  })
  .passthrough();

const orvletTaskModeInfoSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string().optional(),
  })
  .passthrough();

const orvletModeUpdateSchema = z
  .object({
    type: z.literal("mode_update"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    currentModeId: z.string(),
    availableModes: z.array(orvletTaskModeInfoSchema),
  })
  .passthrough();

const orvletApiRetryStatusSchema = z
  .object({
    kind: z.literal("api_retry"),
    attempt: z.number().finite(),
    maxRetries: z.number().finite(),
    retryDelayMs: z.number().finite(),
    errorStatus: z.union([z.number().finite(), z.null()]),
    error: z.string(),
  })
  .passthrough();

const orvletTaskTargetChangedActionSchema = z.union([
  z.literal("set"),
  z.literal("status_updated"),
  z.literal("cleared"),
  z.literal("usage_accounted"),
  z.literal("run_started"),
  z.literal("run_finished"),
  z.literal("summary_updated"),
]);

const orvletTaskTargetChangedSourceSchema = z.union([
  z.literal("command"),
  z.literal("tool"),
  z.literal("runtime"),
]);

const orvletTaskGoalStatusSchema = z.union([
  z.literal("active"),
  z.literal("paused"),
  z.literal("budget_limited"),
  z.literal("complete"),
]);

const orvletTaskGoalSchema = z
  .object({
    sessionID: z.string(),
    targetID: z.string(),
    objective: z.string(),
    summaryTitle: z.union([z.string(), z.null()]),
    status: orvletTaskGoalStatusSchema,
    tokenBudget: z.union([z.number().finite(), z.null()]),
    tokensUsed: z.number().finite(),
    timeUsedSeconds: z.number().finite(),
    activeInputId: z.union([z.string(), z.null()]).optional(),
    activeRunStartedAtMs: z.union([z.number().finite(), z.null()]).optional(),
    activeRunLastSeenAtMs: z.union([z.number().finite(), z.null()]).optional(),
    time: z
      .object({
        created: z.number().finite(),
        updated: z.number().finite(),
      })
      .passthrough(),
  })
  .passthrough();

const orvletTaskGoalChangedPatchSchema = z
  .object({
    action: orvletTaskTargetChangedActionSchema,
    source: orvletTaskTargetChangedSourceSchema,
    target: z.union([orvletTaskGoalSchema, z.null()]),
    previousTarget: z.union([orvletTaskGoalSchema, z.null()]).optional(),
  })
  .passthrough();

const orvletSessionInfoUpdateSchema = z
  .object({
    type: z.literal("session_info_update"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    title: z.union([z.string(), z.null()]).optional(),
    apiRetry: z.union([orvletApiRetryStatusSchema, z.null()]).optional(),
    target: orvletTaskGoalChangedPatchSchema.optional(),
  })
  .passthrough();

const orvletGoalVerificationUpdateSchema = z
  .object({
    type: z.literal("goal_verification_update"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    verification: orvletGoalVerificationSchema,
  })
  .passthrough();

const queryIdSchema = z.string();

const orvletTaskTokenUsageDeltaSchema = z
  .object({
    type: z.literal("task_token_usage_delta"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    queryId: queryIdSchema.optional(),
    eventKey: z.string(),
    eventId: z.string().optional(),
    querySource: z.string().optional(),
    usage: orvletUsageSchema,
  })
  .passthrough();

const orvletTaskNetworkDebugStatusTypeSchema = z.union([
  z.literal("model_request_started"),
  z.literal("model_request_completed"),
  z.literal("model_request_failed"),
  z.literal("model_retry_scheduled"),
  z.literal("model_stream_stalled"),
]);

const orvletTaskNetworkDebugStatusSchema = z
  .object({
    type: z.literal("task_network_debug_status"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    queryId: queryIdSchema.optional(),
    eventKey: z.string(),
    eventId: z.string().optional(),
    statusType: orvletTaskNetworkDebugStatusTypeSchema,
    requestId: z.string().optional(),
    providerId: z.string().optional(),
    modelId: z.string().optional(),
    providerKind: z.string().optional(),
    transport: z.string().optional(),
    baseURL: z.string().optional(),
    querySource: z.string().optional(),
    attempt: z.number().finite().optional(),
    maxAttempts: z.number().finite().optional(),
    nextAttempt: z.number().finite().optional(),
    retryable: z.boolean().optional(),
    statusCode: z.number().finite().optional(),
    durationMs: z.number().finite().optional(),
    delayMs: z.number().finite().optional(),
    idleMs: z.number().finite().optional(),
    timeoutMs: z.number().finite().optional(),
    reason: z.string().optional(),
    message: z.string().optional(),
    timestamp: z.string().optional(),
    requestHeaders: z.record(z.string(), z.string()),
    responseHeaders: z.record(z.string(), z.string()),
    requestHeaderCount: z.number().finite(),
    responseHeaderCount: z.number().finite(),
  })
  .passthrough();

const orvletContextCacheUsageSchema = z
  .object({
    inputTokens: z.number().finite(),
    cacheReadTokens: z.number().finite(),
    cacheWriteTokens: z.number().finite(),
    latestHitRate: z.union([z.number().finite(), z.null()]).optional(),
    hitRateRequestCount: z.number().finite().optional(),
    totalInputTokens: z.number().finite().optional(),
    totalCacheReadTokens: z.number().finite().optional(),
    totalCacheWriteTokens: z.number().finite().optional(),
    hitRate: z.union([z.number().finite(), z.null()]),
  })
  .passthrough();

const orvletUsageUpdateSchema = z
  .object({
    type: z.literal("usage_update"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    size: z.number().finite(),
    used: z.number().finite(),
    cost: z
      .union([
        z
          .object({
            amount: z.number().finite(),
            currency: z.string(),
          })
          .passthrough(),
        z.null(),
      ])
      .optional(),
    cache: orvletContextCacheUsageSchema.optional(),
    breakdown: z.array(orvletContextUsageBreakdownItemSchema).optional(),
  })
  .passthrough();

const orvletBackgroundTaskControlStatusSchema = z.union([
  z.literal("pending"),
  z.literal("running"),
  z.literal("completed"),
  z.literal("failed"),
  z.literal("killed"),
  z.literal("lost"),
]);

const orvletBackgroundTaskControlItemSchema = z
  .object({
    jobId: z.string(),
    toolCallId: z.string().optional(),
    command: z.string(),
    taskKind: z.union([z.literal("agent"), z.literal("bash")]),
    cancellable: z.boolean().optional(),
    title: z.string().optional(),
    status: orvletBackgroundTaskControlStatusSchema,
    startedAt: z.number().finite().optional(),
    elapsedMs: z.number().finite().optional(),
    pid: z.number().finite().optional(),
    stdoutTail: z.string().optional(),
    stderrTail: z.string().optional(),
    outputTail: z.string().optional(),
    raw: z.unknown().optional(),
  })
  .passthrough();

const orvletBackgroundTaskControlItemsUpdateSchema = z
  .object({
    type: z.literal("background_bash_jobs_update"),
    taskId: z.string().trim().min(1),
    traceId: traceIdSchema,
    inputId: inputIdSchema.optional(),
    jobs: z.array(orvletBackgroundTaskControlItemSchema),
  })
  .passthrough();

export const taskStreamMirrorableEventSchema: z.ZodType<TaskStreamMirrorableEvent> = z.union([
  orvletAgentMessageChunkSchema,
  orvletAgentThoughtChunkSchema,
  orvletToolCallSchema,
  orvletToolCallUpdateSchema,
  orvletPlanSchema,
  orvletPermissionRequestSchema,
  orvletTaskPermissionResponseSchema,
  orvletElicitationRequestSchema,
  orvletElicitationResponseSchema,
  orvletTaskCompleteSchema,
  orvletTaskRunStartedSchema,
  orvletTaskWarningSchema,
  orvletTaskErrorSchema,
  orvletConfigOptionUpdateSchema,
  orvletAvailableCommandsUpdateSchema,
  orvletModeUpdateSchema,
  orvletSessionInfoUpdateSchema,
  orvletGoalVerificationUpdateSchema,
  orvletTaskTokenUsageDeltaSchema,
  orvletTaskNetworkDebugStatusSchema,
  orvletUsageUpdateSchema,
  orvletBackgroundTaskControlItemsUpdateSchema,
]);
