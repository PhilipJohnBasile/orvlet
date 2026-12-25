// Runtime-validated messages for remote control (specs/remote-control.md): what a window's
// renderer reports to Main for paired devices, the actions Main relays back to that renderer, and
// the state the Settings page reads. Main relays; it never owns task state.
import { z } from "zod";
import { peerReadOnlyThreadSummarySchema, PEER_READONLY_THREADS_MAX } from "./peer-environments-wave2c.js";
import type { RemoteArtifactShareView } from "./remoteControlArtifacts.js";
import {
  remoteApprovalCategorySchema,
  remoteChildThreadMetaSchema,
  remoteQuestionKindSchema,
  remoteStructuredAnswersSchema,
  remoteStructuredQuestionSchema,
  REMOTE_CONTROL_MAX_STRUCTURED_QUESTIONS,
} from "./remoteControlCardSchemas.js";
import { REMOTE_CONTROL_MAX_DEVICE_NAME_CHARS } from "./remoteControlHelpers.js";
export * from "./remoteControlCardSchemas.js";
export {
  deriveRemoteDeviceName,
  normalizeRemoteDeviceName,
  REMOTE_CONTROL_MAX_DEVICE_NAME_CHARS,
  remoteStartTargetProblem,
  sameRemoteStartTarget,
} from "./remoteControlHelpers.js";

export const REMOTE_CONTROL_DEFAULT_PORT = 47_831;
export const REMOTE_CONTROL_MAX_TASKS = 200;
export const REMOTE_CONTROL_MAX_ROWS = 80;
export const REMOTE_CONTROL_MAX_TEXT_CHARS = 8_000;
export const REMOTE_CONTROL_MAX_TITLE_CHARS = 200;
export const REMOTE_CONTROL_MAX_SUBJECT_CHARS = 300;
export const REMOTE_CONTROL_MAX_REPLY_CHARS = 4_000;
export const REMOTE_CONTROL_MAX_PROMPT_CHARS = 4_000;
export const REMOTE_CONTROL_MAX_START_PROJECTS = 50;
export const REMOTE_CONTROL_MAX_MODELS = 200;
export const REMOTE_CONTROL_MAX_WORKSPACE_CHARS = 4_096;

const idSchema = z.string().min(1).max(512);
const shortText = (max: number) => z.string().max(max);

export const remoteTaskStatusSchema = z.enum([
  "approval",
  "question",
  "running",
  "failed",
  "stopped",
  "done",
]);
export type RemoteTaskStatus = z.infer<typeof remoteTaskStatusSchema>;

/** One task in the list a paired device sees. */
export const remoteTaskSummarySchema = z
  .object({
    taskId: idSchema,
    title: shortText(REMOTE_CONTROL_MAX_TITLE_CHARS),
    project: shortText(REMOTE_CONTROL_MAX_TITLE_CHARS),
    remote: z.boolean(),
    status: remoteTaskStatusSchema,
    since: z.number().int().nonnegative(),
    model: shortText(REMOTE_CONTROL_MAX_TITLE_CHARS).optional(),
    step: shortText(REMOTE_CONTROL_MAX_TITLE_CHARS).optional(),
  })
  .strict();
export type RemoteTaskSummary = z.infer<typeof remoteTaskSummarySchema>;

/**
 * A project a paired device may start a task in (specs/remote-control.md, "Starting tasks from a
 * paired device"): the workspace key (`workspaceIdentity?.trim() || workspacePath`) and whether the
 * project is on a remote host. Both must match; a path alone never matches a remote identity.
 */
export const remoteStartTargetSchema = z
  .object({ workspace: z.string().min(1).max(REMOTE_CONTROL_MAX_WORKSPACE_CHARS), remote: z.boolean() })
  .strict();
export type RemoteStartTarget = z.infer<typeof remoteStartTargetSchema>;

/** A configured model a device may choose for a new task; no endpoint or credential. */
export const remoteStartModelSchema = z
  .object({
    provider: z.string().min(1).max(256),
    providerName: z.string().max(256),
    model: z.string().min(1).max(512),
    /** The level a new task uses when the model requires one (its "default", else its first). */
    reasoningLevel: z.string().min(1).max(64).optional(),
  })
  .strict();
export type RemoteStartModel = z.infer<typeof remoteStartModelSchema>;

/**
 * Provider limits the Mac already knows locally (row 3163, from the provider's own rate-limit headers).
 * Plain text and numbers only: no account identifier, credential reference, e-mail or token.
 */
export const REMOTE_CONTROL_MAX_LIMIT_PROVIDERS = 20;
export const remoteLimitWindowSchema = z
  .object({
    name: shortText(64),
    limit: z.number().nonnegative().optional(),
    remaining: z.number().nonnegative().optional(),
    resetAt: shortText(40).optional(),
  })
  .strict();
export const remoteProviderLimitSchema = z
  .object({
    provider: shortText(120),
    observedAt: shortText(40),
    windows: z.array(remoteLimitWindowSchema).max(16),
    retryAfterAt: shortText(40).optional(),
  })
  .strict();
export type RemoteProviderLimit = z.infer<typeof remoteProviderLimitSchema>;

/** Renderer → Main: every task this window can show, replacing the window's previous list. */
export const remoteControlTaskListSchema = z
  .object({
    tasks: z.array(remoteTaskSummarySchema).max(REMOTE_CONTROL_MAX_TASKS),
    /** Allowed projects open in this window. */
    startTargets: z.array(remoteStartTargetSchema).max(REMOTE_CONTROL_MAX_START_PROJECTS).default([]),
    /** Configured models a new task may use. */
    models: z.array(remoteStartModelSchema).max(REMOTE_CONTROL_MAX_MODELS).default([]),
    /**
     * Every project open in this window (allowed for new tasks or not), so a shared artifact is read
     * by a window that has its project open (specs/remote-control-shared-artifacts-row1364.md).
     */
    openWorkspaces: z.array(remoteStartTargetSchema).max(REMOTE_CONTROL_MAX_START_PROJECTS).default([]),
    /** What this window knows about provider limits (row 3163); refreshed when Main asks. */
    limits: z.array(remoteProviderLimitSchema).max(REMOTE_CONTROL_MAX_LIMIT_PROVIDERS).default([]),
    /** Sanitized read-only thread summaries preserving workspaceIdentity for linked peers (Wave 2C). */
    peerThreads: z.array(peerReadOnlyThreadSummarySchema).max(PEER_READONLY_THREADS_MAX).optional(),
  })
  .strict();
export type RemoteControlTaskList = z.infer<typeof remoteControlTaskListSchema>;

export const remoteConversationItemSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("user"),
      id: z.number().int(),
      text: shortText(REMOTE_CONTROL_MAX_TEXT_CHARS),
      at: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("assistant"),
      id: z.number().int(),
      text: shortText(REMOTE_CONTROL_MAX_TEXT_CHARS),
      streaming: z.boolean(),
      at: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("tool"),
      id: z.number().int(),
      tool: shortText(REMOTE_CONTROL_MAX_TITLE_CHARS),
      subject: shortText(REMOTE_CONTROL_MAX_SUBJECT_CHARS).optional(),
      status: z.enum(["running", "waiting", "done", "failed", "cancelled"]),
      at: z.number().int().nonnegative(),
    })
    .strict(),
]);
export type RemoteConversationItem = z.infer<typeof remoteConversationItemSchema>;

export const remotePendingRequestSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("approval"),
      interactionId: idSchema,
      title: shortText(REMOTE_CONTROL_MAX_TITLE_CHARS),
      subject: shortText(REMOTE_CONTROL_MAX_SUBJECT_CHARS).optional(),
      /** A one-time allow exists and the request is not high risk. */
      canApprove: z.boolean(),
      /** Approving needs the Mac (high risk, secret file, Computer Use). */
      needsMac: z.boolean(),
      canDeny: z.boolean(),
      /**
       * The approval of a private `!!command`, described without its command to anyone but the
       * owner's paired device: nothing may answer it from here, and no reply code is issued.
       */
      private: z.literal(true).optional(),
      childThread: remoteChildThreadMetaSchema.optional(),
      approvalCategory: remoteApprovalCategorySchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("question"),
      interactionId: idSchema,
      prompt: shortText(REMOTE_CONTROL_MAX_TEXT_CHARS),
      /** A plain free-text answer is possible; otherwise structured form or Mac-only. */
      canAnswer: z.boolean(),
      questionKind: remoteQuestionKindSchema.optional(),
      structuredQuestions: z.array(remoteStructuredQuestionSchema).max(REMOTE_CONTROL_MAX_STRUCTURED_QUESTIONS).optional(),
      canAnswerForm: z.boolean().optional(),
      supportsAttachments: z.boolean().optional(),
      childThread: remoteChildThreadMetaSchema.optional(),
    })
    .strict(),
]);
export type RemotePendingRequest = z.infer<typeof remotePendingRequestSchema>;

/** Read-only summaries on the task screen (row 3159): plain text, bounded, no tool output or reasoning. */
export const REMOTE_CONTROL_MAX_PLAN_ITEMS = 30;
export const REMOTE_CONTROL_MAX_PROPOSED_PLAN_CHARS = 12_000;
export const REMOTE_CONTROL_MAX_SUBAGENTS = 20;
export const remotePlanItemSchema = z
  .object({ text: shortText(300), status: z.enum(["pending", "inProgress", "completed"]) })
  .strict();
export const remoteSubagentSchema = z
  .object({ name: shortText(120), status: z.enum(["running", "waiting", "blocked"]) })
  .strict();
export type RemotePlanItem = z.infer<typeof remotePlanItemSchema>;
export type RemoteSubagent = z.infer<typeof remoteSubagentSchema>;

/** A task's conversation as a paired device sees it. */
export const remoteTaskDetailSchema = z
  .object({
    taskId: idSchema,
    title: shortText(REMOTE_CONTROL_MAX_TITLE_CHARS),
    status: remoteTaskStatusSchema,
    canStop: z.boolean(),
    canReply: z.boolean(),
    items: z.array(remoteConversationItemSchema).max(REMOTE_CONTROL_MAX_ROWS),
    olderItemsOmitted: z.boolean(),
    pending: remotePendingRequestSchema.nullable(),
    /** Actual ExitPlanMode proposal input, plain text and read-only. */
    proposedPlan: shortText(REMOTE_CONTROL_MAX_PROPOSED_PLAN_CHARS).optional(),
    /** The task's current plan checklist, read-only. */
    plan: z.array(remotePlanItemSchema).max(REMOTE_CONTROL_MAX_PLAN_ITEMS).optional(),
    /** Running subagents by name and state, read-only. */
    subagents: z.array(remoteSubagentSchema).max(REMOTE_CONTROL_MAX_SUBAGENTS).optional(),
    /** How many messages wait in the task's queue (a count only). */
    queuedMessages: z.number().int().nonnegative().max(1000).optional(),
  })
  .strict();
export type RemoteTaskDetail = z.infer<typeof remoteTaskDetailSchema>;

/** Renderer → Main: the latest projection of a watched task, or null when it cannot be read. */
export const remoteControlTaskDetailReportSchema = z
  .object({ taskId: idSchema, detail: remoteTaskDetailSchema.nullable() })
  .strict();
export type RemoteControlTaskDetailReport = z.infer<typeof remoteControlTaskDetailReportSchema>;

/** Main → Renderer: whether remote control runs, and the tasks devices are reading now. */
export const remoteControlWindowStateSchema = z
  .object({
    active: z.boolean(),
    watchedTaskIds: z.array(idSchema).max(32),
    /** Bumped each time a paired device asks for fresh provider limits (row 3163). */
    limitsRefresh: z.number().int().nonnegative().optional(),
    /** Command ids of messages sent from devices, for the "Sent from …" caption. */
    sentMessages: z
      .array(
        z
          .object({
            commandId: idSchema,
            device: shortText(REMOTE_CONTROL_MAX_DEVICE_NAME_CHARS),
            /** The command started the task ("Started from …"). */
            started: z.boolean().optional(),
          })
          .strict(),
      )
      .max(200),
  })
  .strict();
export type RemoteControlWindowState = z.infer<typeof remoteControlWindowStateSchema>;

export const remoteControlActionKindSchema = z.enum(["approve", "deny", "answer", "reply", "stop"]);
export type RemoteControlActionKind = z.infer<typeof remoteControlActionKindSchema>;

/** Device → Main request body for an action (validated before anything is relayed). */
/** A completed upload a reply carries (row 2683); Main resolves it to a local file for the window. */
export const remoteControlUploadRefSchema = z.object({ uploadId: idSchema }).strict();
export type RemoteControlUploadRef = z.infer<typeof remoteControlUploadRefSchema>;

/** Main → Renderer: the local file behind a completed upload. */
export const remoteControlActionFileSchema = z
  .object({
    uploadId: idSchema,
    path: z.string().min(1).max(4096),
    fileName: shortText(240),
    mime: shortText(200),
    bytes: z.number().int().nonnegative().max(1024 * 1024 * 1024),
  })
  .strict();
export type RemoteControlActionFile = z.infer<typeof remoteControlActionFileSchema>;

export const remoteControlActionRequestSchema = z
  .object({
    action: remoteControlActionKindSchema,
    interactionId: idSchema.optional(),
    text: z.string().max(REMOTE_CONTROL_MAX_REPLY_CHARS).optional(),
    answers: remoteStructuredAnswersSchema.optional(),
    uploads: z.array(remoteControlUploadRefSchema).max(10).optional(),
    /** A reply the phone may send again after a dropped connection; the Mac delivers it once (row 3160). */
    clientRequestId: z.string().regex(/^[0-9A-Za-z_-]{8,64}$/u).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const issue = (field: string, message: string) =>
      context.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
    if (value.clientRequestId !== undefined && value.action !== "reply") issue("clientRequestId", "clientRequestId is only for a reply");
    const needsInteraction = value.action === "approve" || value.action === "deny" || value.action === "answer";
    if (needsInteraction && !value.interactionId) issue("interactionId", "interactionId is required");
    if (!needsInteraction && value.interactionId !== undefined) issue("interactionId", "unexpected interactionId");
    if (value.answers !== undefined && value.action !== "answer") issue("answers", "answers are only for an answer");
    const allowsText = value.action === "answer" || value.action === "reply";
    if (value.action === "reply" && !value.text?.trim()) issue("text", "text is required");
    if (value.action === "answer" && !value.text?.trim() && !value.answers) issue("text", "text or answers is required");
    if (!allowsText && value.text !== undefined) issue("text", "unexpected text");
    if (value.uploads !== undefined && !allowsText) issue("uploads", "uploads are only for a reply or answer");
  });
export type RemoteControlActionRequest = z.infer<typeof remoteControlActionRequestSchema>;

/** Main → Renderer: an action a paired device asked for. */
export const remoteControlActionSchema = z
  .object({
    actionId: z.string().min(1).max(128),
    taskId: idSchema,
    request: remoteControlActionRequestSchema,
    device: z.object({ id: idSchema, name: shortText(REMOTE_CONTROL_MAX_DEVICE_NAME_CHARS) }).strict(),
    /** Completed uploads of this reply, resolved by Main (never sent by the device). */
    files: z.array(remoteControlActionFileSchema).max(10).optional(),
  })
  .strict();
export type RemoteControlAction = z.infer<typeof remoteControlActionSchema>;

export const remoteControlActionOutcomeSchema = z.enum(["done", "stale", "refused", "failed"]);
export type RemoteControlActionOutcome = z.infer<typeof remoteControlActionOutcomeSchema>;

/** Renderer → Main: what an action did. */
export const remoteControlActionResultSchema = z
  .object({
    actionId: z.string().min(1).max(128),
    outcome: remoteControlActionOutcomeSchema,
    message: shortText(300).optional(),
    commandId: idSchema.optional(),
  })
  .strict();
export type RemoteControlActionResult = z.infer<typeof remoteControlActionResultSchema>;

// ── Starting tasks from a paired device (specs/remote-control.md) ──

/** Settings → Main: one project the user allows new tasks in. Main assigns the id. */
export const remoteControlStartProjectInputSchema = remoteStartTargetSchema
  .extend({ name: z.string().trim().min(1).max(REMOTE_CONTROL_MAX_TITLE_CHARS) })
  .strict();
export type RemoteControlStartProjectInput = z.infer<typeof remoteControlStartProjectInputSchema>;

export const remoteControlStartProjectsInputSchema = z
  .array(remoteControlStartProjectInputSchema)
  .max(REMOTE_CONTROL_MAX_START_PROJECTS);

export interface RemoteControlStartProject extends RemoteControlStartProjectInput {
  id: string;
}

const remoteStartModelChoiceSchema = z
  .object({ provider: z.string().min(1).max(256), model: z.string().min(1).max(512) })
  .strict();

/**
 * Device → Main: start a task. There is deliberately no mode field: a task started from a device
 * always runs in Ask before changes, and a body naming a mode is rejected.
 */
export const remoteControlStartRequestSchema = z
  .object({
    projectId: z.string().min(1).max(64),
    prompt: z
      .string()
      .max(REMOTE_CONTROL_MAX_PROMPT_CHARS)
      .refine((value) => value.trim().length > 0, "prompt is required"),
    model: remoteStartModelChoiceSchema.optional(),
    /** Completed uploads the first message carries (row 3161); at most ten, like a reply. */
    uploads: z.array(remoteControlUploadRefSchema).max(10).optional(),
  })
  .strict();
export type RemoteControlStartRequest = z.infer<typeof remoteControlStartRequestSchema>;

/** Main → Renderer: a start a paired device asked for, already checked against the allowlist. */
export const remoteControlStartSchema = remoteStartTargetSchema
  .extend({
    startId: z.string().min(1).max(128),
    prompt: z.string().min(1).max(REMOTE_CONTROL_MAX_PROMPT_CHARS),
    model: remoteStartModelChoiceSchema.optional(),
    device: z.object({ id: idSchema, name: shortText(REMOTE_CONTROL_MAX_DEVICE_NAME_CHARS) }).strict(),
    /** Completed uploads of this start, resolved by Main (never sent by the device). */
    files: z.array(remoteControlActionFileSchema).max(10).optional(),
  })
  .strict();
export type RemoteControlStart = z.infer<typeof remoteControlStartSchema>;

export const remoteControlStartOutcomeSchema = z.enum(["done", "refused", "failed"]);
export type RemoteControlStartOutcome = z.infer<typeof remoteControlStartOutcomeSchema>;

/** Renderer → Main: what a start did. */
export const remoteControlStartResultSchema = z
  .object({
    startId: z.string().min(1).max(128),
    outcome: remoteControlStartOutcomeSchema,
    message: shortText(300).optional(),
    taskId: idSchema.optional(),
    commandId: idSchema.optional(),
  })
  .strict();
export type RemoteControlStartResult = z.infer<typeof remoteControlStartResultSchema>;

export const remoteControlInterfaceKindSchema = z.enum(["lan", "tailscale", "netbird", "loopback", "address"]);
export type RemoteControlInterfaceKind = z.infer<typeof remoteControlInterfaceKindSchema>;

/** One `host` or `host:port` (DNS name, IPv4 or bracketed IPv6) a browser may send in `Host`. */
export const remoteControlAllowedHostSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(255)
  .regex(/^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])(?::\d{1,5})?$/u, "Use a host name or address, optionally with :port.");

/** Settings → Main: the switch, the address and the port. */
export const remoteControlConfigSchema = z
  .object({
    enabled: z.boolean(),
    address: z.string().trim().min(1).max(64).nullable(),
    port: z.number().int().min(1024).max(65_535),
    /**
     * Other exact `host[:port]` names this listener answers to (row 3024): a DNS name, an SSH forward on another
     * port or a relay in front of it. The pinned certificate, not the name, is what authenticates the Mac.
     */
    allowedHosts: z.array(remoteControlAllowedHostSchema).max(8).optional(),
  })
  .strict();
export type RemoteControlConfig = z.infer<typeof remoteControlConfigSchema>;

export interface RemoteControlInterfaceOption {
  kind: RemoteControlInterfaceKind;
  address: string;
  /** The operating system's interface name, such as en0 or utun4. */
  interfaceName: string;
}

export interface RemoteControlDeviceView {
  id: string;
  name: string;
  pairedAt: number;
  lastSeenAt: number | null;
  /** The device's grant (specs/peer-environments.md); devices paired before scopes hold read + operate. */
  scopes?: string[];
  /** Opt-in phone pages and the answer-questions grant turned on for this device at the Mac (rows 3218-3220, 3203); all off by default. */
  phoneAccess?: { workspace: boolean; schedules: boolean; settings: boolean; answerQuestions: boolean };
  /** Set for a linked environment (an outside agent) instead of a person's device. */
  link?: {
    access: "full" | "limited" | "read";
    machine: string;
    expiresAt?: number;
    maxExpiresAt?: number;
    renewedAt?: number;
  };
  /** Set for a DPoP-bound direct client session (RFC 9449, sliding auto-renewal). */
  dpop?: {
    jkt: string;
    expiresAt: number;
    maxExpiresAt: number;
    renewedAt?: number;
  };
}

export interface RemoteControlActivityEntry {
  at: number;
  device: string;
  action: RemoteControlActionKind | "start" | "pair" | "broker-pair" | "renew" | "rotate" | "revoke" | "signout" | "share" | "unshare" | "suggest" | "phone-access";
  /** The task's title; for `start`, the project's name. */
  taskTitle?: string;
  outcome: RemoteControlActionOutcome;
  /** The command a reply or start sent, for the "Sent from …" caption on the Mac. */
  commandId?: string;
}

/** Main → Settings: everything the Remote control page shows. */
export interface RemoteControlState {
  /** Null until an explicit credential operation; false after genuine OS unavailability. */
  available: boolean | null;
  /** False while a disabled encrypted payload remains unopened; older projections were already loaded. */
  protectedDataLoaded?: boolean;
  config: RemoteControlConfig;
  running: boolean;
  error: string | null;
  /** https://address:port/ while running. */
  url: string | null;
  fingerprint: string | null;
  interfaces: RemoteControlInterfaceOption[];
  pairing: { code: string; expiresAt: number; qrText: string; scopes?: string[]; linkCeiling?: "full" | "limited" | "read" } | null;
  pairingEndedReason: string | null;
  devices: RemoteControlDeviceView[];
  activity: RemoteControlActivityEntry[];
  /** Projects paired devices may start tasks in; empty by default. */
  startProjects: RemoteControlStartProject[];
  /** Artifact versions shared with paired devices (specs/remote-control-shared-artifacts-row1364.md). */
  artifactShares?: RemoteArtifactShareView[];
  /**
   * True when the administrator's managed requirements turn off remote access and LAN sharing
   * (row 3125): the listener binds loopback only and paired devices are dropped.
   */
  blockedByAdministrator?: boolean;
  /** Optional Tailscale HTTPS publication through the user's own `tailscale serve` (row 3153). */
  tailscaleHttps?: { active: boolean; url: string | null; message: string | null };
  /** Host loopback preview tunnel state (specs/preview-loopback-tunnel.md). */
  previewTunnel?: { enabled: boolean; blockedByAdministrator: boolean; activeConnections: number };
}
