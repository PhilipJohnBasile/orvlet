import { milestonePortOpenSchema } from "./mcp-events-publisher.js";
import { artifactFileMountSourcesSchema, artifactFileTicketSchema } from "./artifact-file-mount.js";
import { automationWebhookSecretRequestSchema, automationWebhookSecretResultSchema } from "./automation-github-webhook.js";
import { pullRequestLinkSchema } from "./pull-request-reference.js";
import { automationLinearIssuesRequestSchema, automationLinearIssuesResultSchema } from "./automation-linear-trigger.js";
import { databaseStartupControlSchema, databaseStartupStateSchema } from "./database-startup.js";
import { taskWindowLookupRequestSchema, taskWindowLookupResultSchema, taskWindowWorkspaceReadySchema } from "./task-window-restore.js";
import { localRuntimeOwnerLostSchema, localRuntimeOwnerRequestSchema, localRuntimeOwnerResultSchema, localRuntimePeerAttachSchema } from "./local-runtime-owners.js";
import { APP_CONTROL_CROSS_SESSION_MESSAGE_LIMIT } from "./app-control-cross-session.js";
import { appControlWorkerWorkflowSchema } from "./app-control-workflow.js";
import { appControlWorkerStartReceiptSchema } from "./app-control-workers.js";
/* eslint-disable max-lines -- when operating schema Currently concentrated on shared package entrance, outside relay payload After the exam joining, one exit is kept. */
import { z } from "zod";
import { normalizeSshWorktreeFolder } from "./sshWorktreeFolder.js";
import { isValidSshHostName } from "./sshHostKeyPrompt.js";
import { orvletProcessDiagnosticSchema } from "./process-diagnostic.js";
import { hostTrainingAgentRequestSchema, hostTrainingAgentResultSchema } from "./training-agent.js";
import { hostHtmlPreviewRequestSchema, hostHtmlPreviewResultSchema } from "./visual-replies.js";
import { hostOrvletEngineRequestSchema, hostOrvletEngineResultSchema, orvletEnginePowerSchema } from "./orvlet-engine.js";
import { browserCommandSchema } from "./browser-use/commands.js";
import { browserAccountActionApprovalSchema } from "./browser-use/account-action.js";
import { browserCommandResultSchema } from "./browser-use/result.js";
import {
  browserAttentionControlSchema,
  browserAttentionLeaseSchema,
  browserAttentionPauseReasonSchema,
  browserAttentionResumeRefusalSchema,
  browserAttentionSignalSchema,
  browserAttentionSupervisionStateSchema,
} from "./browser-use/attention-supervision.js";
import { computerUseCommandSchema, computerUseExecuteResultSchema } from "./computerUse.js";
import { isKnownRemoteResourcePackageId } from "./remoteResourcePackages.js";
import { orvletProviderSchema } from "./providers.js";
import { orvletAgentProviderSchema } from "./orvlet-agent-policy.js";
import { modelSelectionSchema } from "./model-selection.js";
import { idleTaskSignalsSchema } from "./idle-time-tasks.js";
import { providerProvisioningTriggerSchema } from "./provider-provisioning.js";
import { orvletTaskModeSchema } from "./orvlet-task-mode-schema.js";
import { orvletTaskTagsSchema } from "./orvlet-task-tags.js";
import { errorAttributionSchema } from "./orvlet-protocol-v4/snapshot.js";
import {
  taskOwnerCommandDeliverySchema,
  taskOwnerCommandRequestSchema,
  taskOwnerCommandResultSchema,
  taskRealtimeDeliveredEventSchema,
  taskRealtimeEventSchema,
  taskRealtimeHostDeliveryKindSchema,
  taskRunLeaseAcquireRequestSchema,
  taskRunLeaseResultSchema,
  taskRunLeaseTargetSchema,
  taskStreamMirrorPublishOpSchema,
  taskStreamMirrorTargetSchema,
} from "./task-realtime-core.js";

export { WSL_USER_MAX_LENGTH, isValidWslUser, wslUserSchema } from "./wslUserValidation.js";
export { orvletTaskModeSchema } from "./orvlet-task-mode-schema.js";
import { wslUserSchema } from "./wslUserValidation.js";
import { taskNotificationActionsSchema } from "./desktopNativeEdges.js";
export {
  appSettingsOccupationEnum,
  appSettingsPatchSchema,
  appSettingsSchema,
  collectPreservedAppSettingsEntries,
  listInvalidAppSettingsFields,
  localeSchema,
  postUpdateReleaseNotesPayloadSchema,
} from "./validationAppSettings.js";

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

export const nonEmptyStringSchema = z.string().trim().min(1);
export const stringArraySchema = z.array(z.string());
export const credentialRecordSchema = z.record(z.string(), z.string());
export const credentialKeySchema = nonEmptyStringSchema;
export const credentialValueSchema = z.string();

const sshHostNameSchema = nonEmptyStringSchema.refine(isValidSshHostName, "The host name contains characters that are not allowed.");

export const sshJumpHostTargetSchema = z.object({
  host: sshHostNameSchema,
  port: z.number().int().positive().max(65535).optional(),
  username: nonEmptyStringSchema,
  privateKeyPath: z.string().optional(),
});

export const sshConfirmedHostKeySchema = z.object({
  host: sshHostNameSchema,
  port: z.number().int().positive().max(65535),
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]+$/u),
});

export const sshConnectOptionsSchema = z.object({
  kind: z.literal("ssh"),
  host: sshHostNameSchema,
  port: z.number().int().positive().max(65535).optional(),
  username: nonEmptyStringSchema,
  sshConfigAlias: nonEmptyStringSchema.optional(),
  password: z.string().optional(),
  privateKeyPath: z.string().optional(),
  privateKeyPassphrase: z.string().optional(),
  jumpHosts: z.array(sshJumpHostTargetSchema).max(8).optional(),
  worktreeFolder: z.string().optional().transform((value) => normalizeSshWorktreeFolder(value)).optional(),
  confirmedHostKeys: z.array(sshConfirmedHostKeySchema).max(9).optional(),
  // The retired remote-download install mode is not a field any more; a stored value is dropped
  // on parse like every other unknown key, so older targets still validate.
  resourcePackages: z
    .object({
      selectedPackageIds: z.array(z.string().refine(isKnownRemoteResourcePackageId)).optional(),
    })
    .optional(),
});

export const wslConnectOptionsSchema = z.object({
  kind: z.literal("wsl"),
  distro: z.string().optional(),
  user: wslUserSchema.optional(),
});

export const dockerConnectOptionsSchema = z.object({
  kind: z.literal("docker"),
  container: nonEmptyStringSchema,
});

const absoluteWorkspaceFolderSchema = nonEmptyStringSchema.refine(
  (workspaceFolder) =>
    workspaceFolder.startsWith("/") ||
    /^[A-Za-z]:[\\/]/u.test(workspaceFolder) ||
    workspaceFolder.startsWith("\\\\"),
  "Workspace folder must be an absolute path.",
);

export const devcontainerConnectOptionsSchema = z.object({
  kind: z.literal("devcontainer"),
  workspaceFolder: absoluteWorkspaceFolderSchema,
  sshTarget: sshConnectOptionsSchema.optional(),
});

export const remoteTargetSchema = z.discriminatedUnion("kind", [
  sshConnectOptionsSchema,
  wslConnectOptionsSchema,
  dockerConnectOptionsSchema,
  devcontainerConnectOptionsSchema,
]);

export const helloMessageSchema = z.object({
  type: z.literal("orvlet-hello"),
  version: z.string(),
  platform: z.string(),
  arch: z.string(),
  pid: z.number().int(),
  /** Present when the server runs as a keeper (specs/ssh-remote-workspaces.md). */
  keeper: z
    .object({
      key: z.string(),
      resumed: z.boolean(),
      startedAt: z.number(),
      detachedMs: z.number().optional(),
    })
    .optional(),
});

export const helloAckRuntimeEnvSchema = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  z.string().max(4096),
);

export const helloAckMessageSchema = z.object({
  type: z.literal("orvlet-hello-ack"),
  version: z.string(),
  clientId: nonEmptyStringSchema,
  runtimeEnv: helloAckRuntimeEnvSchema.optional(),
});

export const rendererLogPayloadSchema = z.object({
  level: z.enum(["info", "warn", "error"]),
  args: z.array(z.unknown()),
});

export const taskNotificationPayloadSchema = z.object({
  taskId: nonEmptyStringSchema,
  status: z.enum([
    "completed",
    "failed",
    "permission_request",
    "elicitation_request",
    "feedback_update",
  ]),
  requestId: nonEmptyStringSchema.optional(),
  title: z.string(),
  body: z.string(),
  thumbnail: z.string().max(262_170).regex(/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/u).optional(),
  // Notification buttons and reply (specs/native-desktop-edges.md, "Actionable notifications").
  actions: taskNotificationActionsSchema.optional(),
});

export const broadcastMessageSchema = z.object({
  channel: nonEmptyStringSchema,
  payload: z.unknown(),
  sourceWindowId: z.number().int().optional(),
});

export const remoteAssetDirsSchema = z.object({
  /** Local release directory whose files are uploaded to the remote host; never a URL. */
  localAssetReleaseDir: z.string().optional(),
  /** This computer's cache of pinned Node.js runtimes for remote hosts (specs/ssh-remote-workspaces.md). */
  remoteNodeRuntimeCacheDir: z.string().optional(),
  /** Development-only replacement of the Node.js distribution URL; a packaged app never sets it. */
  remoteNodeRuntimeDistBaseUrl: z.string().optional(),
});

const hostAgentWarmupTargetSchema = z.object({
  workspacePath: nonEmptyStringSchema,
  workspaceIdentity: nonEmptyStringSchema.optional(),
});

export const hostInitLocalMessageSchema = z.object({
  type: z.literal("init-local"),
  databaseStartupId: z.string().min(1).max(128).optional(),
  hostId: nonEmptyStringSchema.optional(),
  localRuntimeOwnership: z.literal(true).optional(),
  deliveryKind: taskRealtimeHostDeliveryKindSchema.optional(),
  feedbackApiBase: z.string().url().optional(),
  workspacePath: nonEmptyStringSchema.optional(),
  workspaceIdentity: nonEmptyStringSchema.optional(),
  agentWarmupTargets: z.array(hostAgentWarmupTargetSchema).max(3).optional(),
  agentSpawnFallbackCwd: nonEmptyStringSchema.optional(),
  orvletBuiltinProviderConfigFilePath: nonEmptyStringSchema,
  /** Main-observed Engine policy, seeded before Local Host services start. */
  orvletEnginePowerPolicy: orvletEnginePowerSchema.nullable().optional(),
  runtimeProcessEnvPatch: z
    .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string())
    .optional(),
});

export const windowHostRemoteWorkspaceDescriptorSchema = z
  .object({
    remoteSessionId: nonEmptyStringSchema,
    target: remoteTargetSchema,
    workspacePath: nonEmptyStringSchema.optional(),
    workspaceIdentity: nonEmptyStringSchema.optional(),
    generation: z.number().int().positive(),
  })
  .strict();
export type WindowHostRemoteWorkspaceDescriptor = z.infer<
  typeof windowHostRemoteWorkspaceDescriptorSchema
>;

export const windowHostAttachmentScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("local") }).strict(),
  z
    .object({
      kind: z.literal("remote"),
      remoteSessionId: nonEmptyStringSchema,
      workspacePath: nonEmptyStringSchema,
      workspaceIdentity: nonEmptyStringSchema,
    })
    .strict(),
]);
export type WindowHostAttachmentScope = z.infer<typeof windowHostAttachmentScopeSchema>;

/** Main-authorized access policy for one service-port attachment. Older callers stay interactive. */
export const windowHostAttachmentAccessModeSchema = z.enum(["interactive", "read-only"]);
export type WindowHostAttachmentAccessMode = z.infer<
  typeof windowHostAttachmentAccessModeSchema
>;

export const hostConnectRemoteWorkspaceMessageSchema = z
  .object({
    type: z.literal("connect-remote-workspace"),
    requestId: nonEmptyStringSchema,
    target: remoteTargetSchema,
    remoteAssets: remoteAssetDirsSchema,
    workspacePath: nonEmptyStringSchema.optional(),
    workspaceIdentity: nonEmptyStringSchema.optional(),
  })
  .strict();

export const hostCancelRemoteWorkspaceConnectMessageSchema = z
  .object({
    type: z.literal("cancel-remote-workspace-connect"),
    requestId: nonEmptyStringSchema,
  })
  .strict();

export const hostBindRemoteWorkspaceContextMessageSchema = z
  .object({
    type: z.literal("bind-remote-workspace-context"),
    requestId: nonEmptyStringSchema,
    remoteSessionId: nonEmptyStringSchema,
    workspacePath: nonEmptyStringSchema,
    workspaceIdentity: nonEmptyStringSchema,
  })
  .strict();

export const hostDisposeRemoteWorkspaceSessionMessageSchema = z
  .object({
    type: z.literal("dispose-remote-workspace-session"),
    requestId: nonEmptyStringSchema,
    remoteSessionId: nonEmptyStringSchema,
  })
  .strict();

export const hostAttachServicePortMessageSchema = z
  .object({
    type: z.literal("attach-service-port"),
    // main Only to declare attachment the source; connectionId Still by host process and distribution.
    // desktop reload/remote reattach must be clear continuous, The Phone shared-host must replayable.
    requestId: nonEmptyStringSchema,
    attachmentId: nonEmptyStringSchema,
    clientMode: z.enum(["desktop-continuous", "web-remote-replayable"]),
    scope: windowHostAttachmentScopeSchema,
    accessMode: windowHostAttachmentAccessModeSchema.optional(),
    // The one local workspace a read-only task-window lease may read workspace-scoped settings of.
    leaseWorkspacePath: z.string().trim().min(1).max(4096).optional(),
  })
  .strict();

export const hostDetachServicePortMessageSchema = z.object({
  type: z.literal("detach-service-port"),
  attachmentId: nonEmptyStringSchema,
});

export const hostDisposeMessageSchema = z.object({
  type: z.literal("dispose"),
});

export const hostBroadcastEnvelopeSchema = z.object({
  type: z.literal("broadcast"),
  message: broadcastMessageSchema,
});

export const hostBroadcastClaimResultMessageSchema = z.discriminatedUnion("status", [
  z.object({
    type: z.literal("broadcast-claim-result"),
    requestId: nonEmptyStringSchema,
    status: z.literal("acquired"),
    claimToken: nonEmptyStringSchema,
  }),
  z.object({
    type: z.literal("broadcast-claim-result"),
    requestId: nonEmptyStringSchema,
    status: z.literal("busy"),
    retryAfterMs: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("broadcast-claim-result"),
    requestId: nonEmptyStringSchema,
    status: z.literal("committed"),
  }),
]);

export const hostTaskRealtimeDeliverMessageSchema = z.object({
  type: z.literal("task-realtime-deliver"),
  event: taskRealtimeDeliveredEventSchema,
});

export const hostTaskRunLeaseResultMessageSchema = z.object({
  type: z.literal("task-run-lease-result"),
  result: taskRunLeaseResultSchema,
});

export const hostTaskOwnerCommandDeliverMessageSchema = z.object({
  type: z.literal("task-owner-command-deliver"),
  command: taskOwnerCommandDeliverySchema,
});

export const hostTaskOwnerCommandResultMessageSchema = z.object({
  type: z.literal("task-owner-command-result"),
  result: taskOwnerCommandResultSchema,
});

export const sessionMessageRequestSchema = z.object({
  workspaceKey: nonEmptyStringSchema.optional(),
  content: z.string().max(APP_CONTROL_CROSS_SESSION_MESSAGE_LIMIT).refine(content => Boolean(content.trim())),
  createdAt: nonEmptyStringSchema,
  fromSessionId: nonEmptyStringSchema,
  messageId: nonEmptyStringSchema,
  requestId: nonEmptyStringSchema,
  toSessionId: nonEmptyStringSchema,
});

export const sessionMessageDeliveryResultSchema = z.object({
  outcome: z.enum(["local", "accepted", "held", "refused", "stale_target", "inbox_full", "message_id_conflict"]).optional(),
  error: z.string().optional(),
  messageId: nonEmptyStringSchema,
  requestId: nonEmptyStringSchema,
  sessionId: nonEmptyStringSchema,
  status: z.enum(["success", "failed"]),
}).refine(result => !result.outcome ||
  (result.status === "success") === ["local", "accepted", "held"].includes(result.outcome),
  "Session message status and admission outcome disagree.");

export type RoutedSessionMessageRequest = z.infer<typeof sessionMessageRequestSchema>;
export type RoutedSessionMessageResult = z.infer<typeof sessionMessageDeliveryResultSchema>;

const sessionMessageRemoteRouteSchema = z.object({
  remoteSessionId: nonEmptyStringSchema,
  workspacePath: nonEmptyStringSchema,
  workspaceIdentity: nonEmptyStringSchema,
  generation: z.number().int().nonnegative(),
});
export type SessionMessageRemoteRoute = z.infer<typeof sessionMessageRemoteRouteSchema>;

export const sessionRouteSchema = z.object({
  remoteRoute: sessionMessageRemoteRouteSchema.optional(),
  workspaceKey: nonEmptyStringSchema.optional(),
  sessionId: nonEmptyStringSchema,
});

export const hostSessionMessageDeliverMessageSchema = z.object({
  type: z.literal("session-message-deliver"),
  remoteRoute: sessionMessageRemoteRouteSchema.optional(),
  request: sessionMessageRequestSchema,
});

export const hostSessionMessageDeliveryResultMessageSchema = z.object({
  type: z.literal("session-message-delivery-result"),
  remoteRoute: sessionMessageRemoteRouteSchema.optional(),
  result: sessionMessageDeliveryResultSchema,
});

// main → host: Timed task to point dispatch. Session within cron with targetTaskId time directly sendPrompt To the current session;
// History is not a task fallback createTask + sendPrompt Building session.
export const hostCronRunMessageSchema = z.object({
  type: z.literal("cron-run"),
  automationId: nonEmptyStringSchema,
  runId: nonEmptyStringSchema,
  workspacePath: nonEmptyStringSchema,
  workspaceIdentity: z.string().optional(),
  prompt: nonEmptyStringSchema,
  /** Title for a new task started by an event trigger (specs/automation-triggers.md). */
  title: nonEmptyStringSchema.optional(),
  targetTaskId: nonEmptyStringSchema.optional(),
  modelSelection: modelSelectionSchema.optional(),
  mode: z.string().optional(),
  /**
   * Local signals of whether the user is working, from Main at dispatch (specs/dots.md, "Only while
   * you are away"): seconds since the last keyboard or mouse input, and running tasks in all windows.
   */
  // onBatteryPower and thermalState are for idle-time tasks (specs/idle-time-tasks.md).
  userActivity: idleTaskSignalsSchema.optional(),
});

export const hostBrowserExecuteResultMessageSchema = z.object({
  type: z.literal("browser-execute-result"),
  requestId: nonEmptyStringSchema,
  result: browserCommandResultSchema,
});

// main → host: trusted window/tab attention facts for a supervised browser session (row 1531).
export const hostBrowserAttentionSignalMessageSchema = z
  .object({
    type: z.literal("browser-attention-signal"),
    workspaceKey: nonEmptyStringSchema,
    workspaceIdentity: z.string().max(2048).optional(),
    remoteSessionId: z.string().max(512).optional(),
    sessionId: nonEmptyStringSchema,
    signal: browserAttentionSignalSchema,
  })
  .strict();

// main → host: trusted window attention for every supervised session of that window (row 1531).
// Main keeps no enrollment routing: the owner fans the native fact out to its window's scopes.
export const hostBrowserAttentionWindowMessageSchema = z
  .object({
    type: z.literal("browser-attention-window"),
    windowId: z.number().int().nonnegative(),
    attentive: z.boolean(),
    departure: browserAttentionPauseReasonSchema.optional(),
  })
  .strict();

// main → host: the user's deliberate supervision control with Main's live facts snapshot.
export const hostBrowserAttentionControlMessageSchema = browserAttentionControlSchema
  .extend({ type: z.literal("browser-attention-control") })
  .strict();

// host → main: supervised-session state; Main relays it to the owner window's renderer.
export const hostBrowserAttentionStateResponseSchema = z
  .object({
    type: z.literal("browser-attention-state"),
    windowId: z.number().int().nonnegative(),
    requestId: z.string().max(256).optional(),
    ok: z.boolean().optional(),
    refusal: browserAttentionResumeRefusalSchema.optional(),
    state: browserAttentionSupervisionStateSchema,
  })
  .strict();

// main → host: result of one Computer Use command (specs/computer-use.md).
export const hostComputerUseExecuteResultMessageSchema = z
  .object({
    type: z.literal("computer-use-execute-result"),
    requestId: nonEmptyStringSchema,
    result: computerUseExecuteResultSchema,
  })
  .strict();

// main → host: the user stopped Computer Use; interrupt the turn that was acting.
export const hostComputerUseStopMessageSchema = z
  .object({
    type: z.literal("computer-use-stop"),
    sessionId: nonEmptyStringSchema,
    turnId: nonEmptyStringSchema.optional(),
  })
  .strict();

// main → host: the Mac woke from sleep (specs/interrupted-turns.md). Times are epoch milliseconds.
export const hostPowerResumedMessageSchema = z
  .object({
    type: z.literal("power-resumed"),
    resumedAtMs: z.number().int().nonnegative(),
    suspendedAtMs: z.number().int().nonnegative().optional(),
  })
  .strict();

// main → host: save what restores coding-agent panes (specs/agent-pane-restart-restore.md).
export const hostSystemEndingMessageSchema = z
  .object({ type: z.literal("system-ending"), reason: z.enum(["shutdown", "quit"]) })
  .strict();

export const hostArtifactFileRegisterResultSchema = z.object({
  type: z.literal("artifact-file-register-result"), requestId: z.string().uuid(),
  ticket: artifactFileTicketSchema.optional(), error: z.string().max(500).optional(),
}).strict();
export const hostArtifactFileRegisterRequestSchema = z.object({
  type: z.literal("artifact-file-register-request"), requestId: z.string().uuid(), source: artifactFileMountSourcesSchema,
}).strict();

export const hostLocalMediaPreviewPathAuthorizeResultMessageSchema = z
  .object({
    type: z.literal("local-media-preview-path-authorize-result"),
    requestId: nonEmptyStringSchema,
    ok: z.boolean(),
    path: nonEmptyStringSchema.optional(),
    error: z.string().optional(),
  })
  .strict();


export const hostProviderProvisioningExecuteMessageSchema = z
  .object({
    type: z.literal("provider-provisioning-execute"),
    requestId: nonEmptyStringSchema,
    environmentKey: nonEmptyStringSchema,
    remoteSessionId: nonEmptyStringSchema,
    trigger: providerProvisioningTriggerSchema,
  })
  .strict();

export const hostResourceUsageSnapshotRequestMessageSchema = z
  .object({
    type: z.literal("resource-usage-snapshot-request"),
    requestId: nonEmptyStringSchema,
    /** The Orvlet Engine's pid, for one Host to add its sample (specs/orvlet-engine.md, Resource Manager). */
    enginePid: z.number().int().positive().optional(),
  })
  .strict();
export type HostResourceUsageSnapshotRequestMessage = z.infer<
  typeof hostResourceUsageSnapshotRequestMessageSchema
>;

/** Private native cipher channel; never exposed through renderer or remote RPC. */
export const hostCredentialCipherResultSchema = z.object({
  type: z.literal("credential-cipher-result"),
  requestId: z.string().uuid(),
  ok: z.boolean(),
  value: z.string().max(1_048_576).optional(),
}).strict();

export const hostCredentialCipherRequestSchema = z.object({
  type: z.literal("credential-cipher-request"),
  requestId: z.string().uuid(),
  operation: z.enum(["encrypt", "decrypt"]),
  value: z.string().max(1_048_576),
}).strict();

export type HostCredentialCipherRequest = z.infer<typeof hostCredentialCipherRequestSchema>;
export type HostCredentialCipherResult = z.infer<typeof hostCredentialCipherResultSchema>;

export const hostOrvletEnginePowerPolicyMessageSchema = z.object({
  type: z.literal("orvlet-engine-power-policy"),
  policy: orvletEnginePowerSchema.nullable(),
}).strict();

export const hostIncomingMessageSchema = z.discriminatedUnion("type", [
  taskWindowLookupRequestSchema,
  hostCredentialCipherResultSchema,
  automationWebhookSecretRequestSchema,
  automationLinearIssuesRequestSchema,
  hostOrvletEngineResultSchema,
  hostTrainingAgentResultSchema,
  hostHtmlPreviewResultSchema,
  hostOrvletEnginePowerPolicyMessageSchema,
  z
    .object({ type: z.literal("database-startup-control"), control: databaseStartupControlSchema })
    .strict(),
  hostResourceUsageSnapshotRequestMessageSchema,
  z
    .object({ type: z.literal("resource-usage-snapshot-cancel"), requestId: nonEmptyStringSchema })
    .strict(),
  hostInitLocalMessageSchema,
  hostConnectRemoteWorkspaceMessageSchema,
  hostCancelRemoteWorkspaceConnectMessageSchema,
  hostBindRemoteWorkspaceContextMessageSchema,
  hostDisposeRemoteWorkspaceSessionMessageSchema,
  hostAttachServicePortMessageSchema,
  localRuntimeOwnerResultSchema,
  localRuntimePeerAttachSchema,
  localRuntimeOwnerLostSchema,
  milestonePortOpenSchema,
  hostDetachServicePortMessageSchema,
  hostDisposeMessageSchema,
  hostBroadcastEnvelopeSchema,
  hostBroadcastClaimResultMessageSchema,
  hostTaskRealtimeDeliverMessageSchema,
  hostTaskRunLeaseResultMessageSchema,
  hostTaskOwnerCommandDeliverMessageSchema,
  hostTaskOwnerCommandResultMessageSchema,
  hostSessionMessageDeliverMessageSchema,
  hostSessionMessageDeliveryResultMessageSchema,
  hostCronRunMessageSchema,
  hostBrowserExecuteResultMessageSchema,
  hostBrowserAttentionSignalMessageSchema,
  hostBrowserAttentionWindowMessageSchema,
  hostBrowserAttentionControlMessageSchema,
  hostComputerUseExecuteResultMessageSchema,
  hostComputerUseStopMessageSchema,
  hostLocalMediaPreviewPathAuthorizeResultMessageSchema,
  hostArtifactFileRegisterResultSchema,
  hostProviderProvisioningExecuteMessageSchema,
  hostPowerResumedMessageSchema,
  hostSystemEndingMessageSchema,
]);

export const hostRemoteWorkspaceConnectedResponseSchema = z
  .object({
    type: z.literal("remote-workspace-connected"),
    requestId: nonEmptyStringSchema,
    descriptor: windowHostRemoteWorkspaceDescriptorSchema,
  })
  .strict();

export const hostRemoteWorkspaceConnectionLogResponseSchema = z
  .object({
    type: z.literal("remote-workspace-connection-log"),
    requestId: nonEmptyStringSchema,
    level: z.enum(["info", "warn", "error"]),
    message: nonEmptyStringSchema,
    keeper: z.object({ resumed: z.boolean(), detachedMs: z.number().optional() }).strict().optional(),
  })
  .strict();

export const hostRemoteWorkspaceConnectFailedResponseSchema = z
  .object({
    type: z.literal("remote-workspace-connect-failed"),
    requestId: nonEmptyStringSchema,
    error: nonEmptyStringSchema,
  })
  .strict();

export const hostRemoteWorkspaceClosedResponseSchema = z
  .object({
    type: z.literal("remote-workspace-closed"),
    remoteSessionId: nonEmptyStringSchema,
    reason: z.enum(["connection-closed", "disposed", "connect-cancelled"]),
    exitCode: z.number().int().nullable().optional(),
    signal: z.string().nullable().optional(),
    error: z.string().optional(),
  })
  .strict();

export const hostLogResponseSchema = z.object({
  type: z.literal("log"),
  level: z.enum(["info", "warn", "error"]),
  source: z.string(),
  message: z.string(),
});

export { orvletProviderSchema };

export const orvletTaskMigrationSourceSchema = z.enum(["claudeCode"]);

export const hostAgentProcessSpawnedResponseSchema = z.object({
  type: z.literal("agent-process-spawned"),
  /** Process line ( mcp-status and the old, Host Not taking the field. */
  lane: nonEmptyStringSchema.optional(),
  pid: z.number().int().positive(),
  provider: orvletProviderSchema,
  workspacePath: nonEmptyStringSchema,
  command: z.string(),
  args: z.array(z.string()),
  startedAt: z.number().int().nonnegative(),
  runtimeGeneration: z.number().int().positive().optional(),
  runtimeInstanceId: nonEmptyStringSchema.optional(),
});
export type HostAgentProcessSpawnedResponse = z.infer<typeof hostAgentProcessSpawnedResponseSchema>;

export const hostAgentProcessReadyResponseSchema = z.object({
  type: z.literal("agent-process-ready"),
  /** Process line ( mcp-status and the old, Host Not taking the field. */
  lane: nonEmptyStringSchema.optional(),
  pid: z.number().int().positive(),
  provider: orvletProviderSchema,
  workspacePath: nonEmptyStringSchema,
  readyAt: z.number().int().nonnegative(),
  startupDurationMs: z.number().int().nonnegative(),
  runtimeGeneration: z.number().int().positive(),
  runtimeInstanceId: nonEmptyStringSchema,
});
export type HostAgentProcessReadyResponse = z.infer<typeof hostAgentProcessReadyResponseSchema>;

export const hostAgentProcessExitedResponseSchema = z.object({
  type: z.literal("agent-process-exited"),
  /** Process line ( mcp-status and the old, Host Not taking the field. */
  lane: nonEmptyStringSchema.optional(),
  pid: z.number().int().positive(),
  provider: orvletProviderSchema,
  workspacePath: nonEmptyStringSchema,
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  endedAt: z.number().int().nonnegative(),
  terminationKind: z.enum(["expected", "unexpected", "watchdog_recycle"]),
  terminationReason: z.string().optional(),
  /** rolling-upgrade Compatible with: Old Host Lack of fields desktop Shoted crash_phase=unknown. */
  runtimeReady: z.boolean().optional(),
  runtimeGeneration: z.number().int().positive(),
  runtimeInstanceId: nonEmptyStringSchema.optional(),
  uptimeMs: z.number().int().nonnegative(),
  stderrLineCount: z.number().int().nonnegative(),
  stderrTail: z.array(z.string().max(1_100)).max(20).optional(),
});

export type HostAgentProcessExitedResponse = z.infer<typeof hostAgentProcessExitedResponseSchema>;

export const hostAgentProcessErrorResponseSchema = z.object({
  type: z.literal("agent-process-error"),
  /** Process line ( mcp-status and the old, Host Not taking the field. */
  lane: nonEmptyStringSchema.optional(),
  pid: z.number().int().positive().nullable(),
  provider: orvletProviderSchema,
  workspacePath: nonEmptyStringSchema,
  command: z.string(),
  args: z.array(z.string()),
  errorName: nonEmptyStringSchema,
  errorCode: z.string().optional(),
  errorMessage: z.string(),
  errorStack: z.string().optional(),
  runtimeGeneration: z.number().int().positive(),
  runtimeInstanceId: nonEmptyStringSchema.optional(),
  occurredAt: z.number().int().nonnegative(),
});

export type HostAgentProcessErrorResponse = z.infer<typeof hostAgentProcessErrorResponseSchema>;

export const hostAgentProcessExceptionResponseSchema = z
  .object({
    type: z.literal("agent-process-exception"),
    lane: nonEmptyStringSchema.optional(),
    pid: z.number().int().positive(),
    provider: orvletProviderSchema,
    workspacePath: nonEmptyStringSchema,
    runtimeGeneration: z.number().int().positive(),
    runtimeInstanceId: nonEmptyStringSchema,
    diagnostic: orvletProcessDiagnosticSchema,
  })
  .strict();
export type HostAgentProcessExceptionResponse = z.infer<
  typeof hostAgentProcessExceptionResponseSchema
>;

export const hostAgentRunningTaskCountChangedResponseSchema = z.object({
  type: z.literal("agent-running-task-count-changed"),
  runningTaskCount: z.number().int().nonnegative(),
  /**
   * Titles of the running tasks, so the quit/close prompt names the work it interrupts
   * (specs/desktop-windows.md §5). Untracked prompt turns contribute only to the count.
   */
  runningTaskTitles: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  /**
   * Local tasks of this Host with a running turn, from the v4 sessions-index (specs/dots.md, "Only
   * while you are away"). Separate from runningTaskCount, which the quit guard reads.
   */
  localTurnCount: z.number().int().nonnegative().optional(),
});

export const hostWorkspaceRunningTaskCountChangedResponseSchema = z.object({
  type: z.literal("workspace-running-task-count-changed"),
  workspacePath: nonEmptyStringSchema,
  workspaceIdentity: nonEmptyStringSchema.optional(),
  runningTaskCount: z.number().int().nonnegative(),
});

export const hostBroadcastClaimRequestResponseSchema = z.object({
  type: z.literal("broadcast-claim-request"),
  requestId: nonEmptyStringSchema,
  key: nonEmptyStringSchema.max(1_024),
});

export const hostBroadcastClaimCommitResponseSchema = z.object({
  type: z.literal("broadcast-claim-commit"),
  key: nonEmptyStringSchema.max(1_024),
  claimToken: nonEmptyStringSchema,
});

export const hostBroadcastClaimReleaseResponseSchema = z.object({
  type: z.literal("broadcast-claim-release"),
  key: nonEmptyStringSchema.max(1_024),
  claimToken: nonEmptyStringSchema,
});

export const hostTaskRealtimePublishResponseSchema = z.object({
  type: z.literal("task-realtime-publish"),
  event: taskRealtimeEventSchema,
});

export const hostTaskStreamOpPublishResponseSchema = z.object({
  type: z.literal("task-stream-op-publish"),
  target: taskStreamMirrorTargetSchema,
  op: taskStreamMirrorPublishOpSchema,
});

export const hostTaskRunLeaseAcquireResponseSchema = z.object({
  type: z.literal("task-run-lease-acquire"),
  request: taskRunLeaseAcquireRequestSchema,
});

export const hostTaskRunLeaseReleaseResponseSchema = z.object({
  type: z.literal("task-run-lease-release"),
  target: taskRunLeaseTargetSchema,
});

export const hostTaskOwnerCommandRequestResponseSchema = z.object({
  type: z.literal("task-owner-command-request"),
  command: taskOwnerCommandRequestSchema,
});

export const hostTaskOwnerCommandResultResponseSchema = z.object({
  type: z.literal("task-owner-command-result"),
  result: taskOwnerCommandResultSchema,
});

export const hostSessionMessageSendRequestedResponseSchema = z.object({
  type: z.literal("session-message-send-requested"),
  request: sessionMessageRequestSchema,
});

export const hostSessionRouteAnnounceResponseSchema = z.object({
  type: z.literal("session-route-announce"),
  route: sessionRouteSchema,
});

export const hostSessionMessageDeliverResultResponseSchema = z.object({
  type: z.literal("session-message-deliver-result"),
  result: sessionMessageDeliveryResultSchema,
});

// host → main: Time-to-time task results are delivered. ok=Successfully created session and prompt has been issued.
export const hostCronRunResultResponseSchema = z.object({
  type: z.literal("cron-run-result"),
  runId: nonEmptyStringSchema,
  ok: z.boolean(),
  taskId: z.string().optional(),
  sessionId: z.string().optional(),
  error: z.string().optional(),
  // missed: a remote workspace whose Host is not connected (specs/scheduled-tasks.md).
  // deferred: bot research waits until the user is away; retry at retryAt (specs/dots.md).
  failureKind: z.enum(["transient", "permanent", "missed", "deferred", "uncertain"]).optional(),
  retryAt: z.number().int().nonnegative().optional(),
});

// host → main: a tracked scheduled run started (active) or settled (specs/scheduled-tasks.md).
export const hostCronRunActivityResponseSchema = z.object({
  type: z.literal("cron-run-activity"),
  runId: nonEmptyStringSchema,
  active: z.boolean(),
});

// host → main: manual run After the stock scheduler The request is awakened; business data is still scheduler from sqlite to read.
export const hostCronSchedulerWakeRequestResponseSchema = z.object({
  type: z.literal("cron-scheduler-wake-request"),
  automationId: nonEmptyStringSchema,
});

// host → main: the tasks index holds an automation; Main starts the scheduler once (specs/scheduled-tasks.md,
// "When the scheduler process starts"). Idempotent and without payload.
export const hostAutomationsPresentResponseSchema = z.object({
  type: z.literal("automations-present"),
});

// host → main: executing one browser-use The Order ( main using WebContentsView+CDP to execute).
export const hostBrowserExecuteRequestResponseSchema = z.object({
  type: z.literal("browser-execute-request"),
  requestId: nonEmptyStringSchema,
  // Compatible with: Old host bundle no browserId/context; New browser-client The link is always carried.
  browserId: nonEmptyStringSchema.optional(),
  browserGeneration: z.number().int().nonnegative().optional(),
  browserTaskScope: z.object({
    tabIds: z.array(nonEmptyStringSchema).max(200),
    activeTabId: nonEmptyStringSchema.optional(),
  }).strict().optional(),
  sessionId: nonEmptyStringSchema,
  turnId: nonEmptyStringSchema.optional(),
  workspaceKey: nonEmptyStringSchema.optional(),
  workspacePath: nonEmptyStringSchema.optional(),
  workspaceIdentity: nonEmptyStringSchema.optional(),
  remoteSessionId: nonEmptyStringSchema.optional(),
  clientMode: z.enum(["desktop-continuous", "web-remote-replayable"]).optional(),
  sessionContext: z.enum(["live", "cached"]).optional(),
  command: browserCommandSchema,
  // A held account step the user allowed (specs/browser-account-actions-v153-row-1374.md).
  accountActionApproval: browserAccountActionApprovalSchema.optional(),
  // The validated attention lease of an enrolled supervised session (specs/browser-use.md,
  // "Attention supervision (row 1531)"); Main rechecks it at actuation.
  attentionLease: browserAttentionLeaseSchema.optional(),
});

// host → main: tasks were archived or deleted; Main clears their per-task browser profiles.
export const hostBrowserTaskProfilesReleaseResponseSchema = z
  .object({
    type: z.literal("browser-task-profiles-release"),
    taskIds: z.array(nonEmptyStringSchema).min(1).max(1000),
  })
  .strict();

// host → main: execute one Computer Use command through the native helper.
export const hostComputerUseExecuteRequestResponseSchema = z
  .object({
    type: z.literal("computer-use-execute-request"),
    requestId: nonEmptyStringSchema,
    sessionId: nonEmptyStringSchema,
    turnId: nonEmptyStringSchema.optional(),
    workspaceKey: nonEmptyStringSchema.optional(),
    /** Read-only apps (row 900) at request time; absent from older Hosts. */
    readOnlyApps: z.array(z.string().max(256)).max(500).optional(),
    /** Denied apps (row 1784) at request time; absent from older Hosts. */
    deniedApps: z.array(z.string().max(256)).max(500).optional(),
    command: computerUseCommandSchema,
  })
  .strict();

export const hostLocalMediaPreviewPathAuthorizeRequestResponseSchema = z
  .object({
    type: z.literal("local-media-preview-path-authorize-request"),
    requestId: nonEmptyStringSchema,
    path: nonEmptyStringSchema,
  })
  .strict();

export const networkObservationSchema = z.object({
  transport: z.enum(["http", "websocket", "rpc"]),
  interface: z.string(),
  durationMs: z.number(),
  ok: z.boolean(),
  statusCode: z.number().optional(),
  errorKind: z.string().optional(),
  attempt: z.number().int().positive().optional(),
  dnsMs: z.number().optional(),
  tcpMs: z.number().optional(),
  tlsMs: z.number().optional(),
  ttfbMs: z.number().optional(),
  downloadMs: z.number().optional(),
});

export const hostProviderProvisioningSourceChangedResponseSchema = z
  .object({
    type: z.literal("provider-provisioning-source-changed"),
    trigger: providerProvisioningTriggerSchema.exclude(["environment-online"]),
  })
  .strict();

export const hostProviderProvisioningExecutionResultResponseSchema = z
  .object({
    type: z.literal("provider-provisioning-execution-result"),
    requestId: nonEmptyStringSchema,
    environmentKey: nonEmptyStringSchema,
    status: z.enum(["applied", "already-applied", "unsupported", "failed", "rollback_failed"]),
    error: z.string().optional(),
  })
  .strict();

export const hostResourceUsageProcessSchema = z
  .object({
    pid: z.number().int().positive(),
    name: nonEmptyStringSchema,
    category: z.enum(["base", "builtin-plugin", "community-plugin"]),
    groupKey: nonEmptyStringSchema,
    groupLabel: nonEmptyStringSchema,
    cpuPercent: z.number().finite().nonnegative(),
    memoryBytes: z.number().finite().nonnegative(),
  })
  .strict();

export const resourceUsageGpuMemoryUnavailableReasonSchema = z.enum([
  "unsupported-platform",
  "no-supported-device",
  "probe-failed",
  "device-identity-unavailable",
  "metrics-unavailable",
  "invalid-measurement",
]);

const resourceUsageGpuMemoryBytesSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

const resourceUsageGpuMemoryDeviceSchema = z
  .object({
    status: z.enum(["available", "unavailable"]),
    deviceId: nonEmptyStringSchema.nullable(),
    model: nonEmptyStringSchema.nullable(),
    coreCount: z.number().int().positive().max(10_000).nullable(),
    activeBytes: resourceUsageGpuMemoryBytesSchema.nullable(),
    allocatedBytes: resourceUsageGpuMemoryBytesSchema.nullable(),
    unavailableReason: resourceUsageGpuMemoryUnavailableReasonSchema.nullable(),
  })
  .strict();

/** Runtime validation for the platform-specific GPU memory reading included in a system snapshot. */
export const resourceUsageGpuMemorySnapshotSchema = z
  .object({
    status: z.enum(["available", "partial", "unavailable"]),
    sampledAt: z.number().int().nonnegative(),
    source: z.literal("macos-agx-ioregistry-best-effort").nullable(),
    sharedSystemCapacityBytes: resourceUsageGpuMemoryBytesSchema.positive().nullable(),
    unavailableReason: resourceUsageGpuMemoryUnavailableReasonSchema.nullable(),
    devices: z.array(resourceUsageGpuMemoryDeviceSchema).max(16),
  })
  .strict()
  .superRefine((snapshot, context) => {
    const availableDevices = snapshot.devices.filter((device) => device.status === "available");
    const unavailableDevices = snapshot.devices.filter((device) => device.status === "unavailable");
    const addIssue = (path: (string | number)[], message: string) => {
      context.addIssue({ code: "custom", path, message });
    };

    if (
      snapshot.status === "available" &&
      (availableDevices.length === 0 || unavailableDevices.length > 0)
    ) {
      addIssue(["status"], "Available snapshots require only available devices.");
    }
    if (
      snapshot.status === "partial" &&
      (availableDevices.length === 0 || unavailableDevices.length === 0)
    ) {
      addIssue(["status"], "Partial snapshots require both available and unavailable devices.");
    }
    if (snapshot.status === "unavailable" && availableDevices.length > 0) {
      addIssue(["status"], "Unavailable snapshots cannot contain an available device.");
    }
    if (snapshot.status === "unavailable" && snapshot.unavailableReason === null) {
      addIssue(["unavailableReason"], "Unavailable snapshots require a reason.");
    }
    if (snapshot.status !== "unavailable" && snapshot.unavailableReason !== null) {
      addIssue(
        ["unavailableReason"],
        "Available snapshots cannot have an overall unavailable reason.",
      );
    }
    if (snapshot.devices.length === 0 && !snapshot.unavailableReason) {
      addIssue(["unavailableReason"], "An empty snapshot requires an unavailable reason.");
    }
    if (
      snapshot.source === null &&
      (snapshot.status !== "unavailable" || snapshot.devices.length > 0)
    ) {
      addIssue(["source"], "A snapshot without a source cannot contain device readings.");
    }
    if (
      snapshot.status !== "unavailable" &&
      (!snapshot.source || !snapshot.sharedSystemCapacityBytes)
    ) {
      addIssue(
        ["sharedSystemCapacityBytes"],
        "Available readings require a source and shared capacity.",
      );
    }

    const deviceIds = new Set<string>();
    snapshot.devices.forEach((device, index) => {
      if (device.status === "available") {
        if (
          !device.deviceId ||
          !device.model ||
          !device.coreCount ||
          device.activeBytes === null ||
          device.allocatedBytes === null ||
          device.unavailableReason !== null
        ) {
          addIssue(["devices", index], "Available devices require identity and measured counters.");
          return;
        }
        if (device.activeBytes > device.allocatedBytes) {
          addIssue(
            ["devices", index, "activeBytes"],
            "Active bytes cannot exceed allocated bytes.",
          );
        }
        if (
          snapshot.sharedSystemCapacityBytes !== null &&
          device.allocatedBytes > snapshot.sharedSystemCapacityBytes
        ) {
          addIssue(
            ["devices", index, "allocatedBytes"],
            "Allocated bytes cannot exceed shared system capacity.",
          );
        }
        if (deviceIds.has(device.deviceId)) {
          addIssue(["devices", index, "deviceId"], "Available device identities must be unique.");
        }
        deviceIds.add(device.deviceId);
      } else if (
        device.activeBytes !== null ||
        device.allocatedBytes !== null ||
        device.unavailableReason === null
      ) {
        addIssue(
          ["devices", index],
          "Unavailable devices require a reason and no fabricated counters.",
        );
      }
    });
  });

export const hostResourceUsageSnapshotResultResponseSchema = z
  .object({
    type: z.literal("resource-usage-snapshot-result"),
    requestId: nonEmptyStringSchema,
    sampledAt: z.number().int().nonnegative(),
    processes: z.array(hostResourceUsageProcessSchema).max(10_000),
  })
  .strict();
export type HostResourceUsageSnapshotResultResponse = z.infer<
  typeof hostResourceUsageSnapshotResultResponseSchema
>;

export const hostResponseMessageSchema = z.discriminatedUnion("type", [
  taskWindowLookupResultSchema,
  localRuntimeOwnerRequestSchema,
  taskWindowWorkspaceReadySchema,
  hostCredentialCipherRequestSchema,
  automationWebhookSecretResultSchema,
  automationLinearIssuesResultSchema,
  hostOrvletEngineRequestSchema,
  hostTrainingAgentRequestSchema,
  hostHtmlPreviewRequestSchema,
  z
    .object({ type: z.literal("database-startup-state"), state: databaseStartupStateSchema })
    .strict(),
  hostResourceUsageSnapshotResultResponseSchema,
  hostRemoteWorkspaceConnectionLogResponseSchema,
  hostRemoteWorkspaceConnectedResponseSchema,
  hostRemoteWorkspaceConnectFailedResponseSchema,
  hostRemoteWorkspaceClosedResponseSchema,
  hostLogResponseSchema,
  hostAgentProcessSpawnedResponseSchema,
  hostAgentProcessReadyResponseSchema,
  hostAgentProcessExitedResponseSchema,
  hostAgentProcessErrorResponseSchema,
  hostAgentProcessExceptionResponseSchema,
  hostAgentRunningTaskCountChangedResponseSchema,
  hostWorkspaceRunningTaskCountChangedResponseSchema,
  hostBroadcastEnvelopeSchema,
  hostBroadcastClaimRequestResponseSchema,
  hostBroadcastClaimCommitResponseSchema,
  hostBroadcastClaimReleaseResponseSchema,
  hostTaskRealtimePublishResponseSchema,
  hostTaskStreamOpPublishResponseSchema,
  hostTaskRunLeaseAcquireResponseSchema,
  hostTaskRunLeaseReleaseResponseSchema,
  hostTaskOwnerCommandRequestResponseSchema,
  hostTaskOwnerCommandResultResponseSchema,
  hostSessionMessageSendRequestedResponseSchema,
  hostSessionRouteAnnounceResponseSchema,
  hostSessionMessageDeliverResultResponseSchema,
  hostBrowserExecuteRequestResponseSchema,
  hostBrowserAttentionStateResponseSchema,
  hostBrowserTaskProfilesReleaseResponseSchema,
  hostComputerUseExecuteRequestResponseSchema,
  hostLocalMediaPreviewPathAuthorizeRequestResponseSchema,
  hostArtifactFileRegisterRequestSchema,
  hostProviderProvisioningSourceChangedResponseSchema,
  hostProviderProvisioningExecutionResultResponseSchema,
  hostCronRunResultResponseSchema,
  hostCronRunActivityResponseSchema,
  hostCronSchedulerWakeRequestResponseSchema,
  hostAutomationsPresentResponseSchema,
]);

export const orvletTaskPersistStatusSchema = z.enum(["running", "completed", "error", "stopped"]);

export const orvletPromptImageAttachmentSchema = z.object({
  kind: z.literal("image"),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative().optional(),
  dataBase64: z.string().optional(),
  localPath: z.string().optional(),
});

// Additional TypeScript Additional type video After handwritten persistence running schema not synchronized,
// session Reconstructing will reject video-containing user messages. Field and image of inline/local The reference meaning remains consistent.
export const orvletPromptVideoAttachmentSchema = z.object({
  kind: z.literal("video"),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative().optional(),
  dataBase64: z.string().optional(),
  localPath: z.string().optional(),
});

export const orvletPromptPdfAttachmentSchema = z.object({
  kind: z.literal("pdf"),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative().optional(),
  dataBase64: z.string().optional(),
  localPath: z.string().optional(),
});

export const orvletPromptFileAttachmentSchema = z.object({
  kind: z.literal("file"),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  dataBase64: z.string().optional(),
  textContent: z.string().optional(),
  localPath: z.string().optional(),
});

export const orvletPromptAttachmentSchema = z.discriminatedUnion("kind", [
  orvletPromptImageAttachmentSchema,
  orvletPromptVideoAttachmentSchema,
  orvletPromptPdfAttachmentSchema,
  orvletPromptFileAttachmentSchema,
]);

export const orvletPersistedToolCallSchema = z.object({
  toolName: z.string().optional(),
  title: z.string().optional(),
  kind: z.string().optional(),
  status: z.enum(["completed", "failed", "denied", "stopped"]).optional(),
  input: z.unknown(),
  output: z.unknown().optional(),
  error: z.string().optional(),
  raw: z.unknown().optional(),
  snapshotRefs: z
    .array(
      z.object({
        field: z.enum(["input", "output", "raw"]),
        refId: z.string(),
        hash: z.string(),
        fullBytes: z.number().int().nonnegative(),
        previewBytes: z.number().int().nonnegative(),
      }),
    )
    .optional(),
});

const orvletPersistedMessagePartSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("content"), content: z.string() }),
  z.object({ type: z.literal("thought"), content: z.string() }),
  z.object({
    type: z.literal("tool-call"),
    toolIndex: z.number().int().nonnegative(),
  }),
]);

export const orvletPersistedMessageSchema = z.object({
  id: z.string().optional(),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  timestamp: z.number().int().nonnegative(),
  model: z.string().optional(),
  characterCount: z.number().int().nonnegative().optional(),
  // Persist durationMs on assistant messages so the UI displays elapsed duration
  // across restarts rather than falling back to generic status text.
  durationMs: z.number().int().nonnegative().optional(),
  interrupted: z.boolean().optional(),
  feedback: z.enum(["like", "dislike"]).optional(),
  attachments: z.array(orvletPromptAttachmentSchema).optional(),
  tools: z.array(orvletPersistedToolCallSchema).optional(),
  thought: z.string().optional(),
  parts: z.array(orvletPersistedMessagePartSchema).optional(),
  checkpointState: z.enum(["partial"]).optional(),
  checkpointReason: z.enum(["tool_completed", "part_boundary", "periodic"]).optional(),
  checkpointUpdatedAt: z.number().int().nonnegative().optional(),
  turnIndex: z.number().int().nonnegative().optional(),
  // Snapshots require bodyRefs (content/thought -> refId) to resolve full content;
  // omitting from schema causes Zod to strip bodyRefs, breaking full content resolution.
  bodyRefs: z
    .array(
      z.object({
        field: z.enum(["content", "thought"]),
        refId: z.string(),
        hash: z.string(),
        fullBytes: z.number().int().nonnegative(),
        previewBytes: z.number().int().nonnegative(),
      }),
    )
    .optional(),
  toolSlice: z
    .object({
      persistedMessageIndex: z.number().int().nonnegative(),
      totalTools: z.number().int().nonnegative(),
      startToolIndex: z.number().int().nonnegative(),
      endToolIndexExclusive: z.number().int().nonnegative(),
    })
    .optional(),
});

export const orvletTaskGoalStatusSchema = z.enum(["active", "paused", "budget_limited", "complete"]);

export const orvletTaskTargetChangedActionSchema = z.enum([
  "set",
  "status_updated",
  "cleared",
  "usage_accounted",
  "run_started",
  "run_finished",
  "summary_updated",
]);

export const orvletTaskTargetChangedSourceSchema = z.enum(["command", "tool", "runtime"]);

export const orvletTaskGoalSchema = z.object({
  sessionID: nonEmptyStringSchema,
  targetID: nonEmptyStringSchema,
  objective: nonEmptyStringSchema,
  // 2.15.0 The previous /goal History is not written summaryTitle.
  // to read task index Old data should be completed null, otherwise the entire task list will be affected by the runtime schema to refuse.
  summaryTitle: z.string().min(1).nullable().default(null),
  status: orvletTaskGoalStatusSchema,
  tokenBudget: z.number().int().positive().nullable(),
  tokensUsed: z.number().int().nonnegative(),
  timeUsedSeconds: z.number().int().nonnegative(),
  activeInputId: nonEmptyStringSchema.nullable().optional(),
  activeRunStartedAtMs: z.number().int().nonnegative().nullable().optional(),
  activeRunLastSeenAtMs: z.number().int().nonnegative().nullable().optional(),
  time: z.object({
    created: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
  }),
});

export const orvletTaskGoalChangedPatchSchema = z.object({
  action: orvletTaskTargetChangedActionSchema,
  source: orvletTaskTargetChangedSourceSchema,
  target: orvletTaskGoalSchema.nullable(),
  previousTarget: orvletTaskGoalSchema.nullable().optional(),
});

export const orvletTaskTargetStatusSchema = orvletTaskGoalStatusSchema;
export const orvletTaskTargetSchema = orvletTaskGoalSchema;
export const orvletTaskTargetChangedPatchSchema = orvletTaskGoalChangedPatchSchema;

export const orvletTaskMetaSchema = z.object({
  taskId: nonEmptyStringSchema,
  traceId: nonEmptyStringSchema,
  title: z.string(),
  titleOverridden: z.boolean().optional(),
  workspacePath: nonEmptyStringSchema,
  workspaceIdentity: nonEmptyStringSchema.optional(),
  workspacePurpose: z.enum(["project", "conversation"]).optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  mode: orvletTaskModeSchema,
  model: z.string().optional(),
  gitBranch: z.string().min(1).max(255).optional().catch(undefined),
  pullRequests: z.array(pullRequestLinkSchema).max(20).optional().catch(undefined),
  thoughtLevel: nonEmptyStringSchema.optional(),
  runtimeEpoch: z.number().int().nonnegative().optional(),
  provider: orvletAgentProviderSchema.optional(),
  migrationSource: orvletTaskMigrationSourceSchema.optional(),
  /** How the session was started (specs/composer-resume-session.md); absent on old rows means app. */
  origin: z.enum(["app", "cli"]).optional(),
  forkedFromTaskId: nonEmptyStringSchema.optional(),
  // The task whose agent started this one (specs/nested-sessions-hierarchy.md); kept in meta_json.
  parentTaskId: nonEmptyStringSchema.optional(),
  // Row 2566: set when the parent task lives in another local folder (project) than this task; absent means the same
  // workspace. Nesting never merges workspaces: the parent is found by this workspace and the task id together.
  parentWorkspace: z.object({ workspacePath: nonEmptyStringSchema, workspaceIdentity: nonEmptyStringSchema.optional() }).optional().catch(undefined),
  siblingOrder: z.number().finite().optional(),
  // Ordered, user-confirmed review stages for opt-in app-control worker tasks.
  workerWorkflow: appControlWorkerWorkflowSchema.optional(),
  workerStartReceipt: appControlWorkerStartReceiptSchema.optional(),
  // Row 3176 task tags (specs/app-control-tools.md): written only by the task service's setTaskTags;
  // run-state snapshots never carry them, so the index keeps the stored value across syncs.
  tags: orvletTaskTagsSchema.optional(),
  // The task whose archive cascade archived this one; unarchiving that task restores only these.
  archivedWithTaskId: nonEmptyStringSchema.optional(),
  // cron automation Identity: with meta_json Together, persistence (single source) is projected when writing tasks Table of
  // cron_automation_id Indicator, to be automation Reviews session. runId It belongs automation_runs /
  // Submitted metadata, Not belonging task The table.
  cronAutomationId: nonEmptyStringSchema.optional(),
  // Legacy persisted marker from the retired hosted idle-time dispatch feature. It is no longer
  // written by any runtime, but existing task databases still carry it, so the field stays readable
  // and is never rewritten or deleted.
  offPeakTaskId: nonEmptyStringSchema.optional(),
  historyPurgePending: z.boolean().optional(),
  unreadAt: z.number().int().nonnegative().optional(),
  // Opaque revision of the read/unread receipt (ledger row 1840); the index column is the source, never meta_json.
  readRevision: z.string().max(40).optional(),
  // User-set done flag (specs/task-quick-actions.md §3); 0 = explicitly not completed.
  completedAt: z.number().int().nonnegative().optional(),
  status: orvletTaskPersistStatusSchema.optional(),
  lastError: z
    .object({
      code: z.string().optional(),
      detail: z.string().optional(),
      message: z.string().min(1),
      traceId: nonEmptyStringSchema.optional(),
      taskId: nonEmptyStringSchema.optional(),
      attribution: errorAttributionSchema.optional(),
    })
    .optional(),
  changeSummary: z
    .object({
      fileCount: z.number().int().nonnegative(),
      added: z.number().int().nonnegative(),
      removed: z.number().int().nonnegative(),
      files: z.array(
        z.object({
          path: z.string(),
          added: z.number().int().nonnegative(),
          removed: z.number().int().nonnegative(),
          writeCount: z.number().int().positive(),
          lastTurnIndex: z.number().int().nonnegative(),
        }),
      ),
    })
    .optional(),
  target: orvletTaskGoalSchema.nullable().optional(),
  providerBrand: z.string().optional(),
  startupPhase: z.string().optional(),
  parkedOnSubagents: z.boolean().optional(),
  activeSubagentCount: z.number().int().nonnegative().optional(),
});

export const orvletTaskIndexEntrySchema = z.object({
  workspaceHash: nonEmptyStringSchema,
  taskId: nonEmptyStringSchema,
});

export const orvletPinnedTasksFileSchema = z.object({
  version: z.literal("1"),
  tasks: z.array(orvletTaskIndexEntrySchema),
});

const orvletPersistedFileSnapshotSchema = z.object({
  path: z.string(),
  beforeContent: z.string().nullable(),
  afterContent: z.string(),
  writeCount: z.number().int().positive(),
  contentRefs: z
    .array(
      z.object({
        field: z.enum(["beforeContent", "afterContent"]),
        refId: z.string(),
        hash: z.string(),
        fullBytes: z.number().int().nonnegative(),
        previewBytes: z.number().int().nonnegative(),
      }),
    )
    .optional(),
});

const orvletPersistedFileChangeSchema = z.object({
  turnIndex: z.number().int().nonnegative(),
  snapshots: z.array(orvletPersistedFileSnapshotSchema),
  fileState: z.enum(["applied", "reverted"]).optional(),
});

const orvletPersistedTurnCheckpointSchema = z.object({
  turnIndex: z.number().int().nonnegative(),
  baseFileCheckpointId: nonEmptyStringSchema,
  resultFileCheckpointId: nonEmptyStringSchema.optional(),
});

export const orvletSessionFileSchema = z.object({
  meta: orvletTaskMetaSchema,
  messages: z.array(orvletPersistedMessageSchema),
  fileChanges: z.array(orvletPersistedFileChangeSchema).optional(),
  turnCheckpoints: z.array(orvletPersistedTurnCheckpointSchema).optional(),
});
