import { taskStreamMirrorableEventSchema } from "./task-stream-event-schema.js";
/* oxlint-disable eslint(max-lines) -- re-home product: task realtime operation schemas are a concentrated migration; types and research are closely related. */
// Re-homing the product migrations (to remove the old protocol trees).
// This file carries the task realtime transport surface (relay payload tests live outside validation.ts).
// Consumes the operation zod schemas and resolveWorkspaceKey.
// task-realtime.ts keeps the old protocol-compatible interface; this file focuses on defining the corresponding operation schemas.

import { z } from "zod";
import type { OrvletTaskMigrationSource, OrvletTaskMode } from "./orvlet-task-types-core.js";
import { orvletAgentProviderSchema } from "./orvlet-agent-policy.js";
import { orvletPermissionResponseSchema } from "./orvlet-protocol-legacy-types.js";
// Merge conflict resolution: keep an additional independent import nearby (this branch's hook trust review
// decisions schema, staging telemetry error attribution schema); both are uninterrupted and retained.
import { workspaceHookReviewDecisionSchema } from "./orvlet-protocol-v4/workspace-hook-review.js";
import { errorAttributionSchema } from "./orvlet-protocol-v4/snapshot.js";

const nonEmptyString = z.string().trim().min(1);
const orvletTaskModeRealtimeValues = [
  "yolo",
  "plan",
  "edit",
  "auto",
  "autoEdit",
  "build",
] as const satisfies readonly OrvletTaskMode[];
const orvletTaskMigrationSourceRealtimeValues = [
  "claudeCode",
] as const satisfies readonly OrvletTaskMigrationSource[];
const orvletTaskChangeSummaryRealtimeSchema = z
  .object({
    fileCount: z.number().int().nonnegative(),
    added: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    files: z.array(
      z
        .object({
          path: z.string(),
          added: z.number().int().nonnegative(),
          removed: z.number().int().nonnegative(),
          writeCount: z.number().int().positive(),
          lastTurnIndex: z.number().int().nonnegative(),
        })
        .strict(),
    ),
  })
  .strict();
const taskMetaRealtimeSchema = z.object({
  taskId: nonEmptyString,
  traceId: nonEmptyString,
  title: z.string(),
  titleOverridden: z.boolean().optional(),
  workspacePath: nonEmptyString,
  workspaceIdentity: nonEmptyString.optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  // realtime delivery operation schema was previously relaxed to string,
  // the schema-driven type cannot return OrvletTaskMeta; the host typecheck cannot cover this link.
  mode: z.enum(orvletTaskModeRealtimeValues),
  model: z.string().optional(),
  runtimeEpoch: z.number().int().nonnegative().optional(),
  provider: orvletAgentProviderSchema.optional(),
  migrationSource: z.enum(orvletTaskMigrationSourceRealtimeValues).optional(),
  forkedFromTaskId: nonEmptyString.optional(),
  // The task whose agent started this one (specs/nested-sessions-hierarchy.md); the list nests it.
  parentTaskId: nonEmptyString.optional(),
  siblingOrder: z.number().finite().optional(),
  unreadAt: z.number().int().nonnegative().optional(),
  // User-set done flag (specs/task-quick-actions.md §3); 0 = explicitly not completed.
  completedAt: z.number().int().nonnegative().optional(),
  status: z.enum(["running", "completed", "error", "stopped"]).optional(),
  lastError: z
    .object({
      code: z.string().optional(),
      message: z.string().min(1),
      traceId: nonEmptyString.optional(),
      taskId: nonEmptyString.optional(),
      // previous realtime schema It will be silent lastError.attribution, Causes the phone replayable
      // task meta with the table snapshot It is unconform; it is shared schema preserve wire and consistently restricted.
      attribution: errorAttributionSchema.optional(),
    })
    .optional(),
  changeSummary: orvletTaskChangeSummaryRealtimeSchema.optional(),
});
import { resolveWorkspaceKey } from "./workspace-key.js";

export { resolveWorkspaceKey };
export const taskRealtimeReasonSchema = z.enum([
  "task_created",
  "user_message_saved",
  "assistant_message_saved",
  "task_status_changed",
  "task_meta_changed",
  // Models like the purely configuration change independently reason, Avoid being regarded as affiliated meta Changes trigger list refined.
  "task_model_changed",
  // Title Updates (First News)/Automatic title) with non-related and high frequency, independent reason Avoid the whole situation membership to regain.
  "task_title_changed",
  "task_pinned",
  "task_unpinned",
  "task_archived",
  "task_unarchived",
  "task_deleted",
  "stream_mirror_gap",
  "stream_mirror_owner_lost",
]);
export const taskRealtimeDeliveryPurposeSchema = z.enum(["observer", "relay_owner"]);
export const taskRealtimeHostDeliveryKindSchema = z.enum(["desktop_window"]);
const taskRealtimeEnvelopeSchema = z
  .object({
    eventId: nonEmptyString,
    workspacePath: nonEmptyString,
    workspaceIdentity: nonEmptyString.optional(),
    workspaceKey: nonEmptyString,
    traceId: nonEmptyString,
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
const taskStreamWatermarkSchema = z
  .object({
    runId: nonEmptyString,
    opSeq: z.number().int().nonnegative(),
  })
  .strict();
const taskRealtimeInvalidationBaseEventSchema = taskRealtimeEnvelopeSchema
  .extend({
    reason: taskRealtimeReasonSchema,
    streamWatermark: taskStreamWatermarkSchema.optional(),
  })
  .strict();
const addWorkspaceKeyIssue = (
  ctx: z.RefinementCtx,
  event: { workspacePath: string; workspaceIdentity?: string; workspaceKey: string },
) => {
  const expectedWorkspaceKey = resolveWorkspaceKey(event);
  if (event.workspaceKey !== expectedWorkspaceKey) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["workspaceKey"],
      message: "workspaceKey must match workspaceIdentity fallback rule",
    });
  }
};
const addRunIdTraceIdIssue = (ctx: z.RefinementCtx, target: { runId: string; traceId: string }) => {
  if (target.runId !== target.traceId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["runId"],
      message: "runId must match traceId",
    });
  }
};
export const taskSnapshotInvalidatedEventSchema = taskRealtimeInvalidationBaseEventSchema
  .extend({
    type: z.literal("task_snapshot_invalidated"),
    taskId: nonEmptyString,
  })
  .strict();
export const workspaceTaskListInvalidatedEventSchema = taskRealtimeInvalidationBaseEventSchema
  .extend({
    type: z.literal("workspace_task_list_invalidated"),
    taskId: nonEmptyString.optional(),
    taskMeta: taskMetaRealtimeSchema.optional(),
  })
  .strict();
const orvletPromptAttachmentSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("image"),
      filename: z.string(),
      mimeType: z.string(),
      sizeBytes: z.number().int().nonnegative().optional(),
      dataBase64: z.string().optional(),
      localPath: z.string().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("audio"),
      filename: z.string(),
      mimeType: z.string(),
      dataBase64: z.string().optional(),
      localPath: z.string().optional(),
    })
    .strict(),
  // Additional type of attachment video after that, replayable schema Without synchronization, the mobile remote control will reject the legal attachments.
  z
    .object({
      kind: z.literal("video"),
      filename: z.string(),
      mimeType: z.string(),
      sizeBytes: z.number().int().nonnegative().optional(),
      dataBase64: z.string().optional(),
      localPath: z.string().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("pdf"),
      filename: z.string(),
      mimeType: z.string(),
      sizeBytes: z.number().int().nonnegative().optional(),
      dataBase64: z.string().optional(),
      localPath: z.string().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("file"),
      filename: z.string(),
      mimeType: z.string(),
      sizeBytes: z.number().int().nonnegative(),
      dataBase64: z.string().optional(),
      textContent: z.string().optional(),
      localPath: z.string().optional(),
    })
    .strict(),
]);
const taskStreamMirrorUserMessagePublishOpSchema = z
  .object({
    kind: z.literal("user_message"),
    messageId: nonEmptyString,
    content: z.string(),
    attachments: z.array(orvletPromptAttachmentSchema).optional(),
    timestamp: z.number().finite(),
  })
  .strict();
const taskStreamMirrorStreamEventPublishOpSchema = z
  .object({
    kind: z.literal("stream_event"),
    event: taskStreamMirrorableEventSchema,
  })
  .strict();
export const taskStreamMirrorPublishOpSchema = z.discriminatedUnion("kind", [
  taskStreamMirrorUserMessagePublishOpSchema,
  taskStreamMirrorStreamEventPublishOpSchema,
]);
export const taskStreamMirrorOpSchema = z.discriminatedUnion("kind", [
  taskStreamMirrorUserMessagePublishOpSchema
    .extend({
      seq: z.number().int().positive(),
    })
    .strict(),
  taskStreamMirrorStreamEventPublishOpSchema
    .extend({
      seq: z.number().int().positive(),
    })
    .strict(),
]);
const taskStreamMirrorTargetRawSchema = z
  .object({
    workspacePath: nonEmptyString,
    workspaceIdentity: nonEmptyString.optional(),
    workspaceKey: nonEmptyString,
    taskId: nonEmptyString,
    runId: nonEmptyString,
    traceId: nonEmptyString,
    ownerClientId: nonEmptyString.optional(),
    ownerDeviceLabel: nonEmptyString.optional(),
  })
  .strict();
export const taskStreamMirrorTargetSchema = taskStreamMirrorTargetRawSchema.superRefine(
  (target, ctx) => {
    addWorkspaceKeyIssue(ctx, target);
    addRunIdTraceIdIssue(ctx, target);
  },
);
const taskStreamMirrorBatchEventRawSchema = taskRealtimeEnvelopeSchema
  .extend({
    type: z.literal("task_stream_mirror_batch"),
    taskId: nonEmptyString,
    runId: nonEmptyString,
    ownerClientId: nonEmptyString.optional(),
    ownerDeviceLabel: nonEmptyString.optional(),
    batchSeq: z.number().int().positive(),
    fromSeq: z.number().int().positive(),
    toSeq: z.number().int().positive(),
    ops: z.array(taskStreamMirrorOpSchema),
    terminal: z.boolean(),
  })
  .strict();
export const taskRunLeaseTargetSchema = taskStreamMirrorTargetSchema;
export const taskRunLeaseAcquireRequestSchema = taskStreamMirrorTargetRawSchema
  .extend({
    leaseRequestId: nonEmptyString,
  })
  .strict()
  .superRefine((request, ctx) => {
    addWorkspaceKeyIssue(ctx, request);
    addRunIdTraceIdIssue(ctx, request);
  });
export const taskRunLeaseResultSchema = z.discriminatedUnion("acquired", [
  z
    .object({
      leaseRequestId: nonEmptyString,
      acquired: z.literal(true),
      ownerHostId: nonEmptyString,
    })
    .strict(),
  z
    .object({
      leaseRequestId: nonEmptyString,
      acquired: z.literal(false),
      ownerHostId: nonEmptyString,
      reason: z.literal("owned_by_other_host"),
    })
    .strict(),
]);
const taskOwnerCommandBaseSchema = z
  .object({
    commandRequestId: nonEmptyString,
    workspacePath: nonEmptyString,
    workspaceIdentity: nonEmptyString.optional(),
    workspaceKey: nonEmptyString,
    taskId: nonEmptyString,
    runId: nonEmptyString,
  })
  .strict();
const taskStopGenerationOwnerCommandRequestSchema = taskOwnerCommandBaseSchema
  .extend({
    type: z.literal("stop_generation"),
  })
  .strict();
const taskRespondPermissionOwnerCommandRequestSchema = taskOwnerCommandBaseSchema
  .extend({
    type: z.literal("respond_permission"),
    permissionRequestId: nonEmptyString,
    optionId: nonEmptyString,
    response: orvletPermissionResponseSchema,
  })
  .strict();
const taskRespondElicitationOwnerCommandRequestSchema = taskOwnerCommandBaseSchema
  .extend({
    type: z.literal("respond_elicitation"),
    elicitationRequestId: nonEmptyString,
    action: z.enum(["accept", "decline", "cancel"]),
    content: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
const taskRespondWorkspaceHookReviewOwnerCommandRequestSchema = taskOwnerCommandBaseSchema
  .extend({
    type: z.literal("respond_workspace_hook_review"),
    remoteSessionId: nonEmptyString.optional(),
    sessionId: nonEmptyString,
    bundleDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    reviewFlowId: nonEmptyString,
    generation: z.number().int().positive(),
    interactionId: nonEmptyString,
    decision: workspaceHookReviewDecisionSchema,
  })
  .strict()
  .superRefine((command, context) => {
    if (command.remoteSessionId && !command.workspaceIdentity) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["workspaceIdentity"],
        message: "remote workspace Hook review response requires workspaceIdentity",
      });
    }
  });
const orvletTaskRuntimeCommandBaseSchema = z
  .object({
    commandId: nonEmptyString,
    taskId: nonEmptyString,
    traceId: nonEmptyString,
    workspacePath: nonEmptyString,
    workspaceIdentity: nonEmptyString.optional(),
    workspaceKey: nonEmptyString,
    status: z.enum(["accepted", "running", "failed"]),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    clientId: nonEmptyString.optional(),
    clientLabel: nonEmptyString.optional(),
    error: z.string().optional(),
  })
  .strict();
const orvletTaskRuntimeCommandSchema = z.discriminatedUnion("type", [
  orvletTaskRuntimeCommandBaseSchema
    .extend({
      type: z.literal("send_prompt"),
      content: z.string(),
      attachments: z.array(orvletPromptAttachmentSchema).optional(),
      automationId: nonEmptyString.optional(),
    })
    .strict(),
]);
const taskEnqueueCommandOwnerCommandRequestSchema = taskOwnerCommandBaseSchema
  .extend({
    type: z.literal("enqueue_task_command"),
    taskCommand: orvletTaskRuntimeCommandSchema,
  })
  .strict();
const taskPromoteCommandOwnerCommandRequestSchema = taskOwnerCommandBaseSchema
  .extend({
    type: z.literal("promote_task_command"),
    commandId: nonEmptyString,
    clientMode: z.literal("web-remote-replayable"),
  })
  .strict();
const taskCancelCommandOwnerCommandRequestSchema = taskOwnerCommandBaseSchema
  .extend({
    type: z.literal("cancel_task_command"),
    commandId: nonEmptyString,
    clientMode: z.literal("web-remote-replayable"),
  })
  .strict();
export const taskOwnerCommandRequestSchema = z
  .discriminatedUnion("type", [
    taskStopGenerationOwnerCommandRequestSchema,
    taskRespondPermissionOwnerCommandRequestSchema,
    taskRespondElicitationOwnerCommandRequestSchema,
    taskRespondWorkspaceHookReviewOwnerCommandRequestSchema,
    taskEnqueueCommandOwnerCommandRequestSchema,
    taskPromoteCommandOwnerCommandRequestSchema,
    taskCancelCommandOwnerCommandRequestSchema,
  ])
  .superRefine((command, ctx) => {
    addWorkspaceKeyIssue(ctx, command);
  });
export const taskOwnerCommandDeliverySchema = z
  .discriminatedUnion("type", [
    taskStopGenerationOwnerCommandRequestSchema
      .extend({
        requesterHostId: nonEmptyString,
      })
      .strict(),
    taskRespondPermissionOwnerCommandRequestSchema
      .extend({
        requesterHostId: nonEmptyString,
      })
      .strict(),
    taskRespondElicitationOwnerCommandRequestSchema
      .extend({
        requesterHostId: nonEmptyString,
      })
      .strict(),
    taskRespondWorkspaceHookReviewOwnerCommandRequestSchema
      .extend({
        requesterHostId: nonEmptyString,
      })
      .strict(),
    taskEnqueueCommandOwnerCommandRequestSchema
      .extend({
        requesterHostId: nonEmptyString,
      })
      .strict(),
    taskPromoteCommandOwnerCommandRequestSchema
      .extend({
        requesterHostId: nonEmptyString,
      })
      .strict(),
    taskCancelCommandOwnerCommandRequestSchema
      .extend({
        requesterHostId: nonEmptyString,
      })
      .strict(),
  ])
  .superRefine((command, ctx) => {
    addWorkspaceKeyIssue(ctx, command);
  });
export const taskOwnerCommandErrorCodeSchema = z.enum([
  "NO_ACTIVE_TASK_OWNER",
  "STALE_TASK_OWNER_COMMAND",
  "OWNER_COMMAND_FAILED",
]);
export const taskOwnerCommandResultSchema = z.discriminatedUnion("success", [
  z
    .object({
      commandRequestId: nonEmptyString,
      success: z.literal(true),
      taskCommand: orvletTaskRuntimeCommandSchema.optional(),
    })
    .strict(),
  z
    .object({
      commandRequestId: nonEmptyString,
      success: z.literal(false),
      error: z.string(),
      code: taskOwnerCommandErrorCodeSchema.optional(),
    })
    .strict(),
]);
export const taskRealtimeEventSchema = z
  .discriminatedUnion("type", [
    taskSnapshotInvalidatedEventSchema,
    workspaceTaskListInvalidatedEventSchema,
    taskStreamMirrorBatchEventRawSchema,
  ])
  .superRefine((event, ctx) => {
    addWorkspaceKeyIssue(ctx, event);
    if (event.type === "task_stream_mirror_batch") {
      addRunIdTraceIdIssue(ctx, event);
    }
  });
export const taskRealtimeDeliveredEventSchema = z
  .discriminatedUnion("type", [
    taskSnapshotInvalidatedEventSchema
      .extend({
        originHostId: nonEmptyString,
        deliveryPurpose: taskRealtimeDeliveryPurposeSchema.optional(),
      })
      .strict(),
    workspaceTaskListInvalidatedEventSchema
      .extend({
        originHostId: nonEmptyString,
        deliveryPurpose: taskRealtimeDeliveryPurposeSchema.optional(),
      })
      .strict(),
    taskStreamMirrorBatchEventRawSchema
      .extend({
        originHostId: nonEmptyString,
        deliveryPurpose: taskRealtimeDeliveryPurposeSchema.optional(),
      })
      .strict(),
  ])
  .superRefine((event, ctx) => {
    addWorkspaceKeyIssue(ctx, event);
    if (event.type === "task_stream_mirror_batch") {
      addRunIdTraceIdIssue(ctx, event);
    }
  });
