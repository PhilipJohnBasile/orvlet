import { taskShareCursorSchema, taskShareSnapshotSchema } from "../taskShare.js";
import { PROMPT_CACHE_MISS_LIMIT, promptCacheMissUsageSchema } from "../session-debug.js";
/* eslint-disable max-lines -- The logical/physical/candidate schema topics must share the same generic transport declaration to avoid cross-documentation. */
// Transmission: connect handshake / subscribe / and cover.
// The phase is the positioning type (active when the latter half-connection channel layer), and the data shape has been set as standard.
import { attachmentPreviewKind } from "../attachment-preview-kind.js";
import { z } from "zod";
import { orvletTaskAiUsageSchema } from "../orvlet-protocol/index.js";
import { APP_USAGE_RANGES, appUsageSnapshotSchema } from "../usage-stats.js";
import { orvletWorkspaceRefSchema } from "../orvlet-protocol-legacy-types.js";
import {
  PROTOCOL_V4_LIMITS,
  V4_WIRE_PROTOCOL_VERSION,
  conversationRowTargetSchema,
  timestampSchema,
} from "./core.js";
import { conversationDeltaSchema } from "./delta.js";
import { conversationRowSchema, toolCallRowSchema } from "./rows.js";
import { sessionsIndexDeltaSchema, sessionsIndexSnapshotSchema } from "./sessions-index.js";
import { WORKFLOW_RUN_STOP_REASONS } from "./workflow-observation-display.js";
import { conversationSnapshotSchema } from "./snapshot.js";
import { workspaceConfigDeltaSchema, workspaceConfigSnapshotSchema } from "./workspace-config.js";
import { createTopicWireFrameSchema, topicWireFrameCandidateSchema } from "./wire.js";

// ── Connecting and Hunting ──
export const hostCapabilitiesSchema = z.object({
  nativeDialogs: z.boolean(),
  localTerminal: z.boolean(),
  // ws binary (relay link detection).
  binaryFrames: z.boolean(),
  compression: z.enum(["none", "permessage-deflate"]),
  // Wire-compatible: for previous Host, absence is equivalent to false; callers must use === true to check.
  workspaceHookReview: z.boolean().optional(),
  independentPlanState: z.boolean().optional(),
});
export type HostCapabilities = z.infer<typeof hostCapabilitiesSchema>;

export const helloMessageSchema = z
  .object({
    kind: z.literal("hello"),
    protocolVersion: z.literal(V4_WIRE_PROTOCOL_VERSION),
    connectionId: z.string(),
    clientMode: z.enum(["desktop-continuous", "web-remote-replayable"]),
    deliveryProfile: z.enum(["continuous", "replayable"]),
    // The first clock is validated.
    serverTime: timestampSchema,
    capabilities: hostCapabilitiesSchema,
    // There is only a place.
    auth: z.object({ userId: z.string().optional() }),
  })
  .strict()
  .superRefine((hello, context) => {
    const expectedProfile = hello.clientMode === "desktop-continuous" ? "continuous" : "replayable";
    if (hello.deliveryProfile !== expectedProfile) {
      context.addIssue({
        code: "custom",
        message: "trusted clientMode and deliveryProfile must match",
        path: ["deliveryProfile"],
      });
    }
  });
export type HelloMessage = z.infer<typeof helloMessageSchema>;

// clientMode connects to the level; it does not enter command and cover.
export const clientHelloSchema = z
  .object({
    kind: z.literal("clientHello"),
    protocolVersion: z.literal(V4_WIRE_PROTOCOL_VERSION),
    clientId: z.string(),
    clientKind: z.enum(["desktop", "web", "mobileRemote", "mobileApp"]).optional(),
    appVersion: z.string(),
    // Missing means an old client, without the Settings-centered review UI.
    capabilities: z.object({ workspaceHookReviewUi: z.boolean().optional() }).strict().optional(),
  })
  .strict();
export type ClientHello = z.infer<typeof clientHelloSchema>;

export function hostSupportsWorkspaceHookReview(capabilities: HostCapabilities): boolean {
  return capabilities.workspaceHookReview === true;
}

export function clientSupportsWorkspaceHookReview(clientHello: ClientHello): boolean {
  return clientHello.capabilities?.workspaceHookReviewUi === true;
}

// ── Subscribe to ──
export const subscribeParamsSchema = z
  .object({
    // "conversation/<sessionId>" | "sessions-index/<workspaceId>" | ...
    topic: z.string(),
    // Watermark is immutable: only allowed when the client is actually holding the same state at that moment.
    base: z.object({ logEpoch: z.string(), seq: z.number() }).optional(),
    // QoS hint: it only affects the direction, not the meaning.
    visibility: z.enum(["foreground", "background"]).optional(),
  })
  .strict();
export type SubscribeParams = z.infer<typeof subscribeParamsSchema>;

export const subscribeAckSchema = z.object({
  subscriptionId: z.string(),
  // resume = increment effective from base.seq; otherwise a snapshot.
  mode: z.enum(["snapshot", "resume"]),
  logEpoch: z.string(),
});
export type SubscribeAck = z.infer<typeof subscribeAckSchema>;

const openTimingMsSchema = z.number().int().nonnegative().optional();
const openTimingCountSchema = z.number().int().nonnegative().optional();

/**
 * Desktop session: low-frequency diagnostic timing on first open; only the suspended conversation subscribes to ACK,
 * without entering snapshot, delta, sessions-index or workspace-config.
 */
export const conversationOpenTimingSchema = z
  .object({
    version: z.literal(1),
    hostPrepareMs: openTimingMsSchema,
    providerRegistrySyncMs: openTimingMsSchema,
    taskMetaReadMs: openTimingMsSchema,
    cliRequestMs: openTimingMsSchema,
    cliBootstrapMs: openTimingMsSchema,
    cliSessionRestoreMs: openTimingMsSchema,
    initialFrameEncodeMs: openTimingMsSchema,
    cliProcessState: z.enum(["spawned", "reused"]).optional(),
    sessionRuntimeState: z.enum(["cold", "warm"]).optional(),
    snapshotRowCount: openTimingCountSchema,
  })
  .strict();
export type ConversationOpenTiming = z.infer<typeof conversationOpenTimingSchema>;

const conversationSubscribeAckSchema = subscribeAckSchema.extend({
  openTiming: conversationOpenTimingSchema.optional(),
});
export type ConversationSubscribeAck = z.infer<typeof conversationSubscribeAckSchema>;

// ── Closing (generic closing factory construction, schema topic) ──
export function createTopicFrameSchema<S extends z.ZodTypeAny, D extends z.ZodTypeAny>(
  snapshotSchema: S,
  deltaSchema: D,
) {
  return z.object({
    topic: z.string(),
    // Generation identification, preventing the old flow of mistakes.
    subscriptionId: z.string(),
    // Area Accounting (fromSeq, toSeq]; snapshot ↓ fromSeq fixed to 0.
    fromSeq: z.number(),
    toSeq: z.number(),
    // CLI The clock, for clockOffset The estimate.
    sentAt: timestampSchema,
    payload: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("snapshot"), snapshot: snapshotSchema }),
      z.object({ kind: z.literal("deltas"), deltas: z.array(deltaSchema) }),
    ]),
  });
}

export interface TopicFrame<S, D> {
  topic: string;
  subscriptionId: string;
  fromSeq: number;
  toSeq: number;
  sentAt: Timestamp;
  payload: { kind: "snapshot"; snapshot: S } | { kind: "deltas"; deltas: D[] };
}
type Timestamp = z.infer<typeof timestampSchema>;

// conversation topic The specific schema (Five sets of examples).
// Transmission of external shell/The gold test uses it to do the legally-legitimate test; host The trail is reused.
export const conversationTopicFrameSchema = createTopicFrameSchema(
  conversationSnapshotSchema,
  conversationDeltaSchema,
)
  .superRefine((frame, context) => {
    if (!frame.topic.startsWith("conversation/") || frame.topic.length === "conversation/".length) {
      context.addIssue({ code: "custom", message: "invalid conversation topic", path: ["topic"] });
    }
  });
export type ConversationTopicFrame = z.infer<typeof conversationTopicFrameSchema>;
export const conversationTopicWireFrameSchema = createTopicWireFrameSchema(
  conversationTopicFrameSchema,
).superRefine((wire, context) => {
  if (!wire.topic.startsWith("conversation/") || wire.topic.length === "conversation/".length) {
    context.addIssue({ code: "custom", message: "invalid conversation topic", path: ["topic"] });
  }
});
export type ConversationTopicWireFrame = z.infer<typeof conversationTopicWireFrameSchema>;
export const conversationTopicWireCandidateSchema = topicWireFrameCandidateSchema.superRefine(
  (wire, context) => {
    if (!wire.topic.startsWith("conversation/") || wire.topic.length === "conversation/".length) {
      context.addIssue({ code: "custom", message: "invalid conversation topic", path: ["topic"] });
    }
  },
);
export type ConversationTopicWireCandidate = z.infer<typeof conversationTopicWireCandidateSchema>;

// sessions-index topic The specific schema (Five sets are installered; the side bar lists active data sources).
export const sessionsIndexTopicFrameSchema = createTopicFrameSchema(
  sessionsIndexSnapshotSchema,
  sessionsIndexDeltaSchema,
).superRefine((frame, context) => {
  if (
    !frame.topic.startsWith("sessions-index/") ||
    frame.topic.length === "sessions-index/".length
  ) {
    context.addIssue({ code: "custom", message: "invalid sessions-index topic", path: ["topic"] });
  }
});
export type SessionsIndexTopicFrame = z.infer<typeof sessionsIndexTopicFrameSchema>;
export const sessionsIndexTopicWireFrameSchema = createTopicWireFrameSchema(
  sessionsIndexTopicFrameSchema,
).superRefine((wire, context) => {
  if (!wire.topic.startsWith("sessions-index/") || wire.topic.length === "sessions-index/".length) {
    context.addIssue({ code: "custom", message: "invalid sessions-index topic", path: ["topic"] });
  }
});
export type SessionsIndexTopicWireFrame = z.infer<typeof sessionsIndexTopicWireFrameSchema>;
export const sessionsIndexTopicWireCandidateSchema = topicWireFrameCandidateSchema.superRefine(
  (wire, context) => {
    if (
      !wire.topic.startsWith("sessions-index/") ||
      wire.topic.length === "sessions-index/".length
    ) {
      context.addIssue({
        code: "custom",
        message: "invalid sessions-index topic",
        path: ["topic"],
      });
    }
  },
);
export type SessionsIndexTopicWireCandidate = z.infer<typeof sessionsIndexTopicWireCandidateSchema>;

// workspace-config topic The specific schema (additive Change; Configurate the directory active source of data).
export const workspaceConfigTopicFrameSchema = createTopicFrameSchema(
  workspaceConfigSnapshotSchema,
  workspaceConfigDeltaSchema,
).superRefine((frame, context) => {
  if (
    !frame.topic.startsWith("workspace-config/") ||
    frame.topic.length === "workspace-config/".length
  ) {
    context.addIssue({
      code: "custom",
      message: "invalid workspace-config topic",
      path: ["topic"],
    });
  }
});
export type WorkspaceConfigTopicFrame = z.infer<typeof workspaceConfigTopicFrameSchema>;
export const workspaceConfigTopicWireFrameSchema = createTopicWireFrameSchema(
  workspaceConfigTopicFrameSchema,
).superRefine((wire, context) => {
  if (
    !wire.topic.startsWith("workspace-config/") ||
    wire.topic.length === "workspace-config/".length
  ) {
    context.addIssue({
      code: "custom",
      message: "invalid workspace-config topic",
      path: ["topic"],
    });
  }
});
export type WorkspaceConfigTopicWireFrame = z.infer<typeof workspaceConfigTopicWireFrameSchema>;
export const workspaceConfigTopicWireCandidateSchema = topicWireFrameCandidateSchema.superRefine(
  (wire, context) => {
    if (
      !wire.topic.startsWith("workspace-config/") ||
      wire.topic.length === "workspace-config/".length
    ) {
      context.addIssue({
        code: "custom",
        message: "invalid workspace-config topic",
        path: ["topic"],
      });
    }
  },
);
export type WorkspaceConfigTopicWireCandidate = z.infer<
  typeof workspaceConfigTopicWireCandidateSchema
>;

/** Three Productions topic of public logical / physical the routing. */
export const routedTopicFrameSchema = z.union([
  conversationTopicFrameSchema,
  sessionsIndexTopicFrameSchema,
  workspaceConfigTopicFrameSchema,
]);
export type RoutedTopicFrame = z.infer<typeof routedTopicFrameSchema>;
export const routedTopicWireFrameSchema = z.union([
  conversationTopicWireFrameSchema,
  sessionsIndexTopicWireFrameSchema,
  workspaceConfigTopicWireFrameSchema,
]);
export type RoutedTopicWireFrame = z.infer<typeof routedTopicWireFrameSchema>;
export const routedTopicWireCandidateSchema = z.union([
  conversationTopicWireCandidateSchema,
  sessionsIndexTopicWireCandidateSchema,
  workspaceConfigTopicWireCandidateSchema,
]);
export type RoutedTopicWireCandidate = z.infer<typeof routedTopicWireCandidateSchema>;

// ── v4 RPC The entrance ( host The corner)──
// The existing reuse JSON-RPC (stdio NDJSON / socket), Method of Belt v4/ The prefix consists of the old agreement;
// previous session/* After the method is deleted, here is the only protocol page.
export const V4_METHODS = {
  connectionFlow: "v4/connection/flow",
  controllerSubscribe: "v4/controller/subscribe",
  controllerResync: "v4/controller/resync",
  controllerUnsubscribe: "v4/controller/unsubscribe",
  conversationSubscribe: "v4/conversation/subscribe",
  conversationResync: "v4/conversation/resync",
  conversationUnsubscribe: "v4/conversation/unsubscribe",
  // The page query (rows/range): Read-only, non-state, time-consuming re-entry security.
  conversationRowsRange: "v4/conversation/rowsRange",
  // The current effective branch end ExitPlanMode directory;read-only, non-state, time-consuming re-entry security.
  conversationPlans: "v4/conversation/plans",
  conversationFileChanges: "v4/conversation/fileChanges",
  backgroundBashOutput: "v4/conversation/backgroundBashOutput",
  conversationFileRewindPreview: "v4/conversation/fileRewindPreview",
  // Checkpoint tree (specs/checkpoints.md): read-only, stateless, safe to resend after a timeout.
  conversationCheckpoints: "v4/conversation/checkpoints",
  conversationCheckpointRestorePreview: "v4/conversation/checkpointRestorePreview",
  // Row 3408: file state at a checkpoint (specs/trajectory-time-travel-row3408.md); read-only.
  conversationCheckpointFileState: "v4/conversation/checkpointFileState",
  // workflow run paginated event log for the details-page audit view: read-only, stateless, and safe to resend after timeout.
  // New methods of natural steering safety — the old desk doesn’t call it
  // at all.
  conversationWorkflowRunEvents: "v4/conversation/workflowRunEvents",
  conversationWorkflowRuns: "v4/conversation/workflowRuns",
  conversationRepairReceipts: "v4/conversation/repairReceipts",
  conversationRepairBoundary: "v4/conversation/repairBoundary",
  // workflow run The user’s face product.Three members:
  // read-only, non-state, overtime security; schema in workflow-artifacts.ts (There is a word disagreement).
  //   Artifacts    Product List (Cold Recovery and Central Details) durable to read)
  //   ArtifactData Posts on the page of the prefix ( cursor = journal sequence)
  //   ArtifactRead The content of the product,≤ 512 KiB One piece, shape by letter attachmentRead
  conversationWorkflowRunArtifacts: "v4/conversation/workflowRunArtifacts",
  conversationWorkflowRunArtifactData: "v4/conversation/workflowRunArtifactData",
  conversationWorkflowRunArtifactRead: "v4/conversation/workflowRunArtifactRead",
  // workflow run Workspace transcript. Two of the people,
  // according to the product ①/③ The dissolution: Workspace It is a light list (not with the original text), NodeResult It is a node with a line line.
  conversationWorkflowRunWorkspace: "v4/conversation/workflowRunWorkspace",
  conversationWorkflowRunNodeResult: "v4/conversation/workflowRunNodeResult",
  // usage query (Models with rows/range: Queer, read-only, non-state, timed-out secure.
  // usage The facts are CLI of session The ( model_usage/turn_usage aggregate), host No copies on the side,
  // So it is gathered v4 query and not host The old word; old word usage/stats, session/usage Consumption is zero.
  usageStats: "v4/usage/stats",
  conversationUsage: "v4/conversation/usage",
  // Attachment transaction: do not full-data RPC. each of chunk of decoded bytes <=512KiB,
  // renderer->host Channel and host->CLI NDJSON All must be defeated request Proof of <=1MiB.
  attachmentBegin: "v4/attachment/begin",
  attachmentChunk: "v4/attachment/chunk",
  attachmentCommit: "v4/attachment/commit",
  attachmentAbort: "v4/attachment/abort",
  // Sended image preview: read-only, press session row Authorized, the response remains 512KiB part of the.
  attachmentRead: "v4/attachment/read",
  // Share to read userInput Appendix: Permited text/plain and other non-media types, still according to row/index Authorized and split back.
  conversationAttachmentRead: "v4/conversation/attachmentRead",
  // Share Pre-examination userInput Additional data: only do row/index Authorized and stat, Not read the full document.
  conversationAttachmentStat: "v4/conversation/attachmentStat",
  // Desktop local Video sent: Only returning through the same row/index Authorized local broadcasting sources.
  attachmentPreviewSource: "v4/attachment/previewSource",
  commandsQuery: "v4/commands/query",
  command: "v4/command",
} as const;
export type V4Method = (typeof V4_METHODS)[keyof typeof V4_METHODS];

/** Limited output queries authorized by the task, do not accept any arbitrary route or expanding reading budget by the caller. */
export const v4BackgroundBashOutputParamsSchema = z.strictObject({
  sessionId: z.string().min(1),
  workId: z.string().min(1),
});
export type V4BackgroundBashOutputParams = z.infer<typeof v4BackgroundBashOutputParamsSchema>;

export const v4ConnectionFlowStateSchema = z.enum(["saturated", "drained", "closed"]);
export type V4ConnectionFlowState = z.infer<typeof v4ConnectionFlowStateSchema>;

export const v4ConnectionFlowParamsSchema = z
  .object({
    connectionId: z.string().min(1),
    state: v4ConnectionFlowStateSchema,
  })
  .strict();
export type V4ConnectionFlowParams = z.infer<typeof v4ConnectionFlowParamsSchema>;

export const v4ConnectionFlowResultSchema = z.object({}).strict();

export const V4_NOTIFICATIONS = {
  // The following ( snapshot / deltas), params = ConversationTopicFrame.
  conversationFrame: "v4/conversation/frame",
  // Only the current process live ToolCallResult History; History and replayable The link cannot be supplemented.
  cuaPermissionObservation: "v4/cua/permission-observation",
} as const;

/** 3.3.6 SSH The historical mission is attested and sessions-index Cold seeds share the same border window. */
export const MAX_LEGACY_TASK_IDS_PER_SUBSCRIBE = 200;

// subscribe request = General SubscribeParams + connectionId (Replacement by Replacement
// (connectionId, topic) to judge; stdio The Single Pipe Scene host Assigned to each downstream client).
export const v4ConversationSubscribeParamsSchema = subscribeParamsSchema.extend({
  connectionId: z.string(),
  clientMode: z.enum(["desktop-continuous", "web-remote-replayable"]),
  // Currently reliable attachment of workspace; cold resume Use it to restore identity live not to consume.
  workspace: orvletWorkspaceRefSchema.optional(),
  /** host From the present remote workspace of tasks-index Precision reading of old tasks allowlist. */
  legacyTaskIds: z.array(z.string().min(1)).max(MAX_LEGACY_TASK_IDS_PER_SUBSCRIBE).optional(),
  // Only for host→CLI cold resume of use; live conversation Not to consume hint.
  resumeThoughtLevel: z.string().trim().min(1).optional(),
});
export type V4ConversationSubscribeParams = z.infer<typeof v4ConversationSubscribeParamsSchema>;

// Public subscribe response Strictly containing ACK. initial snapshot/resume by server of
// request-scoped post-response outbox in response line After that as owned notification to issue.
export const v4ConversationSubscribeResultSchema = z
  .object({
    ack: conversationSubscribeAckSchema,
  })
  .strict();
export type V4ConversationSubscribeResult = z.infer<typeof v4ConversationSubscribeResultSchema>;

// sessions-index and conversation Sharing the same subscribe RPC; Public response The same ACK-only.
export const v4SessionsIndexSubscribeResultSchema = z
  .object({
    ack: subscribeAckSchema,
  })
  .strict();
export type V4SessionsIndexSubscribeResult = z.infer<typeof v4SessionsIndexSubscribeResultSchema>;

// workspace-config Only back ACK; initial frame Go the same post-response notification The time order.
export const v4WorkspaceConfigSubscribeResultSchema = z
  .object({
    ack: subscribeAckSchema,
  })
  .strict();
export type V4WorkspaceConfigSubscribeResult = z.infer<
  typeof v4WorkspaceConfigSubscribeResultSchema
>;

// Active subscribers same-sub to recover. topic/connection/profile must be by host owned registry
// Counter-check, client can only state the water level and whether it is mandatory snapshot.
export const conversationResyncParamsSchema = z
  .object({
    subscriptionId: z.string().trim().min(1).max(1024),
    base: z
      .object({
        logEpoch: z.string().trim().min(1).max(1024),
        seq: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    forceSnapshot: z.boolean().optional(),
  })
  .strict();
export type ConversationResyncParams = z.infer<typeof conversationResyncParamsSchema>;

// CLI-facing The form: topic/connectionId Only by connection facade from owned registry to inject.
export const v4ConversationResyncParamsSchema = conversationResyncParamsSchema
  .extend({
    topic: z.string().trim().min(1).max(2048),
    connectionId: z.string().trim().min(1).max(1024),
  })
  .strict();
export type V4ConversationResyncParams = z.infer<typeof v4ConversationResyncParamsSchema>;

export const v4ConversationResyncResultSchema = z
  .object({
    ack: subscribeAckSchema,
  })
  .strict();
export type V4ConversationResyncResult = z.infer<typeof v4ConversationResyncResultSchema>;

export const v4ConversationUnsubscribeParamsSchema = z
  .object({
    topic: z.string().trim().min(1).max(2048),
    subscriptionId: z.string().trim().min(1).max(1024),
    connectionId: z.string().trim().min(1).max(1024),
  })
  .strict();
export type V4ConversationUnsubscribeParams = z.infer<typeof v4ConversationUnsubscribeParamsSchema>;

// ── rows/range (The page of the signing, loadOlder)──
// none index The word: full order = rowId ascending;client rowId Key controls of merger.
export const v4ConversationRowsRangeParamsSchema = z.object({
  sessionId: z.string(),
  sharePage: z.object({ cursor: taskShareCursorSchema.optional() }).strict().optional(),
  /** Host attachment injects this trusted value; renderer callers omit it. */
  clientMode: z.enum(["desktop-continuous", "web-remote-replayable"]).optional(),
  // take rowId < beforeRowId The absence; the absence of = From the current back to the front.
  beforeRowId: z.number().optional(),
  limit: z.number().min(1).max(PROTOCOL_V4_LIMITS.rowsRangeMaxLimit),
});
export type V4ConversationRowsRangeParams = z.infer<typeof v4ConversationRowsRangeParamsSchema>;

export const v4ConversationRowsRangeResultSchema = z.object({
  // rowId The order.
  rows: z.array(conversationRowSchema),
  sharePage: taskShareSnapshotSchema.optional(),
  shareAttachmentTargets: z.array(z.object({ id: z.string().max(40), ref: z.string().max(2048), target: conversationRowTargetSchema, attachmentIndex: z.number().int().nonnegative() }).strict()).max(20).optional(),
  // Water level when service is valued/The age; and fileChanges Wait for read-only query sharing to avoid crossing revision Release the data.
  atSeq: z.number(),
  atRevision: z.number().int().nonnegative(),
  atLogEpoch: z.string(),
  // beforeRowId There is a way earlier.
  hasMore: z.boolean(),
});
export type V4ConversationRowsRangeResult = z.infer<typeof v4ConversationRowsRangeResultSchema>;

// ── conversation plans directory ──
// The catalogue comes from CLI Complete Effective projection, cannot be used renderer There are boundaries tail window and guidance.
export const v4ConversationPlansParamsSchema = z
  .object({
    sessionId: z.string().min(1),
  })
  .strict();
export type V4ConversationPlansParams = z.infer<typeof v4ConversationPlansParamsSchema>;

export const v4ConversationPlansResultSchema = z
  .object({
    // The current effective branch end ExitPlanMode, rowId Updated priority (the latest priority)
    plans: z.array(toolCallRowSchema),
    atSeq: z.number().int().nonnegative(),
    atLogEpoch: z.string().min(1),
  })
  .strict();
export type V4ConversationPlansResult = z.infer<typeof v4ConversationPlansResultSchema>;

const readonlyDiffHunkSchema = z
  .object({
    oldStart: z.number(),
    oldLines: z.number(),
    newStart: z.number(),
    newLines: z.number(),
    lines: z.array(z.string()),
  })
  .strict();

export const v4ConversationFileChangesParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    target: conversationRowTargetSchema,
    baseRevision: z.number().int().nonnegative(),
    baseLogEpoch: z.string().trim().min(1),
  })
  .strict();
export type V4ConversationFileChangesParams = z.infer<typeof v4ConversationFileChangesParamsSchema>;

export const v4ConversationFileChangesResultSchema = z
  .object({
    files: z.number().int().nonnegative(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    state: z.enum(["active", "reverted"]).optional(),
    shell: z.enum(["tracked", "unavailable"]).optional(),
    items: z.array(
      z
        .object({
          path: z.string().min(1),
          additions: z.number().int().nonnegative(),
          deletions: z.number().int().nonnegative(),
          writeCount: z.number().int().nonnegative(),
          toolNames: z.array(z.string()),
          origin: z.literal("shell").optional(),
          patches: z.array(readonlyDiffHunkSchema),
        })
        .strict(),
    ),
  })
  .strict();
export type V4ConversationFileChangesResult = z.infer<typeof v4ConversationFileChangesResultSchema>;

// ── Workflow Run Event Journal ──
// Read-only query method similar to rows/range and plans: stateless, idempotent, and timeout-safe.
// cursor = journal sequence (incremented unit in appendEvent, reported in workflowRuns[].lastEventSequence).
// Intentionally not a v4 command: command ACKs return closed state mutations with baseRevisions,
// whereas read queries belong in query request/response flows.
export const v4ConversationWorkflowRunEventsParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    runId: z.string().min(1),
    /** Only take sequence Strictly greater than the value of the event; the lack of money is taken from the beginning. */
    afterSequence: z.number().int().nonnegative().optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict();
export type V4ConversationWorkflowRunEventsParams = z.infer<
  typeof v4ConversationWorkflowRunEventsParamsSchema
>;

export const v4ConversationWorkflowRunEventsResultSchema = z
  .object({
    events: z.array(
      z
        .object({
          sequence: z.number().int().nonnegative(),
          type: z.string().min(1).max(64),
          // The load is already CLI by side boundDynamicWorkflowRunEventPayload The same sequence (the same sequence)
          // also feed workflowRuns Here is no longer repeated the form of the event of the engine: the reading end is interpreted by type.
          payload: z.record(z.string(), z.unknown()),
          truncated: z.boolean().optional(),
        })
        .strict(),
    ),
    /** This page is full limit There are even events behind. */
    hasMore: z.boolean(),
  })
  .strict();
// **I didn’t mean to `atSeq` / `atLogEpoch`**, Despite the family rows/range and plans All with them.
//
// The two fields are in the family**Old reading protection**: They read is conversation projection, while projection of
// `rowId` Only in one log epoch Internal significance (rebuilding) / fork / rewind It will be re-numbered), so the reading contract is
// "atLogEpoch ≠ store current epoch → The whole result was abandoned".
//
// this query Reading is **journal**(`dwf_event`), It and conversation log No matter, and cursor It never fails:
// journal of JournalStorePort Contract requirements sequence Only adding,
// by trans resume Since there is a maximum value continued, neither re-set nor re-use, there is no number of items that does not change
// `(runId, sequence)` cursor always effective — no one "chen old" can be
// protected.
//
// And more importantly, bring it `atLogEpoch` not harmful comparison. according to the family’s reading end agreement, once with run It is absolutely irrelevant
// session rewind (epoch This will make the details of the page**Legally** journal The whole page is lost. it is better to have less of a field,
// Not to carry a field that cannot be defined here in the correct terms.
export type V4ConversationWorkflowRunEventsResult = z.infer<
  typeof v4ConversationWorkflowRunEventsResultSchema
>;

// ── dwf run The summit ──
// journal-backed post-restart discovery interface:`workflowRuns` The project is memory-only (Cold combinations are classified,
// Opening after reboot — the tool card join and resume the button is
// available only from dwf_run the return. and
// workflowRunEvents Same family (read-only, in a state, overtime, safe), no v4 command,
// Not also carry atSeq/atLogEpoch (read journal, and conversation log No matter, see one query of the argument).
// The new method is naturally sliding safety: the old desktop will never call it.
export const v4ConversationWorkflowRunsParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    /** Return to the limit of the number; the lack of districts and the shelter CLI The side (the face has a border, no border shrinking). */
    limit: z.number().int().positive().max(64).optional(),
  })
  .strict();
export type V4ConversationWorkflowRunsParams = z.infer<
  typeof v4ConversationWorkflowRunsParamsSchema
>;

export const v4ConversationWorkflowRunSummarySchema = z
  .object({
    runId: z.string().min(1),
    /** Started run of CreateWorkflow The tool calls id (The tool card → Detailed page/Resume The link key; old run The absence. */
    toolCallId: z.string().min(1).optional(),
    /**
     * Showing the label, the server read (`name` → The script first → runId). optional It is safe:
     * old CLI don’t put this key, read the side back runId — less one label
     * is degraded, not a mistake.
     * The upper and derivative side 80 The number of characters remains twice the remaining amount (users) `name` Not subject to the border limit).
     */
    label: z.string().min(1).max(160).optional(),
    /** Last updated time ( epoch in a second, journal of `dwf_run.time_updated`). The absence does not show time. */
    updatedAt: z.number().int().nonnegative().optional(),
    // and workflowRuns Projects the same five-value vocabulary;
    // This application is used independently schema, Added query status does not change the status key on the projection side.
    status: z.enum(["completed", "errored", "pending", "running", "stopped"]),
    /** stopReason shared with workflow observation when status === "stopped". */
    stopReason: z.enum(WORKFLOW_RUN_STOP_REASONS).optional(),
    // lineage: modified out run With the front,
    // being replaced run Take the back (only follow) `stopReason: "superseded"`). The two optional: old CLI not to.
    resumedFrom: z.string().min(1).optional(),
    supersededBy: z.string().min(1).optional(),
    /** errored / stopped(provider|interrupted) Structural failure code (`ProviderStop` / `Interrupted` …). */
    failureCode: z.string().min(1).max(64).optional(),
    failureMessage: z.string().max(2048).optional(),
    /** Is it possible to recover. CLI by resume the same word of the door is
     * good — UI and they will not be able to do anything (there are two words). */
    resumable: z.boolean(),
  })
  .strict();
export type V4ConversationWorkflowRunSummary = z.infer<
  typeof v4ConversationWorkflowRunSummarySchema
>;

export const v4ConversationWorkflowRunsResultSchema = z
  .object({
    /** Recently updated before (arranged in the storage layer). */
    runs: z.array(v4ConversationWorkflowRunSummarySchema),
  })
  .strict();
export type V4ConversationWorkflowRunsResult = z.infer<
  typeof v4ConversationWorkflowRunsResultSchema
>;

export const v4ConversationFileRewindPreviewParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    target: conversationRowTargetSchema,
    baseRevision: z.number().int().nonnegative(),
    baseLogEpoch: z.string().trim().min(1),
  })
  .strict();
export type V4ConversationFileRewindPreviewParams = z.infer<
  typeof v4ConversationFileRewindPreviewParamsSchema
>;

const v4WorkspaceFileRewindSafeFileSchema = z
  .object({
    action: z.enum(["restore", "delete"]),
    operationCount: z.number().int().nonnegative(),
    path: z.string().min(1),
    toolNames: z.array(z.string()),
  })
  .strict();

const v4WorkspaceFileRewindUnsafeFileSchema = z
  .object({
    currentHash: z.string().optional(),
    expectedHash: z.string().optional(),
    message: z.string().optional(),
    operationCount: z.number().int().nonnegative(),
    path: z.string().min(1),
    reason: z.enum([
      "checkpoint_missing",
      "checkpoint_unreadable",
      "external_modified",
      "file_read_failed",
      "unsupported_checkpoint",
    ]),
    toolNames: z.array(z.string()),
  })
  .strict();

const v4WorkspaceFileRewindIgnoredFileSchema = z
  .object({
    operationCount: z.number().int().nonnegative(),
    path: z.string().min(1),
    reason: z.literal("bash_ignored"),
    toolNames: z.array(z.string()),
  })
  .strict();

export const v4ConversationFileRewindPreviewResultSchema = z
  .object({
    canApply: z.boolean(),
    ignoredFiles: z.array(v4WorkspaceFileRewindIgnoredFileSchema),
    safeFiles: z.array(v4WorkspaceFileRewindSafeFileSchema),
    unsafeFiles: z.array(v4WorkspaceFileRewindUnsafeFileSchema),
  })
  .strict();
export type V4ConversationFileRewindPreviewResult = z.infer<
  typeof v4ConversationFileRewindPreviewResultSchema
>;

// ── usage query──
// app Grade of combination: range/timeZone Participate in the old usage/stats In the same way as in the same way,
// Results = AppUsageSnapshot (Forms are neutral modules usage-stats.ts, Not matched with the old dictionary document).
export const v4UsageStatsParamsSchema = z
  .object({
    range: z.enum(APP_USAGE_RANGES),
    timeZone: z.string().optional(),
  })
  .strict();
export type V4UsageStatsParams = z.infer<typeof v4UsageStatsParamsSchema>;
export const v4UsageStatsResultSchema = appUsageSnapshotSchema;
export type V4UsageStatsResult = z.infer<typeof v4UsageStatsResultSchema>;

// Session Level token The old (Old) session/usage of v4 Namespace drop: Session is the first-class concept of the agreement
// task is UI The concept of projection does not enter the protocol dictionary.) fields and old result The same, old schema Death with the word.
export const v4ConversationUsageParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    // `/session` (specs/model-cost-and-budgets.md): also count messages and report the storage path.
    sessionDetails: z.boolean().optional(),
  })
  .strict();
export type V4ConversationUsageParams = z.infer<typeof v4ConversationUsageParamsSchema>;
export const v4ConversationUsageResultSchema = z
  .object({
    sessionId: z.string().min(1),
    totalTokens: z.number().int().nonnegative(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    reasoningTokens: z.number().int().nonnegative(),
    cacheCreationTokens: z.number().int().nonnegative(),
    cacheReadTokens: z.number().int().nonnegative(),
    modelRequestCount: z.number().int().nonnegative(),
    modelErrorCount: z.number().int().nonnegative(),
    inputBaselineBySource: z.record(z.string(), z.number().int().nonnegative()),
    cacheMisses: z.array(promptCacheMissUsageSchema).max(PROMPT_CACHE_MISS_LIMIT).optional(),
    cacheMissesTruncated: z.boolean().optional(),
    // Per serving model with priced cost (specs/model-cost-and-budgets.md); older CLIs omit it.
    models: z
      .array(
        z
          .object({
            providerId: z.string(),
            modelId: z.string(),
            requestCount: z.number().int().nonnegative(),
            inputTokens: z.number().int().nonnegative(),
            cacheReadTokens: z.number().int().nonnegative(),
            outputTokens: z.number().int().nonnegative(),
            costUsd: z.number().nonnegative().nullable(),
            unpricedTokens: z.number().int().nonnegative(),
            // Models the server reported it served (`/session`, "Served model"); older CLIs omit it.
            servedModelIds: z.array(z.string().min(1).max(200)).max(4).optional(),
          })
          .strict(),
      )
      .optional(),
    // Per agent: the task and its subagents / workflow actors at any depth
    // (specs/model-cost-and-budgets.md, "Per agent"); older CLIs omit it.
    agents: z
      .array(
        z
          .object({
            sessionId: z.string(),
            parentSessionId: z.string().nullable(),
            depth: z.number().int().nonnegative(),
            agentType: z.string(),
            requestCount: z.number().int().nonnegative(),
            inputTokens: z.number().int().nonnegative(),
            cacheReadTokens: z.number().int().nonnegative(),
            outputTokens: z.number().int().nonnegative(),
            costUsd: z.number().nonnegative().nullable(),
            unpricedTokens: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .optional(),
    // Per AI used by the task, children included, and the task budget (row 3231); older CLIs omit it.
    ai: orvletTaskAiUsageSchema.optional(),
    // Stored user prompts and assistant replies (`/session`, specs/model-cost-and-budgets.md);
    // older CLIs omit it.
    messageCounts: z
      .object({
        user: z.number().int().nonnegative(),
        assistant: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    // The agent database file holding the session (`/session`); older CLIs omit it.
    storagePath: z.string().min(1).optional(),
  })
  .strict();
export type V4ConversationUsageResult = z.infer<typeof v4ConversationUsageResultSchema>;

// ── Additional activities ──
// UI The high level is still available put(input)->ref; This one full-data schema Only described renderer Internal calls are never done
// production RPC method. wire Only to use begin/chunk/commit/abort.
export const v4AttachmentPutParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    fileName: z.string().min(1),
    mime: z.string().min(1),
    // base64 (not carrying data: The number of bytes after decoding ≤ PROTOCOL_V4_LIMITS.attachmentMaxBytes.
    dataBase64: z.string().min(1),
  })
  .strict();
export type V4AttachmentPutParams = z.infer<typeof v4AttachmentPutParamsSchema>;
export const v4AttachmentPutResultSchema = z.object({
  ref: z.string().min(1),
});
export type V4AttachmentPutResult = z.infer<typeof v4AttachmentPutResultSchema>;

const v4AttachmentUploadIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const v4AttachmentChecksumSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);

export const v4AttachmentBeginParamsSchema = z
  .object({
    connectionId: z.string().min(1),
    uploadId: v4AttachmentUploadIdSchema,
    sessionId: z.string().min(1),
    fileName: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^\0\r\n]+$/),
    mime: z
      .string()
      .min(3)
      .max(255)
      .regex(/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/),
    totalBytes: z.number().int().min(0).max(PROTOCOL_V4_LIMITS.attachmentMaxBytes),
    totalChunks: z.number().int().min(0).max(PROTOCOL_V4_LIMITS.attachmentUploadMaxChunks),
    checksum: v4AttachmentChecksumSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.totalBytes === 0) !== (value.totalChunks === 0)) {
      context.addIssue({
        code: "custom",
        message: "zero-byte upload must declare zero chunks",
        path: ["totalChunks"],
      });
    }
  });
export type V4AttachmentBeginParams = z.infer<typeof v4AttachmentBeginParamsSchema>;

export const v4AttachmentBeginResultSchema = z.discriminatedUnion("state", [
  z
    .object({
      uploadId: v4AttachmentUploadIdSchema,
      state: z.literal("staging"),
      nextChunkIndex: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      uploadId: v4AttachmentUploadIdSchema,
      state: z.literal("committed"),
      nextChunkIndex: z.number().int().nonnegative(),
      ref: z.string().min(1),
    })
    .strict(),
]);
export type V4AttachmentBeginResult = z.infer<typeof v4AttachmentBeginResultSchema>;

function decodedBase64ByteLength(value: string): number | null {
  if (value.length === 0) return 0;
  if (value.length % 4 !== 0) return null;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const contentLength = value.length - padding;
  for (let index = 0; index < contentLength; index += 1) {
    const code = value.charCodeAt(index);
    const valid =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 ||
      code === 47;
    if (!valid) return null;
  }
  for (let index = contentLength; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 61) return null;
  }
  return (value.length / 4) * 3 - padding;
}

export const v4AttachmentChunkParamsSchema = z
  .object({
    connectionId: z.string().min(1),
    uploadId: v4AttachmentUploadIdSchema,
    sessionId: z.string().min(1),
    chunkIndex: z.number().int().nonnegative(),
    dataBase64: z.string(),
  })
  .strict()
  .superRefine((value, context) => {
    const decodedBytes = decodedBase64ByteLength(value.dataBase64);
    if (decodedBytes === null) {
      context.addIssue({ code: "custom", message: "invalid base64", path: ["dataBase64"] });
      return;
    }
    if (decodedBytes > PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes) {
      context.addIssue({
        code: "too_big",
        maximum: PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes,
        origin: "string",
        inclusive: true,
        message: "attachment chunk exceeds decoded byte limit",
        path: ["dataBase64"],
      });
    }
  });
export type V4AttachmentChunkParams = z.infer<typeof v4AttachmentChunkParamsSchema>;

export const v4AttachmentChunkResultSchema = z
  .object({
    uploadId: v4AttachmentUploadIdSchema,
    nextChunkIndex: z.number().int().nonnegative(),
  })
  .strict();
export type V4AttachmentChunkResult = z.infer<typeof v4AttachmentChunkResultSchema>;

const v4AttachmentTerminalParamsSchema = z
  .object({
    connectionId: z.string().min(1),
    uploadId: v4AttachmentUploadIdSchema,
    sessionId: z.string().min(1),
  })
  .strict();
export const v4AttachmentCommitParamsSchema = v4AttachmentTerminalParamsSchema;
export type V4AttachmentCommitParams = z.infer<typeof v4AttachmentCommitParamsSchema>;
export const v4AttachmentCommitResultSchema = v4AttachmentPutResultSchema.strict();
export type V4AttachmentCommitResult = z.infer<typeof v4AttachmentCommitResultSchema>;
export const v4AttachmentAbortParamsSchema = v4AttachmentTerminalParamsSchema;
export type V4AttachmentAbortParams = z.infer<typeof v4AttachmentAbortParamsSchema>;
export const v4AttachmentAbortResultSchema = z.object({}).strict();

/** has been sent image/video/PDF Preview query; ref must be by CLI to the present session projection again authorized. */
export const v4AttachmentReadParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    ref: z.string().min(1),
    // New renderer with stability row Identity + The attachment sequence number eliminates the same pathway cross-roads differences; both must appear in contrast.
    target: conversationRowTargetSchema.optional(),
    attachmentIndex: z.number().int().nonnegative().optional(),
    offset: z.number().int().nonnegative(),
    limit: z.number().int().positive().max(PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes),
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.target === undefined) === (value.attachmentIndex === undefined)) return;
    context.addIssue({
      code: "custom",
      message: "target and attachmentIndex must be provided together",
      path: value.target === undefined ? ["target"] : ["attachmentIndex"],
    });
  });
export type V4AttachmentReadParams = z.infer<typeof v4AttachmentReadParamsSchema>;

/** Desktop local Video has been sent source query; Distance and Web must return chunked. PDF Always go chunked. */
export const v4AttachmentPreviewSourceParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    ref: z.string().min(1),
    target: conversationRowTargetSchema.optional(),
    attachmentIndex: z.number().int().nonnegative().optional(),
    clientMode: z.enum(["desktop-continuous", "web-remote-replayable"]),
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.target === undefined) === (value.attachmentIndex === undefined)) return;
    context.addIssue({
      code: "custom",
      message: "target and attachmentIndex must be provided together",
      path: value.target === undefined ? ["target"] : ["attachmentIndex"],
    });
  });
export type V4AttachmentPreviewSourceParams = z.infer<typeof v4AttachmentPreviewSourceParamsSchema>;

export const v4AttachmentPreviewSourceResultSchema = z.union([
  z
    .object({
      kind: z.literal("local_path"),
      path: z.string().min(1),
      mediaType: z.string().refine((value) => value.startsWith("video/"), {
        message: "local attachment preview only supports video media types",
      }),
    })
    .strict(),
  z.object({ kind: z.literal("chunked") }).strict(),
]);
export type V4AttachmentPreviewSourceResult = z.infer<typeof v4AttachmentPreviewSourceResultSchema>;

export const v4AttachmentReadResultSchema = z
  .object({
    dataBase64: z.string(),
    mediaType: z
      .string()
      .refine(
        (value) => attachmentPreviewKind(value) !== undefined,
        "attachment preview only supports images, videos, PDFs, audio and text documents",
      ),
    totalBytes: z.number().int().nonnegative().max(PROTOCOL_V4_LIMITS.attachmentPreviewMaxBytes),
    nextOffset: z.number().int().positive().nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.mediaType.startsWith("image/") &&
      value.totalBytes > PROTOCOL_V4_LIMITS.attachmentMaxBytes
    ) {
      context.addIssue({
        code: "too_big",
        maximum: PROTOCOL_V4_LIMITS.attachmentMaxBytes,
        origin: "number",
        inclusive: true,
        message: "image preview exceeds total byte limit",
        path: ["totalBytes"],
      });
    }
    const decodedBytes = decodedBase64ByteLength(value.dataBase64);
    if (decodedBytes === null) {
      context.addIssue({ code: "custom", message: "invalid base64", path: ["dataBase64"] });
      return;
    }
    if (decodedBytes > PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes) {
      context.addIssue({
        code: "too_big",
        maximum: PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes,
        origin: "string",
        inclusive: true,
        message: "attachment read chunk exceeds decoded byte limit",
        path: ["dataBase64"],
      });
    }
    if (value.nextOffset !== null && value.nextOffset > value.totalBytes) {
      context.addIssue({
        code: "custom",
        message: "nextOffset exceeds totalBytes",
        path: ["nextOffset"],
      });
    }
  });
export type V4AttachmentReadResult = z.infer<typeof v4AttachmentReadResultSchema>;

/** Share Read the user entering the attachment, allowing arbitrary authorized MIME, Not changing the media outlook read The meaning. */
export const v4ConversationAttachmentReadParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    readOnlyShare: z.boolean().optional(),
    binding: z.string().max(512).optional(),
    ref: z.string().min(1),
    target: conversationRowTargetSchema,
    attachmentIndex: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    limit: z.number().int().positive().max(PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes),
  })
  .strict();
export type V4ConversationAttachmentReadParams = z.infer<
  typeof v4ConversationAttachmentReadParamsSchema
>;

export const v4ConversationAttachmentReadResultSchema = z
  .object({
    dataBase64: z.string().max(Math.ceil(PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes / 3) * 4),
    binding: z.string().max(512).optional(),
    mediaType: z.string().min(1),
    totalBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    nextOffset: z.number().int().positive().nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    const decodedBytes = decodedBase64ByteLength(value.dataBase64);
    if (decodedBytes === null) {
      context.addIssue({ code: "custom", message: "invalid base64", path: ["dataBase64"] });
      return;
    }
    if (decodedBytes > PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes) {
      context.addIssue({
        code: "too_big",
        maximum: PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes,
        origin: "string",
        inclusive: true,
        message: "attachment read chunk exceeds decoded byte limit",
        path: ["dataBase64"],
      });
    }
    if (value.nextOffset !== null && value.nextOffset > value.totalBytes) {
      context.addIssue({
        code: "custom",
        message: "nextOffset exceeds totalBytes",
        path: ["nextOffset"],
      });
    }
  });
export type V4ConversationAttachmentReadResult = z.infer<
  typeof v4ConversationAttachmentReadResultSchema
>;

/** Share Choose the stage metadata-only Additional inspection. */
export const v4ConversationAttachmentStatParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    ref: z.string().min(1),
    target: conversationRowTargetSchema,
    attachmentIndex: z.number().int().nonnegative(),
  })
  .strict();
export type V4ConversationAttachmentStatParams = z.infer<
  typeof v4ConversationAttachmentStatParamsSchema
>;

export const v4ConversationAttachmentStatResultSchema = z
  .object({
    mediaType: z.string().min(1),
    // stat is metadata-only Detection, must be able to express the real size of the transmitted upper limit, otherwise
    // "The known capacity excess cannot be displayed as a blockage in the selection stage (see attachmentStatMaxBytes The note).
    totalBytes: z.number().int().nonnegative().max(PROTOCOL_V4_LIMITS.attachmentStatMaxBytes),
    mtimeMs: z.number().finite().optional(),
  })
  .strict();
export type V4ConversationAttachmentStatResult = z.infer<
  typeof v4ConversationAttachmentStatResultSchema
>;

/** conversation topic key Construction ( and parseConversationTopic for the couple). */
export function conversationTopic(sessionId: string): string {
  return `conversation/${sessionId}`;
}

/** conversation topic key The analysis ("conversation/<sessionId>"). */
export function parseConversationTopic(topic: string): string | null {
  if (!topic.startsWith("conversation/")) return null;
  const sessionId = topic.slice("conversation/".length);
  return sessionId.length > 0 ? sessionId : null;
}
