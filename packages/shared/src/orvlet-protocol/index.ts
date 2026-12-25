import { hybridLoadSchema } from "../hybrid-routing.js";
import { tasteInstructionSnapshotSchema } from "../taste-reply-attribution.js";
import { scheduledTaskReservationSchema } from "../scheduled-delivery.js";
import { PROMPT_CACHE_MISS_LIMIT, promptCacheMissUsageSchema } from "../session-debug.js";
import { mcpServerSandboxSchema } from "../mcp-sandbox.js";
import { PLUGIN_MENTION_ITEMS_MAX, pluginMentionItemSchema } from "../plugin-mention-items.js";
import { mcpStartupAndOutputFieldsShape } from "../mcp-server-limits.js";
import {
  databaseStartupErrorCodeSchema,
  databaseStartupErrorDetailsSchema,
  databaseMigrationFactsSchema,
} from "../database-startup.js";
/* oxlint-disable eslint(max-lines) -- The Orvlet Protocol schema requires a single exported document so apps and agents can share the same protocol contract. */
// ── Legacy protocol removal boundary ──────────────────────
// The remaining ~257 exports are from the old Orvlet Protocol contract methods, request/response/event schemas,
// session/workspace state snapshot type definitions (orvlet-protocol-legacy-types.ts).
// Removed dead words (words + schema + both sides implemented): session/steer, session/rewind,
// session/rewindCascade, session/previewFileRewind, session/applyFileRewind,
// prompt/enhance (all of them, including the promptEnhanceResult notification), plugins/marketplace/list;
// session/fork: the client chain has been deleted (op+schema remain = v4 forkSessionAtMessage consumers).
// Consumers: old services (orvletProtocolClient/orvletAgent/orvletAgentService/orvletSession*),
// CLI bootstrap: the old protocol server (orvlet-protocol/server-operations, plugins, session-mapper, etc.),
// UI: the old project (orvletSessionProjection read path).
// When the old protocol client/server group is deleted, this file is deleted entirely.
// External zero-consumption schemas that still survive have joint internal dependencies; they are handled with the host document and are not deleted separately.
import { bashOutputDisplaySchema } from "../bash-output-display.js";
import { requestTaskPresetsSchema } from "../task-tuning.js";
import {
  attachmentTokenBudgetSchema,
  contextHandoffMaxCharsSchema,
  autoCompactStrategySchema,
  autoCompactThresholdPercentSchema,
} from "../auto-compact-preferences.js";
export * from "./compactionPreferences.js";
// Background detail sharing: simple read-only response schema, not carrying commands or timetable data.
export * from "../background-bash-output.js";
import { executionOutputPreviewSchema } from "../execution-output-preview.js";
import { z } from "zod";
import { githubInternalReferenceSchema, githubReferenceDocumentSchema } from "../internal-references.js";
import { computerUseCommandSchema, computerUseExecuteResultSchema } from "../computerUse.js";
import { mainAgentProfileIdSchema } from "../agent-profiles.js";
import { permissionProfileRequestSchema } from "../permission-profiles.js";
import { appleDataRuntimePreferenceSchema } from "../appleConnectors.js";
import { webSearchRuntimePreferenceSchema } from "../web-search.js";
import { phoneControlRuntimePreferenceSchema } from "../phone-control.js";
import { imageGenerationRuntimePreferenceSchema } from "../engine-images.js";
import { mediaGenerationRuntimePreferenceSchema } from "../media-studio.js";
import { accountConnectorsRuntimePreferenceSchema } from "../account-connectors/protocol.js";
import { promptInjectionRuntimePreferenceSchema } from "../prompt-injection.js";
import { gitAgentPolicySchema } from "../git-agent-policy.js";
import { inheritedContextBundleSchema } from "../config-inheritance/schema.js";
import { projectMcpApprovalInfoSchema } from "../project-mcp-approval.js";
export * from "../process-diagnostic.js";
// MCP Apps host → CLI methods (specs/mcp-apps.md).
export * from "./mcpApps.js";
export * from "./liveArtifacts.js";
export * from "./mcpResources.js";
// MCP tool inspector in Settings (specs/mcp-server-mode.md).
export * from "./mcpInspect.js";
// Settings → Memory review and revisions (specs/memory-review-corrections.md).
export * from "./memoryReview.js";
// Deleting a task's history in the owning agent (specs/task-history-deletion.md).
export * from "./taskHistory.js";
// Project permission rules and the rule tester (specs/tool-approvals.md).
export * from "./permissionRules.js";
// Settings → Extensions (specs/extensions.md).
export * from "./extensions.js";
export * from "./convene-council.js";
import { errorAttributionSchema } from "../orvlet-protocol-v4/snapshot.js";
import { modelSelectionSchema } from "../model-selection.js";
import { completeModelPropertiesDataSchema } from "../model-config.js";
import { modelExecutionSchema } from "../model-execution.js";
import { APP_USAGE_RANGES, appUsageSnapshotSchema } from "../usage-stats.js";
// browser-use command/result contract has a single source: agent construction, protocol inspection, and the main executor share the same schema.
import { browserClientModeSchema, browserCommandSchema } from "../browser-use/commands.js";
import {
  browserBackendListResultSchema,
  browserSessionContextKindSchema,
} from "../browser-use/backend.js";
import { browserCommandResultSchema } from "../browser-use/result.js";
import { browserAccountActionApprovalSchema } from "../browser-use/account-action.js";
import { orvletTaskModeSchema } from "../orvlet-task-mode-schema.js";
import {
  orvletDeliveryKindSchema,
  orvletMessageVisibilitySchema,
  orvletSyntheticUserMessageSourceSchema,
  orvletWorkspaceRefSchema,
  orvletPermissionDecisionSchema,
  orvletPermissionResponseSchema,
  orvletPermissionUpdateSchema,
  orvletSessionModeSchema,
  orvletSessionStatusSchema,
  orvletSessionKindSchema,
  orvletSessionGoalSchema,
  orvletSessionGoalVerificationSchema,
  orvletSessionGoalVerificationTimelineSchema,
  orvletInteractionRequestOriginSchema,
  orvletToolStateSchema,
  orvletSessionApiRetryStatusSchema,
  orvletSessionContextUsageSchema,
  orvletSessionInfoSchema,
  orvletSessionRuntimeStateSchema,
  orvletMessageWithPartsSchema,
  orvletMessagePartSchema,
} from "../orvlet-protocol-legacy-types.js";

export {
  hookExecutionProjectionSchema,
  hookInvocationRowSchema,
  type HookExecutionProjection,
  type HookInvocationRow,
} from "../orvlet-protocol-v4/rows.js";

export const ORVLET_PROTOCOL_NAME = "Orvlet Protocol" as const;
export const ORVLET_PROTOCOL_VERSION = 1 as const;
// V4 wire and legacy The main agreement exists; it is forbidden to V4 physical framing Rewrite legacy The version.
export const ORVLET_PROTOCOL_V4_WIRE_VERSION = 3 as const;
export const orvletRuntimeCapabilitiesSchema = z.object({
  independentPlanState: z.boolean().optional(),
  // Temporary chats (specs/temporary-chat.md); absent on older agents, which then refuse them.
  temporarySessions: z.boolean().optional(),
  // External ACP agents (specs/external-agents.md); absent on older agents, which then refuse them.
  externalAgents: z.boolean().optional(),
  // Main-agent profiles (specs/agent-profiles.md); an older agent would drop the profile and run unrestricted.
  agentProfiles: z.boolean().optional(),
  // Permission profiles (specs/permission-profiles.md); an older agent would drop the profile and
  // run the task with the project settings, so the Host refuses a profiled task instead.
  permissionProfiles: z.boolean().optional(),
  // Automation fields the agent accepts (specs/model-cost-and-budgets.md "Automation budget"); an
  // older agent's strict automation schema rejects them, so the Host omits them unless advertised.
  automationBudget: z.boolean().optional(),
  automationEventTrigger: z.boolean().optional(),
  // The `eventTrigger` kinds the agent's strict schema accepts; the Host leaves out any other trigger.
  automationEventTriggerKinds: z.array(z.string().min(1).max(64)).max(64).optional(),
});

/**
 * Event trigger kinds an agent accepted before it advertised `automationEventTriggerKinds`
 * (specs/model-cost-and-budgets.md "Automation budget").
 */
export const ORVLET_AGENT_LEGACY_AUTOMATION_EVENT_TRIGGER_KINDS = [
  "github-checks-failed",
  "review-submitted",
  "file-changed",
  "comment-command",
  "pull-request-opened",
  "script-watcher",
  "webhook",
  "mcp-event",
] as const;

/** Event trigger kinds this build's agent accepts in an automation's `eventTrigger`. */
export const ORVLET_AGENT_AUTOMATION_EVENT_TRIGGER_KINDS = [
  ...ORVLET_AGENT_LEGACY_AUTOMATION_EVENT_TRIGGER_KINDS,
  "github-pull-request-webhook",
] as const;
export const orvletProtocolErrorCodes = {
  sessionUnavailable: -32004,
} as const;

const nonEmptyString = z.string().trim().min(1);
const jsonObjectSchema = z.record(z.string(), z.unknown());
const timestampMsSchema = z.number().int().nonnegative();
const protocolInstantSchema = z.union([timestampMsSchema, nonEmptyString, z.date()]);

// Tool result display No model text budget The limitation; Node REPL The picture must be Agent/App The agreement border
// Make a strict length, avoid screens continuous or replayable The news extends to unlimited load.
export const orvletNodeReplImageToolResultDisplaySchema = z
  .object({
    kind: z.literal("node_repl_images"),
    images: z
      .array(
        z
          .object({
            base64: z
              .string()
              .min(1)
              .max(200 * 1024),
            mimeType: z.string().regex(/^image\/[a-z0-9.+-]+$/iu),
          })
          .strict(),
      )
      .min(1)
      .max(2),
    truncated: z.boolean().optional(),
    source: z.literal("browser_turn_end").optional(),
  })
  .strict();

// The same: CreateWorkflow Diagnosis of the type of examination display The trail must be long at the agreement border
// Avoid large number of diagnoses continuous/replayable The news extends to unlimited load.
// causalityGraph The output boundary of the tool is limited to the long, here the mirror is the same set of upper boundaries (with v4 rows to be consistent).
// The dictionary of the picture is intentionally small: step The card + actor The road + The Flag ( runs after, `back` Only to the back)+
// Return to the item tag. analytics kind / certainty / exact / region Not to load.
// The name is formed only when running (`` agent(`The researchers ${i + 1}`) ``)Time static can get the form: the first hole before
// Number of words ( head)After the last hole ( tail). At least one is present, both trim and with real character.
// Bug repair: these two fields are 0a8b059f40 fall into contracts and v4
// the mirror, v3 this error — .strict()
// The workflow with the input name will make the whole workflow display Verification fails, the whole piece of the picture disappears, so here must be with v4 matched by field.
const orvletWorkflowNamePatternSchema = z
  .object({
    head: z.string().min(1).max(128).optional(),
    tail: z.string().min(1).max(128).optional(),
  })
  .strict();

// one side = runs after; step The side and the side of the stage,`back` Sign the circle back.
const orvletWorkflowEdgeSchema = z
  .object({
    from: z.string().min(1).max(64),
    to: z.string().min(1).max(64),
    back: z.literal(true).optional(),
  })
  .strict();

const orvletCreateWorkflowCausalityGraphDisplaySchema = z
  .object({
    steps: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64),
            kind: z.enum(["ask", "world-read"]),
            label: z.string().min(1).max(128),
            // The Union `agent()` receiver let label When it falls to the bottom of the line, the name is in a static form.
            labelPattern: orvletWorkflowNamePatternSchema.optional(),
            line: z.number().int().positive().optional(),
            column: z.number().int().positive().optional(),
            lane: z.string().min(1).max(64),
            lanes: z.array(z.string().min(1).max(64)).max(32).optional(),
            // Opening the site id, appeared only now may-set on the copy of the road opened (real-time connectivity key covered);
            // The field is additive Not to carry the old load as often passed .strict().
            source: z.string().min(1).max(64).optional(),
            // The author uses `phase("…")` The stage of the mark.
            // with the picture phases / phaseEdges / exits All present or absent.
            phase: z.string().min(1).max(64).optional(),
            repeat: z.enum(["stack", "serial"]).optional(),
          })
          .strict(),
      )
      .max(64),
    lanes: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64),
            name: z.string().min(1).max(128).optional(),
            // `name` The absence agent() The primary is the static shape of the template string with a hole; and name and the opposite.
            namePattern: orvletWorkflowNamePatternSchema.optional(),
            line: z.number().int().positive().optional(),
            column: z.number().int().positive().optional(),
          })
          .strict(),
      )
      .max(32),
    // Participants and communications; mirror v4.
    participants: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64),
            phase: z.string().min(1).max(64),
            lane: z.string().min(1).max(64),
            steps: z.array(z.string().min(1).max(64)).min(1).max(64),
            member: z
              .object({ index: z.number().int().nonnegative(), of: z.number().int().positive() })
              .strict()
              .optional(),
            many: z.literal(true).optional(),
          })
          .strict(),
      )
      .max(64),
    handoffs: z
      .array(
        orvletWorkflowEdgeSchema
          .extend({ types: z.array(z.string().min(1).max(128)).min(1).max(8).optional() })
          .strict(),
      )
      .max(256),
    // Stage Dictionary: The author applies the grouping structure, the main image takes it as a nod phaseEdges / exits / Step.phase
    // All or nothing — zero sign screenshots are absent UI returning
    // according to this step / the road view: zero membership stage is
    // also on the table.
    // `unphased` none name, Showing the name UI and localized.
    phases: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64),
            name: z.string().min(1).max(128).optional(),
            line: z.number().int().positive().optional(),
            column: z.number().int().positive().optional(),
            // The other stages of running are still in this stage (their strand not yet join), The phase of order, not containing itself,
            // The absence of space time. Is the nod fact and not the side —
            // controls are not transferred from there, so don’t enter
            // phaseEdges.
            // The time axis thus divides neighboring phases into a crossed "band", and the sidebar mini orbit is drawn as double lines.
            alongside: z.array(z.string().min(1).max(64)).min(1).max(32).optional(),
          })
          .strict(),
      )
      .max(32)
      .optional(),
    phaseEdges: z.array(orvletWorkflowEdgeSchema).max(128).optional(),
    // The control flow can complete normally in the following phase (the phase view's "phase" → returns the "wire"; within the group it can be an empty array).
    exits: z.array(z.string().min(1).max(64)).max(32).optional(),
    sink: z.array(z.string().min(1).max(64)).max(64).optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

export const orvletCreateWorkflowToolResultDisplaySchema = z
  .object({
    kind: z.literal("create_workflow"),
    ok: z.boolean(),
    errorCount: z.number().int().nonnegative(),
    diagnostics: z
      .array(
        z
          .object({
            line: z.number().int().nonnegative(),
            column: z.number().int().nonnegative(),
            code: z.number().int().nonnegative(),
            message: z.string().min(1).max(2_048),
          })
          .strict(),
      )
      .max(100),
    causalityGraph: orvletCreateWorkflowCausalityGraphDisplaySchema.optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

const orvletToolResultObjectSchema = jsonObjectSchema.superRefine((result, context) => {
  const display = result.display;
  if (typeof display !== "object" || display === null || Array.isArray(display)) {
    return;
  }
  const kind = (display as Record<string, unknown>).kind;
  const schemaByKind: Record<string, z.ZodTypeAny> = {
    node_repl_images: orvletNodeReplImageToolResultDisplaySchema,
    create_workflow: orvletCreateWorkflowToolResultDisplaySchema,
    bash_output: bashOutputDisplaySchema,
  };
  const schema = typeof kind === "string" ? schemaByKind[kind] : undefined;
  if (!schema) return;
  const parsed = schema.safeParse(display);
  if (parsed.success) return;
  for (const issue of parsed.error.issues) {
    context.addIssue({ ...issue, path: ["display", ...issue.path] });
  }
});

export const orvletProtocolRequestIdSchema = z.union([z.string(), z.number().int()]);
export type OrvletProtocolRequestId = z.infer<typeof orvletProtocolRequestIdSchema>;

export const orvletProtocolTraceSchema = z
  .object({
    traceparent: nonEmptyString.optional(),
    traceId: nonEmptyString.optional(),
    parentId: nonEmptyString.optional(),
    spanId: nonEmptyString.optional(),
  })
  .strict();
export type OrvletProtocolTrace = z.infer<typeof orvletProtocolTraceSchema>;

export const orvletProtocolRequestSchema = z
  .object({
    id: orvletProtocolRequestIdSchema,
    method: nonEmptyString,
    params: z.unknown().optional(),
    trace: orvletProtocolTraceSchema.optional(),
  })
  .strict();
export type OrvletProtocolRequest = z.infer<typeof orvletProtocolRequestSchema>;

export const orvletProtocolNotificationSchema = z
  .object({
    method: nonEmptyString,
    params: z.unknown().optional(),
    trace: orvletProtocolTraceSchema.optional(),
  })
  .strict();
export type OrvletProtocolNotification = z.infer<typeof orvletProtocolNotificationSchema>;

export const orvletProtocolResponseSchema = z
  .object({
    id: orvletProtocolRequestIdSchema,
    result: z.unknown(),
  })
  .strict();
export type OrvletProtocolResponse = z.infer<typeof orvletProtocolResponseSchema>;

export const orvletProtocolErrorSchema = z
  .object({
    id: orvletProtocolRequestIdSchema,
    error: z
      .object({
        code: z.number().int(),
        message: nonEmptyString,
        data: z.unknown().optional(),
      })
      .strict(),
  })
  .strict();
export type OrvletProtocolError = z.infer<typeof orvletProtocolErrorSchema>;

export const orvletProtocolMessageSchema = z.union([
  orvletProtocolRequestSchema,
  orvletProtocolNotificationSchema,
  orvletProtocolResponseSchema,
  orvletProtocolErrorSchema,
]);
export type OrvletProtocolMessage = z.infer<typeof orvletProtocolMessageSchema>;

export const orvletProtocolNotifications = {
  storageStartup: "startup/storageState",
  providerRuntimeHeadersCancelled: "interaction/providerRuntimeHeadersCancelled",
  // The physical model request that held a local endpoint lease finished (specs/ollama-endpoint-pools.md).
  providerEndpointLeaseReleased: "interaction/providerEndpointLeaseReleased",
  appControlCancelled: "interaction/appControlCancelled",
  conveneCouncilCancelled: "interaction/conveneCouncilCancelled",
  // The agent gave up on an `interaction/embedTexts` request (specs/memory-auto-recall.md).
  embedTextsCancelled: "interaction/embedTextsCancelled",
  // Streamed text of a workspace/generateText request with streamDeltas (specs/inline-prompt-editing.md).
  workspaceGenerateTextDelta: "workspace/generateTextDelta",
} as const;

export const orvletWorkspaceGenerateTextDeltaSchema = z
  .object({ operationId: z.string().min(1), delta: z.string() })
  .strict();
export type OrvletWorkspaceGenerateTextDelta = z.infer<typeof orvletWorkspaceGenerateTextDeltaSchema>;

/** Start control independently task stream; Database identity cannot bear the route/The proof. */
export const orvletStorageStartupStateSchema = z
  .object({
    schemaVersion: z.literal(1),
    attemptId: z.string().min(1).max(128),
    sequence: z.number().int().positive(),
    databaseId: z.string().min(1).max(128),
    databaseKind: z.enum(["session", "tasks-index"]),
    phase: z.enum(["checking", "waiting_for_lock", "migrating", "committing", "ready", "failed"]),
    // Included in the lock, version SQL The previous option lastAppliedMigrationId; Old notifications are still available.
    migration: databaseMigrationFactsSchema.optional(),
    elapsedMs: z.number().nonnegative().finite(),
    completed: z.number().int().nonnegative().optional(),
    total: z.number().int().nonnegative().optional(),
    errorCode: databaseStartupErrorCodeSchema.optional(),
    ...databaseStartupErrorDetailsSchema.shape,
  })
  .strict()
  .superRefine((state, context) => {
    if (state.phase === "failed" && !state.errorCode)
      context.addIssue({ code: "custom", message: "failed requires errorCode" });
  });
export type OrvletStorageStartupState = z.infer<typeof orvletStorageStartupStateSchema>;

export const BASH_RESOURCE_SAMPLE_INTERVAL_MS = 15_000;
export const BASH_RESOURCE_MAX_SAMPLES = 20;

export const orvletProcessChildProcessesParamsSchema = z.object({}).strict();
export const orvletProcessChildProcessSchema = z
  .object({
    pid: z.number().int().positive(),
    serverName: nonEmptyString,
    mcpSource: z.enum(["builtin", "plugin", "custom"]),
    /** bundled/The third party plugins (`plugin:<name>:<key>` of name, or official host MCP the corresponding plugins); custom none */
    pluginName: nonEmptyString.optional(),
  })
  .strict();
export const orvletProcessChildProcessesResultSchema = z
  .object({
    processes: z.array(orvletProcessChildProcessSchema).max(10_000),
  })
  .strict();
export type OrvletProcessChildProcess = z.infer<typeof orvletProcessChildProcessSchema>;
export type OrvletProcessChildProcessesResult = z.infer<
  typeof orvletProcessChildProcessesResultSchema
>;

export type OrvletDeliveryKind = z.infer<typeof orvletDeliveryKindSchema>;
// TurnStarted with permanent message must be shared with the same source dictionary; otherwise live event can pass through cold
// message in app/agent The boundaries were rejected and caused continuous/replayable Language is divided.
const orvletTurnInputSourceSchema = orvletSyntheticUserMessageSourceSchema;
export const orvletSessionPersistenceSchema = z.enum(["immediate", "deferred"]);
export type OrvletSessionPersistence = z.infer<typeof orvletSessionPersistenceSchema>;
export type OrvletWorkspaceRef = z.infer<typeof orvletWorkspaceRefSchema>;
export const orvletPermissionOptionSchema = z
  .object({
    optionId: nonEmptyString,
    kind: nonEmptyString,
    name: nonEmptyString,
    description: z.string().optional(),
    response: orvletPermissionResponseSchema,
  })
  .strict();

const orvletProtocolMcpEntrySchema = z
  .object({
    name: nonEmptyString,
    value: z.string(),
  })
  .strict();

const orvletProtocolMcpOAuthSchema = z.union([
  z
    .object({
      type: z.literal("client_credentials"),
      clientId: nonEmptyString,
      clientSecret: nonEmptyString.optional(),
      privateKey: z.union([nonEmptyString, z.record(z.string(), z.unknown())]).optional(),
      algorithm: nonEmptyString.optional(),
      jwtLifetimeSeconds: z.number().int().positive().max(3600).optional(),
      expectedIssuer: nonEmptyString.optional(),
      clientName: nonEmptyString.optional(),
      scope: z.string().optional(),
    })
    .strict()
    .refine(
      (value) =>
        Boolean(value.clientSecret) ||
        (value.privateKey !== undefined && typeof value.algorithm === "string"),
      "client_credentials OAuth requires clientSecret or privateKey with algorithm",
    ),
  z
    .object({
      type: z.literal("authorization_code"),
      clientId: nonEmptyString.optional(),
      clientSecret: nonEmptyString.optional(),
      clientName: nonEmptyString.optional(),
      redirectPath: nonEmptyString.optional(),
      clientMetadataUrl: nonEmptyString.optional(),
      scope: z.string().optional(),
      sendScopeOnRefresh: z.boolean().optional(),
      // specs/mcp-oauth-storage.md, "Sign-in consent".
      signInConsent: z.enum(["ask", "allowed"]).optional(),
    })
    .strict(),
]);

export const orvletProtocolMcpServerSchema = z.union([
  z
    .object({
      name: nonEmptyString,
      command: nonEmptyString,
      args: z.array(z.string()),
      env: z.array(orvletProtocolMcpEntrySchema),
      isolation: z.enum(["session", "workspace"]).optional(),
      protocolVersion: z.enum(["legacy", "auto", "2026-07-28"]).optional(),
      timeoutMs: z.number().int().positive().optional(),
      sandbox: mcpServerSandboxSchema.optional(),
      ...mcpStartupAndOutputFieldsShape,
    })
    .strict(),
  z
    .object({
      name: nonEmptyString,
      type: z.enum(["http", "sse"]),
      url: nonEmptyString,
      headers: z.array(orvletProtocolMcpEntrySchema),
      oauth: orvletProtocolMcpOAuthSchema.optional(),
      isolation: z.enum(["session", "workspace"]).optional(),
      protocolVersion: z.enum(["legacy", "auto", "2026-07-28"]).optional(),
      timeoutMs: z.number().int().positive().optional(),
      ...mcpStartupAndOutputFieldsShape,
    })
    .strict(),
]);
/** A recipe run's tool limit and added MCP servers (specs/recipes.md). */
export const orvletRecipeLimitsSchema = z
  .object({
    toolAllowlist: z.array(nonEmptyString).min(1).max(200).optional(),
    mcpServers: z.array(orvletProtocolMcpServerSchema).min(1).max(10).optional(),
  })
  .strict()
  .refine((limits) => limits.toolAllowlist !== undefined || limits.mcpServers !== undefined, {
    message: "recipe limits need a tool list or servers",
  });
export type OrvletRecipeLimits = z.infer<typeof orvletRecipeLimitsSchema>;

export type OrvletProtocolMcpServer = z.infer<typeof orvletProtocolMcpServerSchema>;

export const orvletMcpServerStatusKindSchema = z.enum([
  "connecting",
  "connected",
  "disabled",
  "disconnected",
  "failed",
  "untrusted",
]);
export const MCP_SERVER_FAILURE_KINDS = [
  "config_invalid",
  "runtime_unavailable",
  "process_start_failed",
  "network_unreachable",
  "connection_timeout",
  "protocol_negotiation_failed",
  "tool_list_failed",
  "unexpected_disconnect",
  "oauth_authorization_failed",
  // The server asks for an OAuth sign-in that the user has not allowed yet (specs/mcp-presets.md).
  "oauth_consent_required",
  "not_authenticated",
  "server_not_found",
  "server_unavailable",
  "rate_limited",
  "server_internal_error",
  "protocol_error",
  "status_unavailable",
  "connection_failed",
] as const;
export const mcpServerFailureKindSchema = z.enum(MCP_SERVER_FAILURE_KINDS);
export type McpServerFailureKind = z.infer<typeof mcpServerFailureKindSchema>;
export const orvletMcpServerStatusSnapshotSchema = z
  .object({
    status: orvletMcpServerStatusKindSchema,
    transport: z.enum(["stdio", "http", "sse"]),
    toolCount: z.number().int().nonnegative(),
    /** Tools the server lists that its allow or deny list hides (specs/mcp-tool-filters-and-timeouts.md). */
    hiddenToolCount: z.number().int().positive().optional(),
    updatedAt: nonEmptyString,
    error: z.string().optional(),
    failureKind: mcpServerFailureKindSchema.optional(),
    serverRequestId: nonEmptyString.optional(),
    protocolEra: z.enum(["legacy", "modern"]).optional(),
    /** A failed stdio server's sanitized stderr tail (specs/mcp-fix-with-agent.md). */
    stderrTail: z.string().max(2_000).optional(),
    // specs/tool-approvals.md "Project MCP servers": a server declared by the project's files.
    projectApproval: projectMcpApprovalInfoSchema.optional(),
    authorization: z
      .object({
        type: z.literal("oauth_authorization_code"),
        authorizationUrl: nonEmptyString,
        startedAt: nonEmptyString,
      })
      .strict()
      .optional(),
  })
  .strict();
export type OrvletMcpServerStatusSnapshot = z.infer<typeof orvletMcpServerStatusSnapshotSchema>;

export const orvletMcpListModeSchema = z.enum(["connect", "status"]);
export type OrvletMcpListMode = z.infer<typeof orvletMcpListModeSchema>;

export const orvletMcpListParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    mcpServers: z.array(orvletProtocolMcpServerSchema).optional(),
    mode: orvletMcpListModeSchema.default("connect"),
  })
  .strict();
export const orvletMcpListResultSchema = z
  .object({
    statuses: z.record(z.string(), orvletMcpServerStatusSnapshotSchema),
  })
  .strict();
export type OrvletMcpListResult = z.infer<typeof orvletMcpListResultSchema>;

export const orvletSessionImportMessageSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    content: z.string(),
    timestamp: timestampMsSchema.optional(),
  })
  .strict();
export type OrvletSessionImportMessage = z.infer<typeof orvletSessionImportMessageSchema>;

export const orvletSessionImportHistorySchema = z.discriminatedUnion("source", [
  z
    .object({
      source: z.literal("claudeCode"),
      title: z.string().optional(),
      createdAt: timestampMsSchema.optional(),
      updatedAt: timestampMsSchema.optional(),
      messages: z.array(orvletSessionImportMessageSchema).min(1),
    })
    .strict(),
  // A task bundle or another tool's session file the user imported (specs/task-bundles.md). The
  // Host converts the validated bundle to messages; nothing in it runs or is approved.
  z
    .object({
      source: z.literal("taskBundle"),
      title: z.string().max(600).optional(),
      createdAt: timestampMsSchema.optional(),
      updatedAt: timestampMsSchema.optional(),
      messages: z.array(orvletSessionImportMessageSchema).min(1).max(10_001),
    })
    .strict(),
  z
    .object({
      source: z.literal("sharedContext"),
      title: z.string().trim().min(1),
      createdAt: timestampMsSchema.optional(),
      markdown: z.string().min(1),
      provenance: z
        .object({
          shareId: z.string().trim().min(1),
          contextId: z.string().trim().min(1).optional(),
          shareUrl: z.string().url().optional(),
          status: z.enum(["pending", "reserved", "attached", "discarded"]).optional(),
          projectionSha256: z.string().regex(/^[0-9a-f]{64}$/u),
          artifactSetSha256: z.string().regex(/^[0-9a-f]{64}$/u),
          formatterVersion: z.literal(1),
          markdownSha256: z.string().regex(/^[0-9a-f]{64}$/u),
          installedArtifacts: z.array(
            z
              .object({
                artifactId: z.string().trim().min(1),
                workspaceRelativePath: z.string().trim().min(1),
              })
              .strict(),
          ),
        })
        .strict(),
    })
    .strict(),
]);
export type OrvletSessionImportHistory = z.infer<typeof orvletSessionImportHistorySchema>;

export const orvletThoughtLevelOptionSchema = z
  .object({
    value: nonEmptyString,
    label: nonEmptyString,
    description: z.string().optional(),
  })
  .strict();
export const orvletModelReasoningOptionsSchema = z
  .object({
    levels: z.array(orvletThoughtLevelOptionSchema),
    defaultLevel: nonEmptyString.optional(),
  })
  .strict();
export type OrvletModelReasoningOptions = z.infer<typeof orvletModelReasoningOptionsSchema>;

export const orvletModelFormatPropertiesSchema = completeModelPropertiesDataSchema.pick({
  inputFormat: true,
  outputFormat: true,
});
export type OrvletModelFormatProperties = z.infer<typeof orvletModelFormatPropertiesSchema>;

export const orvletModelOptionSchema = z
  .object({
    ref: modelSelectionSchema,
    label: nonEmptyString,
    providerLabel: nonEmptyString.optional(),
    description: z.string().optional(),
    contextWindow: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    reasoning: orvletModelReasoningOptionsSchema.optional(),
    properties: orvletModelFormatPropertiesSchema,
    disabledReason: z.string().optional(),
  })
  .strict();
export type OrvletModelOption = z.infer<typeof orvletModelOptionSchema>;

export type OrvletSessionMode = z.infer<typeof orvletSessionModeSchema>;
export type OrvletSessionKind = z.infer<typeof orvletSessionKindSchema>;
export type OrvletSessionGoal = z.infer<typeof orvletSessionGoalSchema>;

export const orvletSessionTodoItemSchema = z
  .object({
    content: nonEmptyString,
    status: z.enum(["pending", "in_progress", "completed"]),
    priority: z.enum(["high", "medium", "low"]),
  })
  .strict();
export const orvletSessionGoalStatsSchema = z
  .object({
    timeUsedSeconds: z.number().int().nonnegative(),
    tokensUsed: z.number().int().nonnegative(),
    tokenBudget: z.number().int().positive().nullable(),
    contextUsed: z.number().int().nonnegative(),
    contextWindow: z.number().int().nonnegative(),
    toolCallCount: z.number().int().nonnegative(),
    iterationCount: z.number().int().nonnegative(),
  })
  .strict();
export type OrvletSessionGoalStats = z.infer<typeof orvletSessionGoalStatsSchema>;
export type OrvletSessionGoalVerification = z.infer<typeof orvletSessionGoalVerificationSchema>;
export type OrvletSessionGoalVerificationTimeline = z.infer<
  typeof orvletSessionGoalVerificationTimelineSchema
>;

export const orvletSessionTodoGroupSchema = z
  .object({
    id: nonEmptyString,
    source: z.enum(["goal_iteration", "session"]),
    goalIteration: z.number().int().positive().optional(),
    targetId: nonEmptyString.optional(),
    startedAt: timestampMsSchema.optional(),
    updatedAt: timestampMsSchema.optional(),
    todos: z.array(orvletSessionTodoItemSchema),
  })
  .strict();
export type OrvletSessionTodoGroup = z.infer<typeof orvletSessionTodoGroupSchema>;

export const orvletSessionSettingsStateSchema = z
  .object({
    model: z
      .object({
        // Unlinked is a legal recovery state; it is not possible to falsify models or block history readings to meet the agreement.
        current: modelSelectionSchema.optional(),
        available: z.array(orvletModelOptionSchema),
        lastUsed: modelSelectionSchema.optional(),
      })
      .strict(),
    thoughtLevel: z
      .object({
        enabled: z.boolean(),
        current: nonEmptyString.optional(),
        defaultLevel: nonEmptyString.optional(),
        available: z.array(orvletThoughtLevelOptionSchema),
      })
      .strict(),
    mode: z
      .object({
        current: orvletSessionModeSchema,
      })
      .strict(),
    permission: z
      .object({
        mode: orvletSessionModeSchema.optional(),
        rulesRevision: z.number().int().nonnegative().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type OrvletSessionSettingsState = z.infer<typeof orvletSessionSettingsStateSchema>;
export const orvletPendingPermissionSchema = z
  .object({
    requestId: nonEmptyString,
    toolCallId: nonEmptyString,
    toolName: nonEmptyString,
    reason: z.string(),
    riskLevel: z.enum(["low", "medium", "high", "critical"]),
    input: z.unknown().optional(),
    origin: orvletInteractionRequestOriginSchema.optional(),
    options: z.array(orvletPermissionOptionSchema).min(1),
    requestedAt: timestampMsSchema,
  })
  .strict();
export type OrvletPendingPermission = z.infer<typeof orvletPendingPermissionSchema>;

export const orvletActiveToolCallSchema = z
  .object({
    toolCallId: nonEmptyString,
    toolName: nonEmptyString,
    status: z.enum(["pending", "running", "completed", "failed", "denied"]),
    startedAt: timestampMsSchema.optional(),
  })
  .strict();
export type OrvletActiveToolCall = z.infer<typeof orvletActiveToolCallSchema>;

export const orvletSessionProjectionSchema = z
  .object({
    sessionId: nonEmptyString,
    status: orvletSessionStatusSchema,
    mode: orvletSessionModeSchema,
    turnCount: z.number().int().nonnegative(),
    totalTokenCount: z.number().int().nonnegative(),
    contextUsed: z.number().int().nonnegative(),
    contextWindow: z.number().int().nonnegative(),
    currentTurnId: nonEmptyString.optional(),
    pendingPermissions: z.array(orvletPendingPermissionSchema),
    activeToolCalls: z.array(orvletActiveToolCallSchema),
    backgroundJobs: z.array(jsonObjectSchema),
    target: orvletSessionGoalSchema.nullable().optional(),
    lastError: z
      .object({
        type: nonEmptyString,
        code: nonEmptyString.optional(),
        message: nonEmptyString,
        detail: z.string().optional(),
        attribution: errorAttributionSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type OrvletSessionProjection = z.infer<typeof orvletSessionProjectionSchema>;
export type OrvletToolState = z.infer<typeof orvletToolStateSchema>;
export const orvletSlashCommandSchema = z
  .object({
    name: nonEmptyString,
    description: z.string(),
    inputHint: z.string().optional(),
    source: z.enum(["builtin", "custom"]).optional(),
  })
  .strict();
export type OrvletSessionApiRetryStatus = z.infer<typeof orvletSessionApiRetryStatusSchema>;
export type OrvletSessionContextUsage = z.infer<typeof orvletSessionContextUsageSchema>;
export const orvletModelStreamingKindSchema = z.enum([
  "start",
  "finish",
  "error",
  "text_start",
  "text_delta",
  "text_end",
  "reasoning_start",
  "reasoning_delta",
  "reasoning_end",
  "tool_input_start",
  "tool_input_delta",
  "tool_input_end",
  "tool_call",
]);
export const orvletModelStreamingEventPayloadSchema = z
  .object({
    assistantMessageId: z.string().optional(),
    delta: z.string().optional(),
    done: z.boolean().optional(),
    input: z.unknown().optional(),
    kind: orvletModelStreamingKindSchema,
    partId: z.string().optional(),
    providerExecuted: z.boolean().optional(),
    toolCallId: z.string().optional(),
    toolName: z.string().optional(),
    /** An MCP App tool's display on tool_input_start (specs/mcp-apps.md, row 1960). */
    display: z.unknown().optional(),
  })
  .strict();
export const orvletSessionStateSnapshotSchema = z
  .object({
    protocol: z
      .object({
        name: z.literal(ORVLET_PROTOCOL_NAME),
        version: z.literal(ORVLET_PROTOCOL_VERSION),
      })
      .strict(),
    session: orvletSessionInfoSchema,
    settings: orvletSessionSettingsStateSchema,
    projection: orvletSessionProjectionSchema,
    runtime: orvletSessionRuntimeStateSchema,
    messages: z.array(orvletMessageWithPartsSchema),
    goalStats: orvletSessionGoalStatsSchema.optional(),
    todos: z.array(orvletSessionTodoItemSchema).optional(),
    todoGroups: z.array(orvletSessionTodoGroupSchema).optional(),
    slashCommands: z.array(orvletSlashCommandSchema).optional(),
  })
  .strict();
export type OrvletSessionStateSnapshot = z.infer<typeof orvletSessionStateSnapshotSchema>;

export const orvletEventEnvelopeSchema = z
  .object({
    eventId: nonEmptyString,
    sessionId: nonEmptyString,
    turnId: nonEmptyString.optional(),
    seq: z.number().int().nonnegative(),
    traceId: nonEmptyString.optional(),
    timestamp: timestampMsSchema,
    deliveryKind: orvletDeliveryKindSchema.optional(),
  })
  .strict();

export const orvletSessionEventTypeSchema = z.enum([
  "session.created",
  "session.resumed",
  "session.updated",
  "session.titleUpdated",
  "session.closed",
  "turn.started",
  "turn.steerQueued",
  "turn.steerDrained",
  "turn.completed",
  "turn.failed",
  "message.upserted",
  "message.removed",
  "part.started",
  "part.delta",
  "part.upserted",
  "part.removed",
  "model.streaming",
  "tool.updated",
  "permission.requested",
  "permission.resolved",
  "userInput.requested",
  "userInput.resolved",
  "checkpoint.created",
  "rewind.triggered",
  "streamRecovery.updated",
]);
export type OrvletSessionEventType = z.infer<typeof orvletSessionEventTypeSchema>;

export const orvletProtocolErrorDetailSchema = z
  .object({
    type: nonEmptyString,
    message: nonEmptyString,
    stack: z.string().optional(),
    code: z.string().optional(),
    detail: z.string().optional(),
    underlyingErrorMessage: z.string().optional(),
    underlyingErrorDetail: z.string().optional(),
    attribution: errorAttributionSchema.optional(),
    retryable: z.boolean().optional(),
    data: z.unknown().optional(),
  })
  .strict();
export const orvletSessionCreatedEventPayloadSchema = z
  .object({
    mode: orvletSessionModeSchema,
    contextWindow: z.number().int().nonnegative(),
  })
  .strict();
export const orvletSessionResumedEventPayloadSchema = z
  .object({
    directory: nonEmptyString,
    interruptedToolCount: z.number().int().nonnegative(),
    messageCount: z.number().int().nonnegative(),
    partCount: z.number().int().nonnegative(),
    recoveredCompactTimelineCount: z.number().int().nonnegative().optional(),
    recoveredSteerInputCount: z.number().int().nonnegative().optional(),
    resumedTodoCount: z.number().int().nonnegative().optional(),
  })
  .strict();
export const orvletSessionTitleUpdatedEventPayloadSchema = z
  .object({
    messageID: nonEmptyString.optional(),
    previousTitle: z.string(),
    source: z.enum(["default", "first_input", "generated", "custom"]),
    title: z.string(),
  })
  .strict();
export const orvletTurnStartedEventPayloadSchema = z
  .object({
    // Epoch milliseconds when execution began; the agent has always sent it (a strict schema refused whole event pages).
    executionStartedAt: z.number().finite().optional(),
    turnNumber: z.number().int().nonnegative(),
    input: z.string(),
    inputId: nonEmptyString.optional(),
    queryId: nonEmptyString.optional(),
    inputSource: orvletTurnInputSourceSchema.optional(),
    inputVisibility: orvletMessageVisibilitySchema.optional(),
    executionKind: z.enum(["agent", "controlOnly"]).optional(),
    targetId: nonEmptyString.optional(),
    messageId: nonEmptyString.optional(),
    foregroundExecutionId: nonEmptyString.optional(),
    intent: jsonObjectSchema.optional(),
    originMeta: jsonObjectSchema.optional(),
    // runtime The source will be awakened, strict schema The statement must be synchronized in order to avoid abandoning the whole incident.
    backgroundSource: z.enum(["bash", "subagent"]).optional(),
    attachments: z.array(jsonObjectSchema).optional(),
  })
  .strict();
const orvletTurnSteerSourceSchema = z.enum(["plan_approval_feedback", "workflow_refine_feedback"]);
const orvletTurnSteerCommandKindSchema = z.enum(["sendText", "sendGoalCommand", "compact"]);
const orvletTurnSteerDeliverySchema = z.enum(["queue", "guide"]);

export const orvletTurnSteerQueuedEventPayloadSchema = z
  .object({
    pendingInputId: nonEmptyString,
    inputId: nonEmptyString.optional(),
    queryId: nonEmptyString.optional(),
    input: z.string(),
    inputPreview: z.string(),
    inputSize: z.number().int().nonnegative(),
    commandKind: orvletTurnSteerCommandKindSchema.optional(),
    source: orvletTurnSteerSourceSchema.optional(),
    toolDisallowlist: z.array(nonEmptyString).optional(),
    delivery: orvletTurnSteerDeliverySchema.optional(),
    targetTurnId: nonEmptyString,
    queueLength: z.number().int().nonnegative(),
    intent: jsonObjectSchema.optional(),
  })
  .strict();
export const orvletTurnSteerDrainedEventPayloadSchema = z
  .object({
    pendingInputIds: z.array(nonEmptyString),
    queryIds: z.array(nonEmptyString).optional(),
    targetTurnId: nonEmptyString,
    injectedMessageIds: z.array(nonEmptyString),
    drainedInputs: z
      .array(
        z
          .object({
            pendingInputId: nonEmptyString,
            messageId: nonEmptyString,
            text: z.string(),
            delivery: orvletTurnSteerDeliverySchema.optional(),
            intent: jsonObjectSchema.optional(),
            toolDisallowlist: z.array(nonEmptyString).optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();
export const orvletTurnCompletedEventPayloadSchema = z
  .object({
    response: z.string(),
    tokenCount: z.number().int().nonnegative(),
    usage: z.unknown().optional(),
    toolCallCount: z.number().int().nonnegative(),
    historyRoundCount: z.number().int().nonnegative().optional(),
    duration: z.number().nonnegative(),
    // runtime turn.completed will be attached cacheStats, protocol schema Lost the field before.
    // strict Test failure will cause the desktop to lose the final event, appearing as the message has been completed but UI There was no response.
    cacheStats: z
      .object({
        totalMessages: z.number().int().nonnegative(),
        cachedMessages: z.number().int().nonnegative(),
        lastCacheHit: z.boolean(),
        cacheReadTokens: z.number().int().nonnegative().optional(),
      })
      .strict()
      .optional(),
    inputId: nonEmptyString.optional(),
    resultType: z.enum([
      "success",
      // "cancelled": The user’s initiative interruption is a normal end, re-use turn.completed To avoid being filmed turn.failed.
      "cancelled",
      "error_max_turns",
      "error_max_budget",
      "error_during_execution",
      "error_max_tool_calls",
    ]),
    backgroundSubagentResultConsumed: z.boolean().optional(),
  })
  .strict();
export const orvletTurnFailedEventPayloadSchema = z
  .object({
    error: orvletProtocolErrorDetailSchema,
    turnPhase: z.string(),
    inputId: nonEmptyString.optional(),
    backgroundSubagentResultConsumed: z.boolean().optional(),
  })
  .strict();
export const orvletMessageUpsertedEventPayloadSchema = z
  .object({
    content: z.string(),
    attachments: z.array(z.unknown()).optional(),
    toolCalls: z.array(z.unknown()).optional(),
    type: z.string().optional(),
    compactBoundary: z.unknown().optional(),
  })
  .strict();
export const orvletMessageRemovedEventPayloadSchema = z
  .object({
    messageId: nonEmptyString,
    reason: z.string().optional(),
  })
  .strict();
export const orvletMessagePartDeltaEventPayloadSchema = z
  .object({
    messageId: nonEmptyString,
    partId: nonEmptyString,
    field: z.enum(["text", "reasoning", "input", "output"]).optional(),
    delta: z.string(),
  })
  .strict();
export const orvletMessagePartUpsertedEventPayloadSchema = z
  .object({
    part: orvletMessagePartSchema,
  })
  .strict();
export const orvletMessagePartRemovedEventPayloadSchema = z
  .object({
    messageId: nonEmptyString,
    partId: nonEmptyString,
    reason: z.string().optional(),
  })
  .strict();
const orvletToolCallBasePayloadSchema = z
  .object({
    toolCallId: nonEmptyString,
    toolName: z.string().optional(),
    parentToolCallId: nonEmptyString.optional(),
    source: z.enum(["subagent"]).optional(),
    agentId: nonEmptyString.optional(),
    agentType: nonEmptyString.optional(),
    // subagent mirror It will carry the background; strict schema The field will allow session/event The whole was thrown away.
    background: z.boolean().optional(),
    childSessionId: nonEmptyString.optional(),
    childToolCallId: nonEmptyString.optional(),
    description: z.string().optional(),
  })
  .strict();

export const orvletToolUpdatedEventPayloadSchema = z.discriminatedUnion("kind", [
  orvletToolCallBasePayloadSchema
    .extend({
      kind: z.literal("scheduled"),
      // The repair: CLI The incident has brought the message ID; The disclosure will allow the strict examination to abandon the whole incident.
      assistantMessageId: nonEmptyString.optional(),
      toolName: nonEmptyString,
      input: z.unknown().optional(),
      inputByteLength: z.number().int().nonnegative().optional(),
      inputOmitted: z.boolean().optional(),
      inputRef: z.literal("model_stream").optional(),
      dependencies: z.array(nonEmptyString).optional(),
      parallelGroupIndex: z.number().int().nonnegative().optional(),
      canRunParallel: z.boolean().optional(),
      schedule: jsonObjectSchema.optional(),
    })
    .strict(),
  orvletToolCallBasePayloadSchema
    .extend({
      kind: z.literal("started"),
      startedAt: protocolInstantSchema,
    })
    .strict(),
  orvletToolCallBasePayloadSchema
    .extend({
      kind: z.literal("progress"),
      elapsedMs: z.number().nonnegative().optional(),
      pid: z.number().int().optional(),
      stdoutBytes: z.number().int().nonnegative().optional(),
      stderrBytes: z.number().int().nonnegative().optional(),
      outputBytes: z.number().int().nonnegative().optional(),
      outputPreview: executionOutputPreviewSchema.optional(),
      stdoutTail: z.string().optional(),
      stderrTail: z.string().optional(),
    })
    .strict(),
  orvletToolCallBasePayloadSchema
    .extend({
      kind: z.literal("result"),
      result: orvletToolResultObjectSchema,
      duration: z.number().nonnegative(),
    })
    .strict(),
  orvletToolCallBasePayloadSchema
    .extend({
      kind: z.literal("error"),
      error: orvletProtocolErrorDetailSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("batch"),
      toolCallIds: z.array(nonEmptyString),
      successCount: z.number().int().nonnegative(),
      errorCount: z.number().int().nonnegative(),
    })
    .strict(),
  orvletToolCallBasePayloadSchema
    .extend({
      kind: z.literal("raw"),
      payload: jsonObjectSchema,
    })
    .strict(),
]);
export const orvletPermissionRequestedEventPayloadSchema = z
  .object({
    requestId: nonEmptyString.optional(),
    toolCallId: nonEmptyString,
    toolName: nonEmptyString,
    riskLevel: z.enum(["low", "medium", "high", "critical"]),
    reason: z.string(),
    input: z.unknown(),
    suggestedPermissionUpdates: z.array(orvletPermissionUpdateSchema).optional(),
    origin: orvletInteractionRequestOriginSchema.optional(),
    options: z.array(orvletPermissionOptionSchema).min(1),
    childSessionId: nonEmptyString.optional(),
    background: z.boolean().optional(),
  })
  .strict();
export const orvletPermissionResolvedEventPayloadSchema = z
  .object({
    requestId: nonEmptyString.optional(),
    toolCallId: nonEmptyString,
    toolName: nonEmptyString.optional(),
    decision: orvletPermissionDecisionSchema.optional(),
    reason: z.string().optional(),
    modifiedInput: z.unknown().optional(),
    inputSummary: z.unknown().optional(),
    childSessionId: nonEmptyString.optional(),
    background: z.boolean().optional(),
  })
  .strict();
export const orvletUserInputRequestedEventPayloadSchema = z
  .object({
    requestId: nonEmptyString,
    prompt: z.string(),
    inputType: z.enum(["text", "choice", "confirm"]).optional(),
    choices: z.array(z.string()).optional(),
  })
  .strict();
export const orvletUserInputResolvedEventPayloadSchema = z
  .object({
    requestId: nonEmptyString,
    value: z.unknown().optional(),
    cancelled: z.boolean().optional(),
  })
  .strict();
export const orvletSessionClosedEventPayloadSchema = z
  .object({
    reason: z.string().optional(),
  })
  .strict();

function orvletSessionEventEnvelopeFor<T extends OrvletSessionEventType>(
  type: T,
  payload: z.ZodTypeAny,
) {
  return orvletEventEnvelopeSchema.extend({
    type: z.literal(type),
    payload: payload.optional(),
  });
}

export const orvletSessionEventSchema = z.discriminatedUnion("type", [
  orvletSessionEventEnvelopeFor("session.created", orvletSessionCreatedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("session.resumed", orvletSessionResumedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("session.updated", jsonObjectSchema),
  orvletSessionEventEnvelopeFor("session.titleUpdated", orvletSessionTitleUpdatedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("session.closed", orvletSessionClosedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("turn.started", orvletTurnStartedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("turn.steerQueued", orvletTurnSteerQueuedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("turn.steerDrained", orvletTurnSteerDrainedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("turn.completed", orvletTurnCompletedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("turn.failed", orvletTurnFailedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("message.upserted", orvletMessageUpsertedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("message.removed", orvletMessageRemovedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("part.started", orvletMessagePartUpsertedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("part.delta", orvletMessagePartDeltaEventPayloadSchema),
  orvletSessionEventEnvelopeFor("part.upserted", orvletMessagePartUpsertedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("part.removed", orvletMessagePartRemovedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("model.streaming", orvletModelStreamingEventPayloadSchema),
  orvletSessionEventEnvelopeFor("tool.updated", orvletToolUpdatedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("permission.requested", orvletPermissionRequestedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("permission.resolved", orvletPermissionResolvedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("userInput.requested", orvletUserInputRequestedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("userInput.resolved", orvletUserInputResolvedEventPayloadSchema),
  orvletSessionEventEnvelopeFor("checkpoint.created", jsonObjectSchema),
  orvletSessionEventEnvelopeFor("rewind.triggered", jsonObjectSchema),
  orvletSessionEventEnvelopeFor("streamRecovery.updated", jsonObjectSchema),
]);
export type OrvletSessionEvent = z.infer<typeof orvletSessionEventSchema>;

export const orvletSessionEventsResultSchema = z
  .object({
    events: z.array(orvletSessionEventSchema),
  })
  .strict();
export const orvletSessionMessagesResultSchema = z
  .object({
    messages: z.array(orvletMessageWithPartsSchema),
  })
  .strict();
export const orvletStateUpdatedNotificationSchema = z
  .object({
    type: z.literal("state.updated"),
    scope: z.enum(["server", "workspace", "session"]),
    workspace: orvletWorkspaceRefSchema.optional(),
    sessionId: nonEmptyString.optional(),
    revision: z.number().int().nonnegative(),
    reason: z.string().optional(),
    patch: z.unknown(),
  })
  .strict();
export type OrvletStateUpdatedNotification = z.infer<typeof orvletStateUpdatedNotificationSchema>;

export const orvletSessionSubscribeParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    deliveryKind: orvletDeliveryKindSchema,
    afterSeq: z.number().int().nonnegative().optional(),
    includeSnapshot: z.boolean().default(false),
  })
  .strict();
export type OrvletSessionSubscribeParams = z.infer<typeof orvletSessionSubscribeParamsSchema>;

export const orvletSessionSubscribeResultSchema = z
  .object({
    sessionId: nonEmptyString,
    eventSeq: z.number().int().nonnegative(),
    events: z.array(orvletSessionEventSchema),
    snapshot: orvletSessionStateSnapshotSchema.optional(),
  })
  .strict();
export const orvletSessionListResultSchema = z
  .object({
    sessions: z.array(orvletSessionInfoSchema),
  })
  .strict();

const orvletSessionSubagentBaseSchema = z
  .object({
    childSessionId: nonEmptyString,
    agentId: nonEmptyString.optional(),
    toolCallId: nonEmptyString.optional(),
    subagentType: nonEmptyString,
    title: nonEmptyString,
    summary: z.string().optional(),
    startedAt: z.number().int().nonnegative().optional(),
    endedAt: z.number().int().nonnegative().optional(),
  })
  .strict();

export const orvletSessionRunningSubagentSchema = orvletSessionSubagentBaseSchema.extend({
  status: z.enum(["running", "waiting", "blocked"]),
});
export type OrvletSessionRunningSubagent = z.infer<typeof orvletSessionRunningSubagentSchema>;

export const orvletSessionEndedSubagentSchema = orvletSessionSubagentBaseSchema.extend({
  status: z.enum(["success", "failed", "cancelled", "lost"]),
});
export type OrvletSessionEndedSubagent = z.infer<typeof orvletSessionEndedSubagentSchema>;

export const orvletSessionSubagentsResultSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    childSessionIds: z.array(nonEmptyString),
    running: z.array(orvletSessionRunningSubagentSchema),
    ended: z
      .object({
        total: z.number().int().nonnegative(),
        items: z.array(orvletSessionEndedSubagentSchema),
        nextCursor: nonEmptyString.optional(),
      })
      .strict(),
  })
  .strict();
export type OrvletSessionSubagentsResult = z.infer<typeof orvletSessionSubagentsResultSchema>;
/** Host admission proof. The runtime writes acceptance only after its ordinary session persistence. */
export const orvletTaskCreationConfigurationSchema = z.object({
  model: modelSelectionSchema.optional(), mode: orvletSessionModeSchema.optional(),
  thoughtLevel: nonEmptyString.optional(), agentProfile: mainAgentProfileIdSchema.optional(),
  permissionProfile: permissionProfileRequestSchema.optional(),
}).strict();
export const orvletTaskCreationOperationSchema = z.object({
  id: z.string().min(1).max(200), requestHash: z.string().regex(/^[a-f0-9]{64}$/),
  configuration: orvletTaskCreationConfigurationSchema,
}).strict();
export type OrvletTaskCreationOperation = z.infer<typeof orvletTaskCreationOperationSchema>;

export const orvletSessionCreateParamsSchema = z
  .object({
    scheduledTask: scheduledTaskReservationSchema.optional(),
    creationOperation: orvletTaskCreationOperationSchema.optional(),
    sessionId: nonEmptyString.optional(),
    workspace: orvletWorkspaceRefSchema,
    parentSessionId: nonEmptyString.optional(),
    mode: orvletSessionModeSchema.optional(),
    model: modelSelectionSchema.optional(),
    persistence: orvletSessionPersistenceSchema.optional(),
    thoughtLevel: nonEmptyString.optional(),
    titleGenerationEnabled: z.boolean().optional(),
    mcpServers: z.array(orvletProtocolMcpServerSchema).optional(),
    // Approved servers inherited from other agent tools (specs/config-inheritance.md); merged after
    // the runtime's own servers, which win on a name clash.
    inheritedMcpServers: z.array(orvletProtocolMcpServerSchema).max(200).optional(),
    toolAllowlist: z.array(nonEmptyString).optional(),
    toolDenylist: z.array(nonEmptyString).optional(),
    importedHistory: orvletSessionImportHistorySchema.optional(),
    // Dynamic work flow models the same way as the other host-decided tool policies:
    // absence means the workflow tools are not registered (fail-closed).
    dynamicWorkflowEnabled: z.boolean().optional(),
    // Temporary chat (specs/temporary-chat.md): never listed, no memories or usage, purged on close.
    temporary: z.literal(true).optional(),
    // Started from a paired phone (row 1936): Computer Use app approvals expire after 30 minutes.
    startedFromDispatch: z.literal(true).optional(),
    // Main-agent profile id (specs/agent-profiles.md); resolved and kept by the runtime.
    agentProfile: mainAgentProfileIdSchema.optional(),
    // Permission profile (specs/permission-profiles.md); resolved, checked and kept by the runtime.
    permissionProfile: permissionProfileRequestSchema.optional(),
    // External ACP agent that carries out the task (specs/external-agents.md).
    externalAgent: z
      .object({ agentId: z.string().min(1).max(40), useWorktree: z.boolean(), nativeSessionId: z.string().min(1).max(300).optional(), executionRole: z.enum(["text-only", "read-only"]).optional() })
      .strict()
      .optional(),
    // A recipe run's limits (specs/recipes.md, "Extensions, tools and sub-recipes"): kept by the
    // runtime with the session and applied again on every resume. Never dropped for compatibility:
    // a runtime that does not know it refuses the create instead of running unrestricted.
    recipeLimits: orvletRecipeLimitsSchema.optional(),
  })
  .strict()
  .refine((params) => !(params.creationOperation && params.scheduledTask),
    "A scheduled reservation and a creation operation cannot be combined.")
  .refine((params) => !params.creationOperation ||
    (!params.importedHistory && !params.temporary && params.persistence !== "deferred"),
    "Durable creation requires an ordinary persistent session.")
  .refine((params) => !params.creationOperation ||
    JSON.stringify(orvletTaskCreationConfigurationSchema.parse({ model: params.model, mode: params.mode,
      thoughtLevel: params.thoughtLevel, agentProfile: params.agentProfile, permissionProfile: params.permissionProfile })) ===
      JSON.stringify(params.creationOperation.configuration),
    "The creation operation does not match the exact requested configuration.");
export type OrvletSessionCreateParams = z.infer<typeof orvletSessionCreateParamsSchema>;

export const orvletSessionResumeParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    workspace: orvletWorkspaceRefSchema.optional(),
    // previous session No yet runtime/model_selection entry At the time, by task The index data provides migration hint.
    thoughtLevel: nonEmptyString.optional(),
    mcpServers: z.array(orvletProtocolMcpServerSchema).optional(),
    // Approved servers inherited from other agent tools (specs/config-inheritance.md); merged after
    // the runtime's own servers, which win on a name clash.
    inheritedMcpServers: z.array(orvletProtocolMcpServerSchema).max(200).optional(),
    // A cold runtime rebuild must keep the tool bindings from create (otherwise allow/deny isolation is lost).
    toolAllowlist: z.array(nonEmptyString).optional(),
    toolDenylist: z.array(nonEmptyString).optional(),
    // and create the same language; resume Not carrying will lead to cold recovery lost workflow tools.
    dynamicWorkflowEnabled: z.boolean().optional(),
  })
  .strict();
export type OrvletSessionResumeParams = z.infer<typeof orvletSessionResumeParamsSchema>;

export const orvletSessionListParamsSchema = z
  .object({
    traceId: nonEmptyString.optional(),
    creationOperation: orvletTaskCreationOperationSchema.optional(),
    workspace: orvletWorkspaceRefSchema.optional(),
    // A clear identity query contains hidden sessions; the ordinary list remains only returning to the main task, avoiding the index repair activation runtime.
    sessionIds: z.array(nonEmptyString).min(1).max(64).optional(),
    refreshIndex: z.boolean().optional(),
    includeArchived: z.boolean().default(false),
    limit: z.number().int().positive().optional(),
  })
  .strict()
  .refine(value => !value.refreshIndex || Boolean(value.workspace && value.sessionIds?.length), { message: "Index refresh requires an exact workspace and bounded session ids." });
export type OrvletSessionListParams = z.infer<typeof orvletSessionListParamsSchema>;

export const orvletSessionSubagentsParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    endedCursor: nonEmptyString.optional(),
    endedLimit: z.number().int().positive().max(100).default(20),
  })
  .strict();
export type OrvletSessionSubagentsParams = z.infer<typeof orvletSessionSubagentsParamsSchema>;

export const orvletUsageStatsParamsSchema = z
  .object({
    range: z.enum(APP_USAGE_RANGES),
    timeZone: z.string().optional(),
  })
  .strict();
export const orvletUsageStatsResultSchema = appUsageSnapshotSchema;
export const orvletTaskTokenUsageParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    /** `/session`: also count messages and report the storage path (reads the whole task). */
    sessionDetails: z.boolean().optional(),
  })
  .strict();
export const orvletTaskTokenUsageModelSchema = z
  .object({
    providerId: z.string(),
    modelId: z.string(),
    requestCount: z.number().int().nonnegative(),
    inputTokens: z.number().int().nonnegative(),
    cacheReadTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    costUsd: z.number().nonnegative().nullable(),
    unpricedTokens: z.number().int().nonnegative(),
    /** Models the server reported it served (`/session`, "Served model"); older hosts omit it. */
    servedModelIds: z.array(z.string().min(1).max(200)).max(4).optional(),
  })
  .strict();
export type OrvletTaskTokenUsageModel = z.infer<typeof orvletTaskTokenUsageModelSchema>;
/** One agent of a task: the task itself (depth 0) or a subagent / workflow actor (specs/model-cost-and-budgets.md, "Per agent"). */
export const orvletTaskTokenUsageAgentSchema = z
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
  .strict();
export type OrvletTaskTokenUsageAgent = z.infer<typeof orvletTaskTokenUsageAgentSchema>;
/** `/session` message counts (specs/model-cost-and-budgets.md). */
export const orvletTaskMessageCountsSchema = z
  .object({
    user: z.number().int().nonnegative(),
    assistant: z.number().int().nonnegative(),
  })
  .strict();
/** Usage per AI of a task, with children counted once as one line (specs/multi-ai-chat.md, row 3231). Unknown is `null`, never zero. */
export const orvletTaskAiUsageSchema = z
  .object({
    perAi: z
      .array(
        z
          .object({
            aiId: z.string(),
            title: z.string(),
            runs: z.number().int().nonnegative(),
            totalTokens: z.number().nonnegative().nullable(),
            /** Wall time of the runs; null when unknown (children). */
            durationMs: z.number().nonnegative().nullable(),
            costUsd: z.number().nonnegative().nullable(),
            unknownRuns: z.number().int().nonnegative(),
            usage: z.enum(["known", "partial", "unknown"]),
          })
          .strict(),
      )
      .max(64),
    total: z
      .object({
        totalTokens: z.number().nonnegative().nullable(),
        durationMs: z.number().nonnegative(),
        costUsd: z.number().nonnegative().nullable(),
        unknownRuns: z.number().int().nonnegative(),
      })
      .strict(),
    /** A suggestion for the next turn, from what this Mac has learned (row 3233); never switches by itself. */
    suggestion: z
      .object({
        state: z.enum(["off", "none", "suggest"]),
        taskClass: z.string().max(40).optional(),
        aiId: z.string().max(600).optional(),
        title: z.string().max(160).optional(),
        /** For a suggested local model: the provider and model to switch to. */
        providerId: z.string().max(160).optional(),
        modelId: z.string().max(400).optional(),
        reason: z.string().max(500).optional(),
      })
      .strict()
      .optional(),
    /** The task's budget across every AI and child and where it stands (row 3231). */
    budget: z
      .object({
        maxTotalTokens: z.number().positive().optional(),
        maxCostUsd: z.number().positive().optional(),
        maxDurationMs: z.number().positive().optional(),
        state: z.enum(["ok", "reached", "unverifiable"]),
        reason: z.string().max(400).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type OrvletTaskAiUsage = z.infer<typeof orvletTaskAiUsageSchema>;
export const orvletTaskTokenUsageResultSchema = z
  .object({
    sessionId: nonEmptyString,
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
    /** Per serving model with priced cost (specs/model-cost-and-budgets.md); older hosts omit it. */
    models: z.array(orvletTaskTokenUsageModelSchema).optional(),
    /** Per agent (the task and its subagents at any depth); older hosts omit it. */
    agents: z.array(orvletTaskTokenUsageAgentSchema).optional(),
    /** Per AI used by the task, children included (row 3231); older hosts omit it. */
    ai: orvletTaskAiUsageSchema.optional(),
    /** Stored user prompts and assistant messages of the task (`/session`); older hosts omit it. */
    messageCounts: orvletTaskMessageCountsSchema.optional(),
    /** The agent database file holding the task (`/session`); older hosts omit it. */
    storagePath: z.string().min(1).optional(),
  })
  .strict();
export type OrvletTaskTokenUsageResult = z.infer<typeof orvletTaskTokenUsageResultSchema>;

export const orvletSessionReadParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    deliveryKind: orvletDeliveryKindSchema.optional(),
    messageLimit: z.number().int().positive().optional(),
    afterSeq: z.number().int().nonnegative().optional(),
  })
  .strict();
export type OrvletSessionReadParams = z.infer<typeof orvletSessionReadParamsSchema>;

export const orvletSessionMessagesParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    afterMessageId: nonEmptyString.optional(),
    limit: z.number().int().positive().optional(),
  })
  .strict();
export type OrvletSessionMessagesParams = z.infer<typeof orvletSessionMessagesParamsSchema>;

export const orvletSessionEventsParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    afterSeq: z.number().int().nonnegative().optional(),
    limit: z.number().int().positive().optional(),
  })
  .strict();
export type OrvletSessionEventsParams = z.infer<typeof orvletSessionEventsParamsSchema>;

export const orvletSessionRuntimePreferencesScopeSchema = z.enum([
  "runtime-materialization",
  "user-execution",
]);
export type OrvletSessionRuntimePreferencesScope = z.infer<
  typeof orvletSessionRuntimePreferencesScopeSchema
>;

export const ORVLET_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS = 15_000;

/** Upper bound for Host-composed workspace instructions (specs/project-environments.md). */
// 24,000 so pinned project knowledge fits beside the other contributors (specs/project-knowledge.md).
export const ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS = 24_000;

export const orvletSessionRequestRuntimePreferencesParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    scope: orvletSessionRuntimePreferencesScopeSchema,
    // The session's workspace as the CLI sees it; absent from older CLIs. The local Host resolves
    // workspace-scoped preferences from its own client binding.
    workspacePath: nonEmptyString.optional(),
    workspaceIdentity: nonEmptyString.optional(),
  })
  .strict();
export type OrvletSessionRequestRuntimePreferencesParams = z.infer<
  typeof orvletSessionRequestRuntimePreferencesParamsSchema
>;

export const DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY = "preflight-v1" as const;

// 3.12.2: legacy Compatibility only for the old agreement; Runtime All of these are the default shared strategy above.
export const orvletModelContextBudgetStrategySchema = z.enum(["legacy", "preflight-v1"]);
export type OrvletModelContextBudgetStrategy = z.infer<typeof orvletModelContextBudgetStrategySchema>;

export const orvletSessionRuntimePreferencesResultSchema = z
  .object({
    nativeSearchEnhancementsEnabled: z.boolean(),
    memoryEnabled: z.boolean().default(false),
    // Settings → Memory → Recall relevant memories automatically (specs/memory-auto-recall.md).
    // Absent from older hosts, which means off.
    memoryAutoRecallEnabled: z.boolean().optional(),
    // Settings → Data & storage → Save prompt history (specs/history-persistence.md). Absent from
    // older hosts, which means `save-all`.
    historyPersistence: z.enum(["save-all", "none"]).optional(),
    // Settings → Data & storage → Secure wipe on delete (specs/recoverable-deletes.md). Absent from older hosts: off.
    secureWipeOnDelete: z.boolean().optional(),
    askUserQuestionAutoResolutionEnabled: z.boolean().default(true),
    // Absent in an older Host; the runtime keeps its existing safe budget.
    autoCompactThresholdPercent: autoCompactThresholdPercentSchema.optional(),
    // Absent in an older Host; the runtime keeps summarizing (specs/model-context-compaction.md).
    autoCompactStrategy: autoCompactStrategySchema.optional(),
    // Default model-tier system-prompt verbosity profile (specs/compact-prompt-profiles-and-state-handoff.md, row #3280).
    systemPromptProfile: z.enum(["frontier-full", "local-compact-mid", "local-minimal"]).optional(),
    // Absent means no attached-file budget (specs/model-context-compaction.md).
    attachmentTokenBudget: attachmentTokenBudgetSchema.optional(),
    // Absent means the documented default hand-over budget (specs/multi-ai-chat.md).
    contextHandoffMaxChars: contextHandoffMaxCharsSchema.optional(),
    // Compatible with old Host: The current default strategy is used in the protocol analysis boundaries when the fields are missing.
    modelContextBudgetStrategy: orvletModelContextBudgetStrategySchema.default(
      DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY,
    ),
    // Computer Use (specs/computer-use.md). Absent from older hosts, which means off.
    computerUse: z
      .object({
        enabled: z.boolean(),
        allowedApps: z.array(z.string()).max(500).default([]),
        readOnlyApps: z.array(z.string()).max(500).default([]),
        deniedApps: z.array(z.string()).max(500).default([]),
      })
      .strict()
      .optional(),
    // Host-composed per-workspace agent instructions (specs/project-environments.md). Absent means none.
    workspaceInstructions: z.string().max(ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS).optional(),
    tasteInstructionSnapshot: tasteInstructionSnapshotSchema.optional().catch(undefined),
    // Instructions, rules and skills inherited from other agent tools, resolved by the Host that
    // owns the workspace (specs/config-inheritance.md). Absent means none.
    inheritedContext: inheritedContextBundleSchema.optional(),
    // Approved inherited MCP servers (values expanded) for this workspace, answered for
    // `runtime-materialization` so a runtime rebuilt without `session/create`/`session/resume`
    // params (a released v4 conversation) keeps them (specs/config-inheritance.md). Explicit
    // `inheritedMcpServers` params win. Absent means none.
    inheritedMcpServers: z.array(orvletProtocolMcpServerSchema).max(200).optional(),
    // Apple data connectors (specs/apple-connectors.md). Absent means no connector is on.
    appleData: appleDataRuntimePreferenceSchema.optional(),
    // Web search backend choice (specs/web-search.md), without URL or key. Absent from older
    // hosts, which means provider search only.
    webSearch: webSearchRuntimePreferenceSchema.optional(),
    // GenerateImage (specs/orvlet-engine-images.md): offered when the Host has an Orvlet Engine
    // and an image model is chosen. Absent means not offered.
    imageGeneration: imageGenerationRuntimePreferenceSchema.optional(),
    // GenerateMedia (specs/media-creation-jobs.md): offered when the Host owns media jobs with
    // engine routes. Absent means not offered.
    mediaGeneration: mediaGenerationRuntimePreferenceSchema.optional(),
    // Account connectors of this task's project (specs/account-connectors.md): names and
    // resources only, never a secret. Absent means none.
    accountConnectors: accountConnectorsRuntimePreferenceSchema.optional(),
    // Output style of the task, else the global default (specs/personalization.md). Absent means
    // Default, which adds nothing.
    outputStyle: z
      .object({
        id: z.string().min(1).max(64),
        name: z.string().min(1).max(60),
        prompt: z.string().min(1).max(8_000),
        // Extra text for the style's per-turn reminder (the Study style's learner corrections).
        reminder: z.string().min(1).max(4_000).optional(),
      })
      .strict()
      .optional(),
    // Prompt-injection warnings (specs/prompt-injection-warnings.md). Absent from older hosts,
    // which means "warn".
    promptInjection: promptInjectionRuntimePreferenceSchema.optional(),
    // Phone-local conversation (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706): present
    // only for a locked conversation; the PhoneControl tool only while a grant is active.
    phoneControl: phoneControlRuntimePreferenceSchema.optional(),
    // Settings → Git → Allow the agent to force-push (specs/git-agent-policy.md). Absent from an older Host: no restriction.
    gitAgentPolicy: gitAgentPolicySchema.optional(),
  })
  .strict();
export type OrvletSessionRuntimePreferencesResult = z.infer<
  typeof orvletSessionRuntimePreferencesResultSchema
>;

/**
 * App in submitting prompt Former read-only collected IAB This field is only used provider-visible
 * ambient context, Not accessed by users transcript; The content has limits, it is prohibited to carry the original text or evidence of the page.
 */
export const orvletBrowserAmbientContextSchema = z
  .object({
    tabCount: z.number().int().positive().max(100),
    currentUrl: z.string().trim().min(1).max(4096).optional(),
  })
  .strict();
export type OrvletBrowserAmbientContext = z.infer<typeof orvletBrowserAmbientContextSchema>;

export const orvletSessionSendParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    modelSelection: modelSelectionSchema.optional(),
    modelExecution: modelExecutionSchema.optional(),
    inputId: nonEmptyString.optional(),
    queryId: nonEmptyString.optional(),
    content: z.string(),
    attachments: z.array(jsonObjectSchema).optional(),
    browserAmbientContext: orvletBrowserAmbientContextSchema.optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
    expectedProviderRevision: nonEmptyString.optional(),
    automationId: nonEmptyString.optional(),
    toolDenylist: z.array(nonEmptyString).optional(),
  })
  .strict()
  .superRefine((payload, context) => {
    if (payload.modelExecution && !payload.modelSelection) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "modelExecution requires modelSelection",
        path: ["modelExecution"],
      });
    }
  });
export const orvletSessionSendResultSchema = z
  .object({
    sessionId: nonEmptyString,
    accepted: z.literal(true),
    stateRevision: z.number().int().nonnegative(),
  })
  .strict();
export type OrvletSessionSendResult = z.infer<typeof orvletSessionSendResultSchema>;

export const orvletSessionHistoryTargetSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("turn"),
      turnIndex: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("message"),
      messageId: nonEmptyString,
    })
    .strict(),
  z
    .object({
      kind: z.literal("checkpoint"),
      checkpointId: nonEmptyString,
    })
    .strict(),
  z
    .object({
      kind: z.literal("latestCheckpoint"),
    })
    .strict(),
]);
export type OrvletSessionHistoryTarget = z.infer<typeof orvletSessionHistoryTargetSchema>;

export const orvletSessionForkParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    sourceCommandId: nonEmptyString.optional(),
    target: orvletSessionHistoryTargetSchema.default({
      kind: "latestCheckpoint",
    }),
    expectedRevision: z.number().int().nonnegative().optional(),
  })
  .strict();
export type OrvletSessionForkParams = z.infer<typeof orvletSessionForkParamsSchema>;

export const orvletSessionForkResultSchema = z
  .object({
    forkedSessionId: nonEmptyString,
    parentSessionId: nonEmptyString.optional(),
    targetMessageId: nonEmptyString.optional(),
    targetCheckpointId: nonEmptyString.optional(),
    response: z.string(),
    snapshot: orvletSessionStateSnapshotSchema,
  })
  .strict();
export type OrvletSessionForkResult = z.infer<typeof orvletSessionForkResultSchema>;

export const orvletSessionCompactParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    inputId: nonEmptyString.optional(),
    instructions: z.string().optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
  })
  .strict();
export type OrvletSessionCompactParams = z.infer<typeof orvletSessionCompactParamsSchema>;

export const orvletSessionCompactResultSchema = z
  .object({
    response: z.string(),
    snapshot: orvletSessionStateSnapshotSchema,
    compact: z
      .object({
        state: z.enum(["accepted", "already_running"]),
        inputId: nonEmptyString.optional(),
        operationId: nonEmptyString.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type OrvletSessionCompactResult = z.infer<typeof orvletSessionCompactResultSchema>;

export const orvletSessionGoalActionSchema = z.enum([
  "show",
  "set",
  "replace",
  "pause",
  "resume",
  "clear",
]);
export type OrvletSessionGoalAction = z.infer<typeof orvletSessionGoalActionSchema>;

export const orvletSessionGoalParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    inputId: nonEmptyString.optional(),
    action: orvletSessionGoalActionSchema,
    objective: z.string().optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
  })
  .strict();
export type OrvletSessionGoalParams = z.infer<typeof orvletSessionGoalParamsSchema>;

export const orvletSessionGoalResultSchema = z
  .object({
    response: z.string(),
    snapshot: orvletSessionStateSnapshotSchema,
    startedTurn: z.boolean().optional(),
  })
  .strict();
export type OrvletSessionGoalResult = z.infer<typeof orvletSessionGoalResultSchema>;

export const orvletSessionStopParamsSchema = z
  .object({
    sessionId: nonEmptyString,
  })
  .strict();
const orvletBackgroundTaskInfoStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "timed_out",
  "cancelled",
  "spawn_error",
  "lost",
]);

export const orvletBackgroundTaskInfoSchema = z
  .object({
    taskId: nonEmptyString,
    toolCallId: nonEmptyString.optional(),
    toolName: nonEmptyString.optional(),
    taskKind: z.enum(["bash", "subagent"]).optional(),
    blocked: z.boolean().optional(),
    blockedReason: z.string().optional(),
    cancellable: z.boolean().optional(),
    stoppedBy: z.enum(["user", "agent"]).optional(),
    cancelRequestedAt: protocolInstantSchema.optional(),
    command: z.string().optional(),
    description: z.string().optional(),
    status: orvletBackgroundTaskInfoStatusSchema,
    pid: z.number().int().positive().optional(),
    startedAt: protocolInstantSchema.optional(),
    completedAt: protocolInstantSchema.optional(),
    outputPath: z.string().optional(),
    stderrPersistedOutputPath: z.string().optional(),
    stdoutPersistedOutputPath: z.string().optional(),
    outputBytes: z.number().int().nonnegative().optional(),
    outputTruncated: z.boolean().optional(),
    outputTail: z.string().optional(),
    stderrBytes: z.number().int().nonnegative().optional(),
    stderrTail: z.string().optional(),
    stdoutBytes: z.number().int().nonnegative().optional(),
    stdoutTail: z.string().optional(),
    terminalId: nonEmptyString.optional(),
  })
  .strict();
export const orvletSessionCancelBackgroundTaskParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    taskId: nonEmptyString,
  })
  .strict();
export type OrvletSessionCancelBackgroundTaskParams = z.infer<
  typeof orvletSessionCancelBackgroundTaskParamsSchema
>;

export const orvletSessionCancelBackgroundTaskResultSchema = z
  .object({
    cancelled: z.boolean(),
    reason: z.string().optional(),
    snapshot: orvletBackgroundTaskInfoSchema.optional(),
    status: orvletBackgroundTaskInfoStatusSchema,
    taskId: nonEmptyString,
  })
  .strict();
export type OrvletSessionCancelBackgroundTaskResult = z.infer<
  typeof orvletSessionCancelBackgroundTaskResultSchema
>;

export const orvletSessionSetModelParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    model: modelSelectionSchema,
    expectedRevision: z.number().int().nonnegative().optional(),
    persistAsWorkspaceLastUsed: z.boolean().default(true),
  })
  .strict();
export type OrvletSessionSetModelParams = z.infer<typeof orvletSessionSetModelParamsSchema>;

export const orvletSessionSetThoughtLevelParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    thoughtLevel: nonEmptyString.optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
    persistAsWorkspaceLastUsed: z.boolean().default(true),
  })
  .strict();
export type OrvletSessionSetThoughtLevelParams = z.infer<
  typeof orvletSessionSetThoughtLevelParamsSchema
>;

export const orvletSessionSetModeParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    mode: orvletSessionModeSchema,
    expectedRevision: z.number().int().nonnegative().optional(),
  })
  .strict();
export type OrvletSessionSetModeParams = z.infer<typeof orvletSessionSetModeParamsSchema>;

/** A resolved output style for the runtime (specs/personalization.md, "Output styles"). */
export const orvletOutputStyleConfigSchema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(60),
    prompt: z.string().min(1).max(8_000),
    /** Extra text for the style's per-turn reminder (the Study style's learner corrections). */
    reminder: z.string().min(1).max(4_000).optional(),
  })
  .strict();
export type OrvletOutputStyleConfig = z.infer<typeof orvletOutputStyleConfigSchema>;

/** Changes an open task's output style; `null` returns it to Default (adds nothing). */
export const orvletSessionSetOutputStyleParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    outputStyle: orvletOutputStyleConfigSchema.nullable(),
  })
  .strict();
export type OrvletSessionSetOutputStyleParams = z.infer<
  typeof orvletSessionSetOutputStyleParamsSchema
>;
export const orvletSessionSetOutputStyleResultSchema = z
  .object({ applied: z.boolean() })
  .strict();

/** Row 1706: the Host's phone-control preference for an open task (null: not locked). */
export const orvletSessionSetPhoneControlParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    phoneControl: phoneControlRuntimePreferenceSchema.nullable(),
  })
  .strict();
export const orvletSessionSetPhoneControlResultSchema = z.object({ applied: z.boolean() }).strict();

export const orvletSessionCloseParamsSchema = z.union([
  z.object({
    sessionId: nonEmptyString,
    expectedPersistence: orvletSessionPersistenceSchema.optional(),
  }).strict(),
  z.object({
    sessionId: nonEmptyString,
    resetFault: z.literal(true),
    workspace: orvletWorkspaceRefSchema,
  }).strict(),
]);
export type OrvletSessionCloseParams = z.infer<typeof orvletSessionCloseParamsSchema>;
export const orvletSessionCloseResultSchema = z
  .object({
    closed: z.boolean().optional(),
  })
  .strict();
export type OrvletSessionCloseResult = z.infer<typeof orvletSessionCloseResultSchema>;
export const orvletWorkspaceReadPresentationParamsSchema = z
  .object({ workspace: orvletWorkspaceRefSchema })
  .strict();
export const orvletWorkspacePresentationSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    mode: orvletSessionModeSchema,
    slashCommands: z.array(orvletSlashCommandSchema),
  })
  .strict();
export type OrvletWorkspacePresentation = z.infer<typeof orvletWorkspacePresentationSchema>;
const workspaceHookSha256DigestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const orvletWorkspaceHookTrustGrantParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    bundleDigest: workspaceHookSha256DigestSchema,
    hookDeclarationDigest: workspaceHookSha256DigestSchema,
  })
  .strict();
export type OrvletWorkspaceHookTrustGrantParams = z.infer<
  typeof orvletWorkspaceHookTrustGrantParamsSchema
>;
export const orvletWorkspaceHookTrustGrantReasonCodeSchema = z.enum([
  "workspace_hooks_blocked_by_policy",
  "workspace_hooks_bundle_changed",
  "workspace_hooks_snapshot_mismatch",
  "workspace_hooks_policy_requires_pretrust",
  "workspace_hooks_trust_store_corrupt",
  "workspace_hooks_config_unreadable",
]);
export type OrvletWorkspaceHookTrustGrantReasonCode = z.infer<
  typeof orvletWorkspaceHookTrustGrantReasonCodeSchema
>;
export const orvletWorkspaceHookTrustGrantResultSchema = z
  .object({
    accepted: z.boolean(),
    reasonCode: orvletWorkspaceHookTrustGrantReasonCodeSchema.optional(),
  })
  .strict();
export type OrvletWorkspaceHookTrustGrantResult = z.infer<
  typeof orvletWorkspaceHookTrustGrantResultSchema
>;
const orvletWorkspaceModelToolCallSchema = z
  .object({
    id: nonEmptyString,
    name: nonEmptyString,
    input: z.unknown(),
  })
  .strict();
const orvletWorkspaceModelMessageSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("system"), content: z.string() }).strict(),
  z.object({ role: z.literal("user"), content: z.string() }).strict(),
  z
    .object({
      role: z.literal("assistant"),
      content: z.string(),
      toolCalls: z.array(orvletWorkspaceModelToolCallSchema).optional(),
    })
    .strict(),
  z
    .object({
      role: z.literal("tool"),
      content: z.string(),
      toolCallId: nonEmptyString,
      toolName: nonEmptyString,
      isError: z.boolean().optional(),
    })
    .strict(),
]);
const orvletWorkspaceModelToolSchema = z
  .object({
    name: nonEmptyString,
    description: z.string().optional(),
    inputSchema: z.record(z.string(), z.unknown()),
  })
  .strict();

export const orvletWorkspaceGenerateTextParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    selection: modelSelectionSchema,
    prompt: nonEmptyString.optional(),
    messages: z.array(orvletWorkspaceModelMessageSchema).min(1).optional(),
    tools: z.array(orvletWorkspaceModelToolSchema).optional(),
    querySource: nonEmptyString,
    maxOutputTokens: z.number().int().positive().optional(),
    operationId: nonEmptyString.optional(),
    /** Send the text as workspace/generateTextDelta notifications while it is written (needs operationId). */
    streamDeltas: z.boolean().optional(),
  })
  .strict()
  .refine((value) => value.prompt !== undefined || value.messages !== undefined, {
    message: "prompt or messages At least one needs to be provided",
  });
export const orvletWorkspaceGenerateTextResultSchema = z
  .object({
    text: z.string(),
    selection: modelSelectionSchema,
    toolCalls: z.array(orvletWorkspaceModelToolCallSchema).optional(),
    // Compatible with the old still running app-server; New CLI Always back to the structure end cause.
    finishReason: z.string().optional(),
    usage: z
      .object({
        inputTokens: z.number().nonnegative().optional(),
        outputTokens: z.number().nonnegative().optional(),
        totalTokens: z.number().nonnegative().optional(),
        cacheReadTokens: z.number().nonnegative().optional(),
        cacheWriteTokens: z.number().nonnegative().optional(),
        reasoningTokens: z.number().nonnegative().optional(),
        serverToolUse: z
          .object({
            webSearchRequests: z.number().nonnegative().optional(),
            webFetchRequests: z.number().nonnegative().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type OrvletWorkspaceGenerateTextParams = z.infer<
  typeof orvletWorkspaceGenerateTextParamsSchema
>;
export type OrvletWorkspaceModelMessage = z.infer<typeof orvletWorkspaceModelMessageSchema>;
export type OrvletWorkspaceModelTool = z.infer<typeof orvletWorkspaceModelToolSchema>;
export type OrvletWorkspaceGenerateTextResult = z.infer<
  typeof orvletWorkspaceGenerateTextResultSchema
>;
export const orvletWorkspaceCancelGenerateTextParamsSchema = z
  .object({ operationId: nonEmptyString })
  .strict();
export const orvletWorkspaceCancelGenerateTextResultSchema = z
  .object({ operationId: nonEmptyString, cancelled: z.boolean() })
  .strict();

export const orvletProviderTestModelConnectivityParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    selection: modelSelectionSchema,
  })
  .strict();
export const orvletProviderTestModelConnectivityResultSchema = z
  .object({ success: z.literal(true) })
  .strict();
export type OrvletProviderTestModelConnectivityParams = z.infer<
  typeof orvletProviderTestModelConnectivityParamsSchema
>;
export type OrvletProviderTestModelConnectivityResult = z.infer<
  typeof orvletProviderTestModelConnectivityResultSchema
>;

export const orvletInteractionPreferencesSchema = z
  .object({
    askUserQuestionAutoResolutionEnabled: z.boolean(),
  })
  .strict();
export type OrvletInteractionPreferences = z.infer<typeof orvletInteractionPreferencesSchema>;

export const orvletWorkspaceUpdateInteractionPreferencesParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    preferences: orvletInteractionPreferencesSchema,
  })
  .strict();
export type OrvletWorkspaceUpdateInteractionPreferencesParams = z.infer<
  typeof orvletWorkspaceUpdateInteractionPreferencesParamsSchema
>;

export const orvletWorkspaceUpdateInteractionPreferencesResultSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    askUserQuestionAutoResolutionEnabled: z.boolean(),
    snoozedInteractionCount: z.number().int().nonnegative(),
  })
  .strict();
export type OrvletWorkspaceUpdateInteractionPreferencesResult = z.infer<
  typeof orvletWorkspaceUpdateInteractionPreferencesResultSchema
>;

export const orvletModelIoPreferencesSchema = z
  .object({
    fullRetentionEnabled: z.boolean(),
  })
  .strict();
export type OrvletModelIoPreferences = z.infer<typeof orvletModelIoPreferencesSchema>;

export const orvletWorkspaceUpdateModelIoPreferencesParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    preferences: orvletModelIoPreferencesSchema,
  })
  .strict();
export type OrvletWorkspaceUpdateModelIoPreferencesParams = z.infer<
  typeof orvletWorkspaceUpdateModelIoPreferencesParamsSchema
>;

export const orvletWorkspaceUpdateModelIoPreferencesResultSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    fullRetentionEnabled: z.boolean(),
    updatedSessionCount: z.number().int().nonnegative(),
  })
  .strict();
export type OrvletWorkspaceUpdateModelIoPreferencesResult = z.infer<
  typeof orvletWorkspaceUpdateModelIoPreferencesResultSchema
>;

// Dynamic workflow gate fact at the workspace level; host→CLI synchronization mode, where an old CLI
// answering method-not-found falls back to the host's least permissive decision.
export const orvletWorkspaceUpdateDynamicWorkflowPolicyParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    enabled: z.boolean(),
  })
  .strict();
export type OrvletWorkspaceUpdateDynamicWorkflowPolicyParams = z.infer<
  typeof orvletWorkspaceUpdateDynamicWorkflowPolicyParamsSchema
>;

export const orvletWorkspaceUpdateDynamicWorkflowPolicyResultSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    enabled: z.boolean(),
  })
  .strict();
export type OrvletWorkspaceUpdateDynamicWorkflowPolicyResult = z.infer<
  typeof orvletWorkspaceUpdateDynamicWorkflowPolicyResultSchema
>;

export const orvletPermissionRequestParamsSchema = z
  .object({
    requestId: nonEmptyString,
    sessionId: nonEmptyString,
    turnId: nonEmptyString.optional(),
    toolCallId: nonEmptyString,
    toolName: nonEmptyString,
    reason: z.string(),
    riskLevel: z.enum(["low", "medium", "high", "critical"]),
    input: z.unknown(),
    origin: orvletInteractionRequestOriginSchema.optional(),
    options: z.array(orvletPermissionOptionSchema).min(1),
  })
  .strict();
export type OrvletPermissionRequestParams = z.infer<typeof orvletPermissionRequestParamsSchema>;

/**
 * The pre-emit takeover gate (specs/takeover-audit.md): sent before the runtime emits a
 * browser/computer-use permission event. The Host records the step and waits for handback when the
 * user holds control; the ask does not exist in the session's pending interactions until then.
 */
export const orvletTakeoverGateParamsSchema = z
  .object({
    requestId: nonEmptyString,
    sessionId: nonEmptyString,
    toolName: nonEmptyString,
  })
  .strict();
export type OrvletTakeoverGateParams = z.infer<typeof orvletTakeoverGateParamsSchema>;

export const orvletTakeoverGateResultSchema = z
  .object({
    proceed: z.boolean(),
    reason: z.string().optional(),
  })
  .strict();
export type OrvletTakeoverGateResult = z.infer<typeof orvletTakeoverGateResultSchema>;

/**
 * The runtime's successful turn reports its replayable steps to the owning Host, which writes the
 * learned shortcut (specs/learned-shortcut-replay.md, row 1981). The runtime's event store is the
 * source of truth; a renderer event channel is never scraped.
 */
export const orvletRecordLearnedShortcutParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    request: z.string(),
    steps: z
      .array(
        z
          .object({
            tool: nonEmptyString,
            input: z.record(z.string(), z.unknown()),
            approvalScope: z.enum(["once", "project"]),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();
export type OrvletRecordLearnedShortcutParams = z.infer<typeof orvletRecordLearnedShortcutParamsSchema>;

export const orvletRecordLearnedShortcutResultSchema = z
  .object({ recorded: z.boolean(), reason: z.string().optional() })
  .strict();
export type OrvletRecordLearnedShortcutResult = z.infer<typeof orvletRecordLearnedShortcutResultSchema>;

/** Agent request app The present workspace/session It can be done and hand in hand browser backend. */
export const orvletBrowserListParamsSchema = z
  .object({
    requestId: nonEmptyString,
    sessionId: nonEmptyString,
    turnId: nonEmptyString.optional(),
    workspaceKey: nonEmptyString,
    workspacePath: nonEmptyString,
    workspaceIdentity: nonEmptyString.optional(),
    remoteSessionId: nonEmptyString.optional(),
    clientMode: browserClientModeSchema,
    sessionContext: browserSessionContextKindSchema,
  })
  .strict();
export type OrvletBrowserListParams = z.infer<typeof orvletBrowserListParamsSchema>;

export const orvletBrowserListResultSchema = browserBackendListResultSchema;
export type OrvletBrowserListResult = z.infer<typeof orvletBrowserListResultSchema>;

/** Agent Give one browser-use Order sent to app to execute. */
export const orvletBrowserExecuteParamsSchema = z
  .object({
    requestId: nonEmptyString,
    sessionId: nonEmptyString,
    turnId: nonEmptyString.optional(),
    browserId: nonEmptyString.optional(),
    browserGeneration: z.number().int().nonnegative().optional(),
    workspaceKey: nonEmptyString.optional(),
    workspacePath: nonEmptyString.optional(),
    workspaceIdentity: nonEmptyString.optional(),
    remoteSessionId: nonEmptyString.optional(),
    clientMode: browserClientModeSchema.optional(),
    sessionContext: browserSessionContextKindSchema.optional(),
    command: browserCommandSchema,
    /**
     * Set only by the agent's trusted browser broker after the user allowed a held account step
     * (specs/browser-account-actions-v153-row-1374.md); never part of the command a cell builds.
     */
    accountActionApproval: browserAccountActionApprovalSchema.optional(),
  })
  .strict();
export type OrvletBrowserExecuteParams = z.infer<typeof orvletBrowserExecuteParamsSchema>;

// browser command result is app/agent The result of the same source agreement; which duplicate_request_id To be used in real maintenance
// pending/running The limit of life cycle is rejected correlation key Conflict cannot rely on upward UUID Probability is guaranteed.
export const orvletBrowserExecuteResultSchema = browserCommandResultSchema;
export type OrvletBrowserExecuteResult = z.infer<typeof orvletBrowserExecuteResultSchema>;

/** Agent sends one Computer Use command to its host (specs/computer-use.md). */
export const orvletComputerUseExecuteParamsSchema = z
  .object({
    requestId: nonEmptyString,
    sessionId: nonEmptyString,
    turnId: nonEmptyString.optional(),
    toolCallId: nonEmptyString.optional(),
    workspaceKey: nonEmptyString.optional(),
    workspacePath: nonEmptyString.optional(),
    workspaceIdentity: nonEmptyString.optional(),
    remoteSessionId: nonEmptyString.optional(),
    command: computerUseCommandSchema,
  })
  .strict();
export type OrvletComputerUseExecuteParams = z.infer<typeof orvletComputerUseExecuteParamsSchema>;

export const orvletComputerUseExecuteResultSchema = computerUseExecuteResultSchema;
export type OrvletComputerUseExecuteResult = z.infer<typeof orvletComputerUseExecuteResultSchema>;

export const orvletUserInputOptionSchema = z
  .object({
    value: nonEmptyString,
    label: nonEmptyString,
    description: z.string().optional(),
    preview: z.string().optional(),
  })
  .strict();
export const orvletUserInputQuestionSchema = z
  .object({
    question: nonEmptyString,
    header: nonEmptyString,
    options: z.array(orvletUserInputOptionSchema).min(1),
    multiSelect: z.boolean().optional(),
  })
  .strict();
export type OrvletUserInputQuestion = z.infer<typeof orvletUserInputQuestionSchema>;

export const orvletUserInputRequestParamsSchema = z
  .object({
    requestId: nonEmptyString,
    sessionId: nonEmptyString,
    turnId: nonEmptyString.optional(),
    toolCallId: nonEmptyString.optional(),
    toolName: nonEmptyString.optional(),
    prompt: z.string().optional(),
    questions: z.array(orvletUserInputQuestionSchema).min(1).optional(),
    input: z.unknown().optional(),
    origin: orvletInteractionRequestOriginSchema.optional(),
    schema: z.unknown().optional(),
  })
  .strict();
export type OrvletUserInputRequestParams = z.infer<typeof orvletUserInputRequestParamsSchema>;

export const orvletUserInputResponseSchema = z
  .object({
    action: z.enum(["accept", "decline", "cancel"]),
    content: jsonObjectSchema.optional(),
    reason: z.string().optional(),
  })
  .strict();
export type OrvletUserInputResponse = z.infer<typeof orvletUserInputResponseSchema>;

export const orvletProviderRuntimeHeadersRequestReasonSchema = z.enum(["model-request", "hybrid-load"]);
export const orvletProviderCredentialBindingSchema = z.object({
  // Absent for a provider whose credential comes only from a credential source
  // (specs/cloud-provider-credentials.md).
  credentialRef: nonEmptyString.optional(),
  credentialSource: z.enum(["command", "aws", "google-adc"]).optional(),
  apiType: nonEmptyString,
  baseUrl: nonEmptyString,
}).strict();
export type OrvletProviderCredentialBinding = z.infer<typeof orvletProviderCredentialBindingSchema>;
/** A credential pool key id (specs/credential-pools.md): Key 1 or an opaque stored id. */
export const orvletCredentialPoolKeyIdSchema = z.string().regex(/^(?:primary|k-[0-9a-f]{12})$/u);
/** The previous attempt's result for the pool key it used; sent only after the Host named a pool key. */
export const orvletCredentialPoolOutcomeSchema = z
  .object({
    keyId: orvletCredentialPoolKeyIdSchema,
    outcome: z.enum(["rate_limited", "invalid"]),
    retryAfterMs: z.number().int().nonnegative().max(86_400_000).optional(),
  })
  .strict();
export type OrvletCredentialPoolOutcome = z.infer<typeof orvletCredentialPoolOutcomeSchema>;
/** An endpoint lease id of a local endpoint pool (specs/ollama-endpoint-pools.md): opaque, Host-issued. */
export const orvletProviderEndpointLeaseIdSchema = z.string().trim().min(1).max(128);
/** The logical request already holds this lease; the Host returns the same endpoint or nothing. */
export const orvletProviderEndpointLeaseBindingSchema = z
  .object({ leaseId: orvletProviderEndpointLeaseIdSchema })
  .strict();
export type OrvletProviderEndpointLeaseBinding = z.infer<typeof orvletProviderEndpointLeaseBindingSchema>;
/** A pooled endpoint's base URL: HTTP(S) on this machine or the user's local network, fixed `/v1` path. */
export function isOrvletProviderEndpointPoolBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username && !url.password && !url.search && !url.hash &&
      url.pathname === "/v1" &&
      isLocalNetworkHostName(url.hostname)
    );
  } catch {
    return false;
  }
}
function isLocalNetworkHostName(hostname: string): boolean {
  let host = hostname.trim().toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (!host) return false;
  if (host.includes(":")) {
    const bare = host.split("%")[0] ?? "";
    return bare === "::1" || /^fe[89ab][0-9a-f]:/u.test(bare) || /^f[cd][0-9a-f]{2}:/u.test(bare);
  }
  const octets = host.split(".");
  if (octets.length === 4 && octets.every((part) => /^\d{1,3}$/u.test(part) && Number(part) <= 255)) {
    const [a, b] = octets.map(Number) as [number, number];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
  }
  if (/^\d+(?:\.\d+)*$/u.test(host)) return false;
  return host === "localhost" || host.endsWith(".localhost") || (host.endsWith(".local") && host.length > 6);
}
export const orvletProviderEndpointPoolOutcomeSchema = z.enum([
  "success",
  "transient-failure",
  "rate-limited",
  "authentication-failure",
  "cancelled",
  // The upstream failed after the stream delivered content (specs/ollama-endpoint-pools.md).
  "partial-stream-failure",
]);
export type OrvletProviderEndpointPoolOutcome = z.infer<typeof orvletProviderEndpointPoolOutcomeSchema>;
export const orvletGitHubReferenceRequestParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    workspace: orvletWorkspaceRefSchema,
    reference: githubInternalReferenceSchema,
  })
  .strict();
export type OrvletGitHubReferenceRequestParams = z.infer<typeof orvletGitHubReferenceRequestParamsSchema>;
export const orvletGitHubReferenceResponseSchema = z.union([
  z.object({ ok: z.literal(true), document: githubReferenceDocumentSchema }).strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string().max(4096) }).strict(),
]);
export type OrvletGitHubReferenceResponse = z.infer<typeof orvletGitHubReferenceResponseSchema>;

export const orvletProviderRuntimeHeadersRequestParamsSchema = z
  .object({
    requestId: nonEmptyString,
    sessionId: nonEmptyString,
    turnId: nonEmptyString.optional(),
    workspace: orvletWorkspaceRefSchema,
    modelSelection: modelSelectionSchema,
    providerId: nonEmptyString,
    credentialBinding: orvletProviderCredentialBindingSchema.optional(),
    credentialOutcome: orvletCredentialPoolOutcomeSchema.optional(),
    // The previous physical request with a refreshable credential was rejected as
    // unauthenticated; the Host drops its cached credential and resolves it again.
    credentialRefresh: z.literal(true).optional(),
    // A later attempt of the logical request that already holds a local endpoint lease
    // (specs/ollama-endpoint-pools.md): the Host binds the same endpoint or reports it unavailable.
    endpointLease: orvletProviderEndpointLeaseBindingSchema.optional(),
    reason: orvletProviderRuntimeHeadersRequestReasonSchema,
  })
  .strict();
export type OrvletProviderRuntimeHeadersRequestParams = z.infer<
  typeof orvletProviderRuntimeHeadersRequestParamsSchema
>;

/** The request for cancellation only works on the workspace/session This round is updated. */
export const orvletProviderRuntimeHeadersCancelledSchema = z
  .object({
    requestId: nonEmptyString,
    sessionId: nonEmptyString,
    workspace: orvletWorkspaceRefSchema,
  })
  .strict();
export type OrvletProviderRuntimeHeadersCancelled = z.infer<
  typeof orvletProviderRuntimeHeadersCancelledSchema
>;

/**
 * Agent → Host: the logical model request holding a local endpoint lease ended with this outcome
 * (specs/ollama-endpoint-pools.md, "Pool routing"). Sent once per lease; the Host ignores a stale id.
 */
export const orvletProviderEndpointLeaseReleasedSchema = z
  .object({
    sessionId: nonEmptyString,
    workspace: orvletWorkspaceRefSchema,
    providerId: nonEmptyString,
    leaseId: orvletProviderEndpointLeaseIdSchema,
    outcome: orvletProviderEndpointPoolOutcomeSchema,
    retryAfterMs: z.number().int().nonnegative().max(86_400_000).optional(),
  })
  .strict();
export type OrvletProviderEndpointLeaseReleased = z.infer<typeof orvletProviderEndpointLeaseReleasedSchema>;

export const orvletProviderRuntimeHeadersResponseSchema = z.discriminatedUnion("headersApplied", [
  z
    .object({
      headersApplied: z.literal(true),
      hybridLoad: hybridLoadSchema.optional(),
      // Re-connection: Success must carry the current request of the certification material, not depend on the old Registry has been written.
      requestAuth: z
        .object({
          apiKey: nonEmptyString.optional(),
          headers: z.record(nonEmptyString, z.string()).optional(),
          // The saved credential (provider account) that signs this request (row 3073,
          // specs/rate-limits-and-reset.md). Per-response records name this account, not the
          // provider's active one. Never a key value.
          credentialRef: nonEmptyString.max(200).optional(),
          // Only for the Orvlet Engine provider: the running engine's loopback endpoint
          // (specs/orvlet-engine.md, "Provider binding"). The agent accepts it only for that provider.
          baseUrl: z.string().regex(/^http:\/\/127\.0\.0\.1:\d{1,5}\/v1$/u).optional(),
          // Only for a provider with a local endpoint pool (specs/ollama-endpoint-pools.md): the
          // pool member this request is bound to. The agent accepts it only for such a provider.
          endpoint: z
            .object({
              endpointId: nonEmptyString,
              baseUrl: z.string().max(1_200).refine(isOrvletProviderEndpointPoolBaseUrl),
            })
            .strict()
            .optional(),
          // Only for the Orvlet Engine provider (row 2927, specs/task-knob-tuning.md): the saved task
          // presets of this model, one per task kind. The agent fills only knobs the request leaves unset.
          taskPresets: requestTaskPresetsSchema.optional(),
          // AWS credentials the agent signs this request with (specs/cloud-provider-credentials.md).
          aws: z
            .object({
              accessKeyId: nonEmptyString,
              secretAccessKey: nonEmptyString,
              sessionToken: nonEmptyString.optional(),
            })
            .strict()
            .optional(),
        })
        .strict(),
      // The credential came from a source that can produce a new one when it is rejected.
      credentialRefreshable: z.literal(true).optional(),
      // Only for a provider with a credential pool (specs/credential-pools.md): the key id of this
      // attempt, whether it is available, and the pool size. Never a key value.
      credentialPool: z
        .object({
          keyId: orvletCredentialPoolKeyIdSchema,
          available: z.boolean(),
          poolSize: z.number().int().min(2).max(16),
        })
        .strict()
        .optional(),
      // Only for a provider with a local endpoint pool (specs/ollama-endpoint-pools.md): the lease
      // this logical request holds until the agent reports its outcome. Never a key value.
      endpointLease: z
        .object({
          leaseId: orvletProviderEndpointLeaseIdSchema,
          endpointId: nonEmptyString,
          poolSize: z.number().int().min(1).max(17),
        })
        .strict()
        .optional(),
      errorMessage: nonEmptyString.optional(),
    })
    .strict(),
  z
    .object({
      headersApplied: z.literal(false),
      errorMessage: nonEmptyString.optional(),
    })
    .strict(),
]);
export type OrvletProviderRuntimeHeadersResponse = z.infer<
  typeof orvletProviderRuntimeHeadersResponseSchema
>;

// ── bundled Server MCP the authority──
// ── Plugin management (list + enable/disable) ──
// Mirror image @orvlet/contracts of PluginMetadata, retain only UI Required sortable fields.
export const orvletPluginOptionValueSchema = z.union([z.string(), z.number(), z.boolean()]);
export type OrvletPluginOptionValue = z.infer<typeof orvletPluginOptionValueSchema>;
export const orvletPluginScopeSchema = z.enum(["user", "workspace"]);
export type OrvletPluginScope = z.infer<typeof orvletPluginScopeSchema>;
export const orvletPluginHookDetailSchema = z
  .object({
    event: nonEmptyString,
    matcher: z.string().optional(),
    type: z.enum(["command", "process"]),
    command: nonEmptyString,
    args: z.array(z.string()).optional(),
    async: z.boolean().optional(),
    shell: z.union([z.literal(true), z.string()]).optional(),
    timeout: z.number().positive().optional(),
    timeoutMs: z.number().int().positive().optional(),
    statusMessage: z.string().optional(),
    sourcePath: z.string(),
    runnable: z.boolean(),
  })
  .strict();
export const orvletPluginUserConfigOptionSchema = z
  .object({
    default: orvletPluginOptionValueSchema.optional(),
    description: z.string().optional(),
    required: z.boolean().optional(),
    sensitive: z.boolean().optional(),
    title: z.string().optional(),
    type: z.enum(["string", "number", "boolean", "directory", "file"]).optional(),
  })
  .strict();
export type OrvletPluginUserConfigOption = z.infer<typeof orvletPluginUserConfigOptionSchema>;

// Type of component and detailed window/The market details shared in the grouping order remain consistent: agent / command / skill / hook / mcp.
// Note: These three schema must be defined orvletPluginInfoSchema For the first time, because of the latter (.strict())of components The field cited them.
export const orvletPluginComponentKindSchema = z.enum(["agent", "command", "skill", "hook", "mcp", "lsp", "function"]);
export type OrvletPluginComponentKind = z.infer<typeof orvletPluginComponentKindSchema>;

export const orvletPluginComponentItemSchema = z
  .object({
    name: nonEmptyString,
    // Description from the components frontmatter (SKILL.md / command / agent)or manifest; They are ignored when they are missing, not falsified.
    description: z.string().optional(),
  })
  .strict();
export const orvletPluginComponentGroupSchema = z
  .object({
    kind: orvletPluginComponentKindSchema,
    items: z.array(orvletPluginComponentItemSchema),
  })
  .strict();
export type OrvletPluginComponentGroup = z.infer<typeof orvletPluginComponentGroupSchema>;

export const orvletPluginInfoSchema = z
  .object({
    id: nonEmptyString,
    name: nonEmptyString,
    description: z.string().optional(),
    version: z.string().optional(),
    enabled: z.boolean(),
    /** Why the administrator's plugin policy keeps this plugin off (specs/managed-policy.md). */
    managedBlockReason: z.string().optional(),
    source: nonEmptyString,
    marketplace: nonEmptyString,
    // manifest (plugin.json)The Author/Home Back Fields; Shop listing When missing, the detailed page information area uses it to the bottom.
    author: z.string().optional(),
    authorUrl: z.string().optional(),
    homepage: z.string().optional(),
    /** Manifest starter prompts (specs/plugin-starter-prompts.md). */
    starterPrompts: z.array(z.string().min(1).max(300)).max(6).optional(),
    skillCount: z.number().int().nonnegative().optional(),
    skillRootCount: z.number().int().nonnegative(),
    commandRootCount: z.number().int().nonnegative(),
    // List of authority components (name) + Optional description, by CLI The root directory of the plugins is listed, not related to the activation mode.
    // The details UI displays it directly, replacing the old "number contract, name joined on the UI side" fragile approach. Optional for compatibility with old payloads.
    components: z.array(orvletPluginComponentGroupSchema).optional(),
    /** Answer-card functions declared by the plugin (specs/plugin-answer-functions.md). */
    answerCardFunctions: z
      .array(
        z
          .object({
            name: nonEmptyString,
            description: z.string(),
            arguments: z.array(
              z.object({ name: nonEmptyString, type: z.enum(["number", "text", "boolean"]) }).strict(),
            ).max(4),
            returns: z.enum(["number", "text", "boolean"]),
            format: z.enum(["plain", "currency", "percent", "date"]).optional(),
            body: z.unknown().optional(),
            error: z.string().optional(),
          })
          .strict(),
      )
      .max(64)
      .optional(),
    declaredMcpServerNames: z.array(z.string()).optional(),
    hostMcpServerNames: z.array(z.string()).optional(),
    mcpServerNames: z.array(z.string()),
    hookDetails: z.array(orvletPluginHookDetailSchema).optional(),
    rootPath: z.string(),
    userConfig: z.record(z.string(), orvletPluginUserConfigOptionSchema).optional(),
    configuredOptions: z.record(z.string(), orvletPluginOptionValueSchema).optional(),
    // The absence says package available to; missing To be used to retain declared but the goal Host Unmatched configuration.
    packageStatus: z.literal("missing").optional(),
    rootSource: orvletPluginScopeSchema.optional(),
    enabledSource: orvletPluginScopeSchema.optional(),
    optionSources: z.record(z.string(), orvletPluginScopeSchema).optional(),
  })
  .strict();
export type OrvletPluginInfo = z.infer<typeof orvletPluginInfoSchema>;

export const orvletPluginDiagnosticSchema = z
  .object({
    code: z.string(),
    message: z.string(),
    severity: z.enum(["warning", "error"]).optional(),
    pluginId: z.string().optional(),
    /** Folder name of a plugin that failed before it had an id (never a full path). */
    pluginName: z.string().optional(),
  })
  .strict();
export type OrvletPluginDiagnostic = z.infer<typeof orvletPluginDiagnosticSchema>;

export const orvletPluginsListParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    configScope: orvletPluginScopeSchema.optional(),
  })
  .strict();
export const orvletPluginsListResultSchema = z
  .object({
    plugins: z.array(orvletPluginInfoSchema),
    diagnostics: z.array(orvletPluginDiagnosticSchema),
    /**
     * MCP server names defined outside plugins for this workspace (user configuration, every project
     * configuration from the repository root down, and environment variables), read with the CLI's
     * own config loader; the listing agent's own command-line options are not a source. Raw names;
     * callers compare them in model-visible form (specs/plugin-surfaces.md). Absent from older agents.
     */
    nonPluginMcpServerNames: z.array(z.string()).optional(),
  })
  .strict();
export type OrvletPluginsListResult = z.infer<typeof orvletPluginsListResultSchema>;

// ── Plugin Reference to Dialogue catalog──
// Session-scoped Read-only projection: tape sessionId → to be Session Confused identity when created catalog;
// not carrying → workspace current catalog (The new draft Picker). Identity and ability fields
// identifiers-only, Not carrying rootPath/Configuration and so on; Optional icon/displayName(I18n)/description(I18n)
// Only for UI Showing and Picker Search, not engaged in identity, authority or runtime reminder.
export const orvletPluginReferenceCatalogEntrySchema = z
  .object({
    // only referenceCatalogWithCategory Return; the old entrance retains the original structure.
    category: nonEmptyString.optional(),
    pluginId: nonEmptyString,
    name: nonEmptyString,
    marketplace: nonEmptyString,
    icon: z.string().optional(),
    // The shop listing of display-only Localization of the name display (long) icon For example: to Picker can be
    // Chinese name search/to show; locale Analysis of recovery shared of plugin-display-name helper.
    displayName: z.string().optional(),
    displayNameI18n: z.record(z.string(), z.string()).optional(),
    // Only for Picker showing, not entering the ability identity or model-only reminder.
    description: z.string().optional(),
    descriptionI18n: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean(),
    // not empty = with others enabled Plugin Shared manifest name of V1 fail closed The conflict:
    // Picker Prohibit and show the reasons runtime Analysis by ambiguous to jump.
    conflictingPluginIds: z.array(nonEmptyString),
    skillQualifiedNames: z.array(nonEmptyString),
    mcpServerNames: z.array(nonEmptyString),
    // previous Host Compatible with the empty number group when the field is not projected; only new Agent They will use it reminder live to gather.
    subagentNames: z.array(nonEmptyString).default([]),
    // Searchable `@` items the plugin exposes (specs/plugin-mention-items.md); absent from older agents.
    mentionItems: z.array(pluginMentionItemSchema).max(PLUGIN_MENTION_ITEMS_MAX).optional(),
  })
  .strict();
export type OrvletPluginReferenceCatalogEntry = z.infer<
  typeof orvletPluginReferenceCatalogEntrySchema
>;

export const orvletPluginsReferenceCatalogParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    // There is already Session of Picker must be brought sessionId to get session-owned catalog;
    // session There is no agreement error fail closed, The silence is prohibited workspace authority.
    sessionId: nonEmptyString.optional(),
  })
  .strict();
export type OrvletPluginsReferenceCatalogParams = z.infer<
  typeof orvletPluginsReferenceCatalogParamsSchema
>;
export const orvletPluginsReferenceCatalogResultSchema = z
  .object({
    authority: z.enum(["session", "workspace"]),
    plugins: z.array(orvletPluginReferenceCatalogEntrySchema),
  })
  .strict();
export type OrvletPluginsReferenceCatalogResult = z.infer<
  typeof orvletPluginsReferenceCatalogResultSchema
>;

// ── Skill Reference to Dialogue catalog──
// Read the new draft workspace Current lists; there are already Session to read AgentRuntime first context
// The result of the discovery is frozen at the start. the agreement only carries Composer Read only reference projections, not replacement Settings
// of Skill Interface is not sustainable runtime The Photo.
export const orvletSkillReferenceCatalogEntrySchema = z
  .object({
    id: nonEmptyString,
    name: nonEmptyString,
    description: z.string(),
    path: nonEmptyString,
    scope: z.enum(["workspace", "user", "plugin"]),
    enabled: z.literal(true),
    pluginName: nonEmptyString.optional(),
    /** Optional namespaced identifier (`server:skill` for MCP-served skills or `plugin:skill`). */
    qualifiedName: nonEmptyString.optional(),
    /** Present when this skill is served by a connected external MCP server (`#3400`). */
    mcpServer: nonEmptyString.optional(),
  })
  .strict();
export type OrvletSkillReferenceCatalogEntry = z.infer<typeof orvletSkillReferenceCatalogEntrySchema>;

export const orvletSkillsReferenceCatalogParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    // with sessionId It must be in the process resident Session; Unknown Session fail closed,
    // Forbidden to return workspace The current directory is new Skill to the old dialogue.
    sessionId: nonEmptyString.optional(),
  })
  .strict();
export type OrvletSkillsReferenceCatalogParams = z.infer<
  typeof orvletSkillsReferenceCatalogParamsSchema
>;
export const orvletSkillsReferenceCatalogResultSchema = z
  .object({
    authority: z.enum(["session", "workspace"]),
    skills: z.array(orvletSkillReferenceCatalogEntrySchema),
  })
  .strict();
export type OrvletSkillsReferenceCatalogResult = z.infer<
  typeof orvletSkillsReferenceCatalogResultSchema
>;

// ── The workflow has been preserved GUI The center──
// workspace , no session, take skills/referenceCatalog Example: Every time you call
// `<cwd>/.orvlet/workflows/`(The file will be removed when it is loaded.) form and @orvlet/contracts of
// saved-workflow.ts compatible with word — the direction is dependent
// contracts → shared, so here structurally again stated,
// rather than import; on both sides strict The form of bootstrap The sides of the protocol test bind each other.
export const orvletSavedWorkflowArgTypeSchema = z.enum(["string", "number", "boolean", "json"]);
export type OrvletSavedWorkflowArgType = z.infer<typeof orvletSavedWorkflowArgTypeSchema>;
export const orvletSavedWorkflowArgDeclarationSchema = z
  .object({
    type: orvletSavedWorkflowArgTypeSchema,
    description: z.string().optional(),
    required: z.boolean().optional(),
    default: z.unknown().optional(),
  })
  .strict();
export type OrvletSavedWorkflowArgDeclaration = z.infer<
  typeof orvletSavedWorkflowArgDeclarationSchema
>;
export const orvletSavedWorkflowArgsDeclarationSchema = z.record(
  z.string(),
  orvletSavedWorkflowArgDeclarationSchema,
);
export type OrvletSavedWorkflowArgsDeclaration = z.infer<
  typeof orvletSavedWorkflowArgsDeclarationSchema
>;
export const orvletSavedWorkflowMetaSchema = z
  .object({
    description: nonEmptyString,
    whenToUse: nonEmptyString.optional(),
    args: orvletSavedWorkflowArgsDeclarationSchema.optional(),
  })
  .strict();
export type OrvletSavedWorkflowMeta = z.infer<typeof orvletSavedWorkflowMetaSchema>;
// Two categories: Project Archive `<cwd>/.orvlet/workflows/`, The entire archive agent The Machine `~/.orvlet/workflows/`. The field of action is pushed from the directory where the document is located, frontmatter not existing scope.
export const orvletSavedWorkflowScopeSchema = z.enum(["project", "global"]);
export type OrvletSavedWorkflowScope = z.infer<typeof orvletSavedWorkflowScopeSchema>;
export const orvletSavedWorkflowEntrySchema = z
  .object({
    name: nonEmptyString,
    description: z.string(),
    whenToUse: z.string().optional(),
    args: orvletSavedWorkflowArgsDeclarationSchema.optional(),
    scope: orvletSavedWorkflowScopeSchema,
    path: nonEmptyString,
  })
  .strict();
export type OrvletSavedWorkflowEntry = z.infer<typeof orvletSavedWorkflowEntrySchema>;
export const orvletSavedWorkflowInvalidEntrySchema = z
  .object({ path: nonEmptyString, reason: nonEmptyString })
  .strict();
export type OrvletSavedWorkflowInvalidEntry = z.infer<typeof orvletSavedWorkflowInvalidEntrySchema>;
/** The name is illegal / not found / frontmatter badly / wrong reading
 * — and core store of resolve failure is corresponding literally. */
export const orvletSavedWorkflowFailureReasonSchema = z.enum([
  "invalid_name",
  "not_found",
  "parse_error",
  "read_error",
]);
export type OrvletSavedWorkflowFailureReason = z.infer<typeof orvletSavedWorkflowFailureReasonSchema>;
const orvletSavedWorkflowFailureSchema = z
  .object({
    ok: z.literal(false),
    reason: orvletSavedWorkflowFailureReasonSchema,
    detail: z.string().optional(),
  })
  .strict();

export const orvletWorkflowsListParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    // The lack of province `project`(This project is given `global` Time to clean the machine `~/.orvlet/workflows/`; at this time `workspace`
    // I have to fill, but only **when the carrier operates** — the
    // protocol processor does not read its path to the global archive.
    scope: orvletSavedWorkflowScopeSchema.optional(),
  })
  .strict();
export type OrvletWorkflowsListParams = z.infer<typeof orvletWorkflowsListParamsSchema>;
export const orvletWorkflowsListResultSchema = z
  .object({
    workflows: z.array(orvletSavedWorkflowEntrySchema),
    invalid: z.array(orvletSavedWorkflowInvalidEntrySchema),
    // Deleted directory (local absolute route), even if the directory is not yet available, also returns: GUI The document is listening to it watch.
    dir: nonEmptyString,
  })
  .strict();
export type OrvletWorkflowsListResult = z.infer<typeof orvletWorkflowsListResultSchema>;

export const orvletWorkflowsGetParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    name: nonEmptyString,
    // Lack of province `project`; `global` Only check the entire roots.`workspace` The word with list (The entire archive is only a carrier).
    scope: orvletSavedWorkflowScopeSchema.optional(),
  })
  .strict();
export type OrvletWorkflowsGetParams = z.infer<typeof orvletWorkflowsGetParamsSchema>;
export const orvletWorkflowsGetResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      name: nonEmptyString,
      path: nonEmptyString,
      scope: orvletSavedWorkflowScopeSchema,
      meta: orvletSavedWorkflowMetaSchema,
      /** The Screenplay ( frontmatter The following by byte), that is, the one that is typically checked and executed. */
      script: z.string(),
      /** SHA-256 of the whole file; the visual editor saves against it. Absent from older hosts. */
      sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    })
    .strict(),
  orvletSavedWorkflowFailureSchema,
]);
export type OrvletWorkflowsGetResult = z.infer<typeof orvletWorkflowsGetResultSchema>;

export const orvletWorkflowsUpdateMetaParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    name: nonEmptyString,
    meta: orvletSavedWorkflowMetaSchema,
    // Lack of province `project`; `global` It is only written on the whole line.`workspace` The word with list.
    scope: orvletSavedWorkflowScopeSchema.optional(),
  })
  .strict();
export type OrvletWorkflowsUpdateMetaParams = z.infer<typeof orvletWorkflowsUpdateMetaParamsSchema>;
export const orvletWorkflowsUpdateMetaResultSchema = z.union([
  z.object({ ok: z.literal(true), path: nonEmptyString }).strict(),
  orvletSavedWorkflowFailureSchema,
]);
export type OrvletWorkflowsUpdateMetaResult = z.infer<typeof orvletWorkflowsUpdateMetaResultSchema>;

export const orvletWorkflowsDeleteParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    name: nonEmptyString,
    // Lack of province `project`; `global` Time to scope Remove the root (no longer write dead) roots[0]).`workspace` The word with list.
    scope: orvletSavedWorkflowScopeSchema.optional(),
  })
  .strict();
export type OrvletWorkflowsDeleteParams = z.infer<typeof orvletWorkflowsDeleteParamsSchema>;
export const orvletWorkflowsDeleteResultSchema = z.union([
  z.object({ ok: z.literal(true), path: nonEmptyString }).strict(),
  orvletSavedWorkflowFailureSchema,
]);
export type OrvletWorkflowsDeleteResult = z.infer<typeof orvletWorkflowsDeleteResultSchema>;

export const ORVLET_WORKFLOWS_RUNS_MAX_LIMIT = 50;
export const orvletWorkflowsRunsParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    /** As long as this name run (`dwf_run.name` Lack of value; Lack of total value; The whole project run. */
    name: nonEmptyString.optional(),
    limit: z.number().int().min(1).max(ORVLET_WORKFLOWS_RUNS_MAX_LIMIT),
    // Lack of province `project`: Only check `dwf_run.cwd === workspacePath` of run.`global` when**No**by cwd and filtered,
    // Over all projects take the name of the operation history (Global workflow runs in any project, history thus runs through cwd); Results of Belt `cwd`
    // of GUI The target project.`workspace` The word with list (The entire archive is only a carrier).
    scope: orvletSavedWorkflowScopeSchema.optional(),
  })
  .strict();
export type OrvletWorkflowsRunsParams = z.infer<typeof orvletWorkflowsRunsParamsSchema>;
// Three final words: errored = The script is wrong stopped = can be restored (can be restored)
export const orvletSavedWorkflowRunStatusSchema = z.enum([
  "pending",
  "running",
  "completed",
  "errored",
  "stopped",
]);
export type OrvletSavedWorkflowRunStatus = z.infer<typeof orvletSavedWorkflowRunStatusSchema>;
export const orvletSavedWorkflowRunStopReasonSchema = z.enum([
  "user",
  "model",
  "provider",
  "interrupted",
  "superseded",
]);
export const orvletSavedWorkflowRunSchema = z
  .object({
    runId: nonEmptyString,
    name: z.string().optional(),
    status: orvletSavedWorkflowRunStatusSchema,
    // `status === "stopped"` Just present.
    stopReason: orvletSavedWorkflowRunStopReasonSchema.optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
    spentTokens: z.number(),
    /** Launch its session with CreateWorkflow Tools calling: There are both can open instance details from the center. */
    parentSessionId: z.string().optional(),
    toolCallId: z.string().optional(),
    args: z.record(z.string(), z.unknown()).optional(),
    // The actual implementation of project (`dwf_run.cwd`). The entire archive `workflows/runs` by trans cwd and the question, GUI Use it to give
    // Each line of the project; it is equal to the project file variable workspacePath, GUI The old man is missing.
    cwd: z.string().optional(),
    // This time it was published**User Product**: History of the center operations
    // Draws a word after the kind chip, tagging posts as "new output" from the last completed run of this part.
    // ⚠ The term: here artifact It is a script `artifact.*` Published to the user viewed output, not the upper layer of the script’s return value.
    // Only bringing chip The painting field (≤ 8 Item, get the latest version of the metadata; bytes and articles v4 Question is read as required.
    // optional, Photo above `cwd` Examples of: Old CLI Not out, less one key is degradation is not a mistake.
    artifacts: z
      .array(
        z
          .object({
            id: nonEmptyString,
            kind: z.enum(["file", "markdown", "chart", "table", "metrics", "board"]),
            title: z.string().optional(),
            version: z.number(),
            contentType: z.string().optional(),
          })
          .strict(),
      )
      .max(8)
      .optional(),
  })
  .strict();
export type OrvletSavedWorkflowRun = z.infer<typeof orvletSavedWorkflowRunSchema>;
export const orvletWorkflowsRunsResultSchema = z
  .object({
    runs: z.array(orvletSavedWorkflowRunSchema),
    /** Really present: More run Not to enter this page (more one judgment, no) length === limit). */
    truncated: z.literal(true).optional(),
  })
  .strict();
export type OrvletWorkflowsRunsResult = z.infer<typeof orvletWorkflowsRunsResultSchema>;

// workflows/move: Transfer the same name file to the entire plane `workspace` The project root.**Only this always**: The project→The overall situation is not the transfer of documents but the summary of the model (‘upgrade to
// Global is starting a new session on this project SaveWorkflow Therefore, there is no `to` The user and the user, rename The priority, EXDEV
// Returning copy+unlink; not to change, not to change (frontmatter not
// existing scope); `move` not covered — the goal is rejected
// (Coverage is SaveWorkflow The only action identified is the window, no change 7).`workspace` It is both the carrier operation and the target project.
export const orvletWorkflowsMoveParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    name: nonEmptyString,
  })
  .strict();
export type OrvletWorkflowsMoveParams = z.infer<typeof orvletWorkflowsMoveParamsSchema>;
export const orvletWorkflowsMoveResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      /** Source point route (Global root, before moving). */
      from: nonEmptyString,
      /** The target point route (project root, move everywhere). */
      to: nonEmptyString,
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      // target_exists: The target list has the same name ( move not covered; not_found: The source does not have this name;
      // read_error / write_error: when transportation I/O The failure; invalid_name: The name has not passed.
      reason: z.enum(["invalid_name", "not_found", "target_exists", "read_error", "write_error"]),
      path: z.string().optional(),
      detail: z.string().optional(),
    })
    .strict(),
]);
export type OrvletWorkflowsMoveResult = z.infer<typeof orvletWorkflowsMoveResultSchema>;

// Visual workflow editor (specs/visual-workflow-editor.md): check a script with the same analyzer
// and display as CreateWorkflow, save the whole file with optimistic concurrency and keep the
// replaced file as a version, list versions and restore one. None of these methods runs a workflow.
export const orvletWorkflowsCheckParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    script: z.string().max(1_000_000),
  })
  .strict();
export type OrvletWorkflowsCheckParams = z.infer<typeof orvletWorkflowsCheckParamsSchema>;
export const orvletWorkflowsCheckResultSchema = z
  .object({
    ok: z.boolean(),
    display: orvletCreateWorkflowToolResultDisplaySchema,
  })
  .strict();
export type OrvletWorkflowsCheckResult = z.infer<typeof orvletWorkflowsCheckResultSchema>;

const orvletSavedWorkflowSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const orvletWorkflowsWriteResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      path: nonEmptyString,
      sha256: orvletSavedWorkflowSha256Schema,
      /** The version that now holds the replaced file; absent when nothing was replaced. */
      keptVersionId: nonEmptyString.optional(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      // conflict: the file on disk is not the one the editor opened (or exists when creating);
      // compile_failed: the script does not pass the workflow analyzer and nothing was written.
      reason: z.enum(["invalid_name", "not_found", "conflict", "compile_failed", "parse_error", "read_error"]),
      detail: z.string().optional(),
      currentSha256: orvletSavedWorkflowSha256Schema.nullable().optional(),
      display: orvletCreateWorkflowToolResultDisplaySchema.optional(),
    })
    .strict(),
]);
export const orvletWorkflowsSaveParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    name: nonEmptyString,
    scope: orvletSavedWorkflowScopeSchema.optional(),
    meta: orvletSavedWorkflowMetaSchema,
    script: z.string().max(1_000_000),
    /** SHA-256 of the file the editor opened, or null to create a new workflow. */
    expectedSha256: orvletSavedWorkflowSha256Schema.nullable(),
  })
  .strict();
export type OrvletWorkflowsSaveParams = z.infer<typeof orvletWorkflowsSaveParamsSchema>;
export const orvletWorkflowsSaveResultSchema = orvletWorkflowsWriteResultSchema;
export type OrvletWorkflowsSaveResult = z.infer<typeof orvletWorkflowsSaveResultSchema>;

export const orvletWorkflowsVersionsParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    name: nonEmptyString,
    scope: orvletSavedWorkflowScopeSchema.optional(),
  })
  .strict();
export type OrvletWorkflowsVersionsParams = z.infer<typeof orvletWorkflowsVersionsParamsSchema>;
export const orvletSavedWorkflowVersionSchema = z
  .object({
    id: nonEmptyString,
    savedAt: z.number().int().nonnegative(),
    sha256: orvletSavedWorkflowSha256Schema,
    description: z.string(),
  })
  .strict();
export type OrvletSavedWorkflowVersion = z.infer<typeof orvletSavedWorkflowVersionSchema>;
export const orvletWorkflowsVersionsResultSchema = z.union([
  z.object({ ok: z.literal(true), versions: z.array(orvletSavedWorkflowVersionSchema) }).strict(),
  orvletSavedWorkflowFailureSchema,
]);
export type OrvletWorkflowsVersionsResult = z.infer<typeof orvletWorkflowsVersionsResultSchema>;

export const orvletWorkflowsGetVersionParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    name: nonEmptyString,
    scope: orvletSavedWorkflowScopeSchema.optional(),
    versionId: nonEmptyString,
  })
  .strict();
export type OrvletWorkflowsGetVersionParams = z.infer<typeof orvletWorkflowsGetVersionParamsSchema>;
export const orvletWorkflowsGetVersionResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      meta: orvletSavedWorkflowMetaSchema,
      script: z.string(),
      sha256: orvletSavedWorkflowSha256Schema,
    })
    .strict(),
  orvletSavedWorkflowFailureSchema,
]);
export type OrvletWorkflowsGetVersionResult = z.infer<typeof orvletWorkflowsGetVersionResultSchema>;

export const orvletWorkflowsRestoreVersionParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    name: nonEmptyString,
    scope: orvletSavedWorkflowScopeSchema.optional(),
    versionId: nonEmptyString,
    /** SHA-256 of the current file the editor shows. */
    expectedSha256: orvletSavedWorkflowSha256Schema.nullable(),
  })
  .strict();
export type OrvletWorkflowsRestoreVersionParams = z.infer<typeof orvletWorkflowsRestoreVersionParamsSchema>;
export const orvletWorkflowsRestoreVersionResultSchema = orvletWorkflowsWriteResultSchema;
export type OrvletWorkflowsRestoreVersionResult = z.infer<typeof orvletWorkflowsRestoreVersionResultSchema>;

export const orvletPluginsSetEnabledParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    pluginId: nonEmptyString,
    enabled: z.boolean(),
    operationId: nonEmptyString.optional(),
    scope: orvletPluginScopeSchema.optional(),
  })
  .strict();
export const orvletPluginsSetEnabledResultSchema = z
  .object({
    plugin: orvletPluginInfoSchema,
    enabled: z.boolean(),
  })
  .strict();
export type OrvletPluginsSetEnabledResult = z.infer<typeof orvletPluginsSetEnabledResultSchema>;

// Information about the store ( Store Listing): Showing subjects of the directory items carrying display subjects (showing names)/icon/Classification/The author/linked/hero/
// Examples of indications), all option, UI Treatment by down-level matrix when missing (photo head picture)/Hidden blocks/to ignore the information).
// i18n adopted `<field>I18n` map, locale Analysis of recovery shared of plugin-display-name helper.
export const orvletPluginStoreListingSchema = z
  .object({
    displayName: z.string().optional(),
    displayNameI18n: z.record(z.string(), z.string()).optional(),
    descriptionI18n: z.record(z.string(), z.string()).optional(),
    icon: z.string().optional(),
    category: z.string().optional(),
    author: z.string().optional(),
    authorUrl: z.string().optional(),
    homepage: z.string().optional(),
    privacyPolicy: z.string().optional(),
    termsOfService: z.string().optional(),
    heroImage: z.string().optional(),
    examplePrompts: z.array(z.string()).optional(),
    examplePromptsI18n: z.record(z.string(), z.array(z.string())).optional(),
    /**
     * Plugins requiring a paid plan: the marketplace directory listing states `requiresPaidPlan: true`,
     * and the UI shows an indicator icon to the right of the title. It is described as "Usability Conditions" rather than "Plugins are a paid good"—
     * it does not participate in the installation gate prohibition or invoice, nor in the name or specific package product name.
     */
    requiresPaidPlan: z.boolean().optional(),
  })
  .strict();
export type OrvletPluginStoreListing = z.infer<typeof orvletPluginStoreListingSchema>;

export const orvletPluginMarketplaceSummarySchema = z
  .object({
    id: nonEmptyString,
    name: nonEmptyString,
    source: jsonObjectSchema,
    description: z.string().optional(),
    lastUpdated: z.string().optional(),
    pluginCount: z.number().int().nonnegative(),
    isOfficial: z.boolean().optional(),
    /** Registered by default (specs/plugin-sources.md, "Default marketplaces"); the UI labels it Default. */
    isDefault: z.boolean().optional(),
    // Retired: older agents sent a hosted catalog's featured list here. Still accepted so their summaries parse,
    // but nothing produces or reads it.
    featured: z.array(z.string()).optional(),
    refreshFailure: z
      .object({
        code: z.string(),
        failedAt: z.string(),
        message: z.string(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type OrvletPluginMarketplaceSummary = z.infer<typeof orvletPluginMarketplaceSummarySchema>;

export const orvletAvailablePluginSummarySchema = z
  .object({
    id: nonEmptyString,
    name: nonEmptyString,
    marketplace: nonEmptyString,
    description: z.string().optional(),
    /** Declared by the cached source entry; absent means unknown, not unlicensed or approved. */
    license: z.string().max(512).optional(),
    version: z.string().optional(),
    installed: z.boolean(),
    componentTypes: z.array(z.string()).optional(),
    listing: orvletPluginStoreListingSchema.optional(),
    /** Why the plugin fits the current folder (declared relevance signals that matched); at most 8 short reasons. */
    suggestedForFolder: z.array(z.string().max(300)).max(8).optional(),
  })
  .strict();
export type OrvletAvailablePluginSummary = z.infer<typeof orvletAvailablePluginSummarySchema>;

export const orvletInstalledPluginSummarySchema = z
  .object({
    id: nonEmptyString,
    name: nonEmptyString,
    marketplace: nonEmptyString,
    description: z.string().optional(),
    version: z.string().optional(),
    enabled: z.boolean(),
    scope: orvletPluginScopeSchema,
    installPath: z.string().optional(),
    installedAt: z.string().optional(),
    componentTypes: z.array(z.string()).optional(),
    hookDetails: z.array(orvletPluginHookDetailSchema).optional(),
    updateStatus: z.enum(["none", "update-available", "version-changed"]).optional(),
    latestVersion: z.string().optional(),
    managedBlockReason: z.string().optional(),
    listing: orvletPluginStoreListingSchema.optional(),
  })
  .strict();
export type OrvletInstalledPluginSummary = z.infer<typeof orvletInstalledPluginSummarySchema>;

export const orvletPluginsOverviewParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    configScope: orvletPluginScopeSchema.optional(),
  })
  .strict();
export const orvletPluginsOverviewResultSchema = z
  .object({
    marketplaces: z.array(orvletPluginMarketplaceSummarySchema),
    availablePlugins: z.array(orvletAvailablePluginSummarySchema),
    installedPlugins: z.array(orvletInstalledPluginSummarySchema),
    restorableBuiltins: z.array(orvletAvailablePluginSummarySchema),
    diagnostics: z.array(orvletPluginDiagnosticSchema),
    capability: z
      .object({
        supported: z.boolean(),
        reason: z.string().optional(),
      })
      .strict(),
  })
  .strict();
export type OrvletPluginsOverviewResult = z.infer<typeof orvletPluginsOverviewResultSchema>;

export const orvletPluginsMarketplaceAddParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    source: nonEmptyString,
    dryRun: z.boolean().optional(),
    operationId: nonEmptyString.optional(),
  })
  .strict();
export const orvletPluginsMarketplaceRemoveParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    marketplace: nonEmptyString,
  })
  .strict();
export const orvletPluginsMarketplaceRestoreDefaultsParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
  })
  .strict();
export const orvletPluginsMarketplaceUpdateParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    marketplace: nonEmptyString.optional(),
    operationId: nonEmptyString.optional(),
  })
  .strict();
export const orvletPluginsMarketplaceMutationResultSchema = z
  .object({
    marketplace: orvletPluginMarketplaceSummarySchema.optional(),
    marketplaces: z.array(orvletPluginMarketplaceSummarySchema).optional(),
    /** Ids of the default marketplaces a restore registered again (restoreDefaults only). */
    restored: z.array(nonEmptyString).optional(),
    diagnostics: z.array(orvletPluginDiagnosticSchema).optional(),
  })
  .strict();
export type OrvletPluginsMarketplaceMutationResult = z.infer<
  typeof orvletPluginsMarketplaceMutationResultSchema
>;

export const orvletPluginContentReviewSchema = z.object({
  reviewId: z.string().uuid(), expiresAt: z.number().int().positive(), complete: z.boolean(),
  plugins: z.array(z.object({
    id: z.string().min(1).max(512), digest: z.string().regex(/^[a-f0-9]{64}$/u), complete: z.boolean(),
    // 512 files: the scan bound of specs/plugin-content-review.md (the shipped guide alone is 277).
    files: z.array(z.object({ path: z.string().max(4096), sha256: z.string().regex(/^[a-f0-9]{64}$/u), bytes: z.number().int().nonnegative(), mode: z.number().int().min(0).max(4095), inspection: z.enum(["text", "opaque", "git-metadata"]) }).strict()).max(512),
    findings: z.array(z.object({ path: z.string().max(4096), line: z.number().int().positive(), rule: z.string().max(80), explanation: z.string().max(512) }).strict()).max(1000),
    issues: z.array(z.object({ path: z.string().max(4096), reason: z.string().max(512) }).strict()).max(4096),
  }).strict()).max(16),
}).strict();
export type OrvletPluginContentReview = z.infer<typeof orvletPluginContentReviewSchema>;

export const orvletPluginsInstallParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    reviewContent: z.boolean().optional(),
    contentReviewId: z.string().uuid().optional(),
    pluginName: nonEmptyString,
    marketplace: nonEmptyString,
    scope: orvletPluginScopeSchema.optional(),
    dryRun: z.boolean().optional(),
    operationId: nonEmptyString.optional(),
  })
  .strict();
export const orvletPluginsCancelOperationParamsSchema = z
  .object({
    operationId: nonEmptyString,
  })
  .strict();
export type OrvletPluginsCancelOperationParams = z.infer<
  typeof orvletPluginsCancelOperationParamsSchema
>;

export const orvletPluginsCancelOperationResultSchema = z
  .object({
    operationId: nonEmptyString,
    cancelled: z.boolean(),
  })
  .strict();
export type OrvletPluginsCancelOperationResult = z.infer<
  typeof orvletPluginsCancelOperationResultSchema
>;
export const orvletPluginsUninstallParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    pluginId: nonEmptyString.optional(),
    pluginName: nonEmptyString.optional(),
    marketplace: nonEmptyString.optional(),
    removeCache: z.boolean().optional(),
  })
  .strict();
export const orvletPluginsInstallResultSchema = z
  .object({
    contentReview: orvletPluginContentReviewSchema.optional(),
    installedPlugins: z.array(orvletInstalledPluginSummarySchema),
    dependencyClosure: z.array(z.string()),
    diagnostics: z.array(orvletPluginDiagnosticSchema),
  })
  .strict();
export type OrvletPluginsInstallResult = z.infer<typeof orvletPluginsInstallResultSchema>;

export const orvletPluginsUninstallResultSchema = z
  .object({
    removedPlugin: orvletInstalledPluginSummarySchema.optional(),
    diagnostics: z.array(orvletPluginDiagnosticSchema),
  })
  .strict();
export type OrvletPluginsUninstallResult = z.infer<typeof orvletPluginsUninstallResultSchema>;

export const orvletPluginsUpdateParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    reviewContent: z.boolean().optional(),
    contentReviewId: z.string().uuid().optional(),
    pluginId: nonEmptyString.optional(),
    marketplace: nonEmptyString.optional(),
  })
  .strict();
export const orvletPluginsRestoreBuiltinParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    pluginId: nonEmptyString,
    reviewContent: z.boolean().optional(),
    contentReviewId: z.string().uuid().optional(),
  })
  .strict();
export const orvletPluginsRestoreBuiltinResultSchema = z
  .object({
    pluginId: nonEmptyString,
    contentReview: orvletPluginContentReviewSchema.optional(),
    diagnostics: z.array(orvletPluginDiagnosticSchema),
  })
  .strict();
export type OrvletPluginsRestoreBuiltinResult = z.infer<
  typeof orvletPluginsRestoreBuiltinResultSchema
>;

export const orvletPluginsConfigureParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    pluginId: nonEmptyString,
    options: jsonObjectSchema,
    clearOptionKeys: z.array(nonEmptyString).optional(),
    scope: orvletPluginScopeSchema.optional(),
    dryRun: z.boolean().optional(),
  })
  .strict();
export const orvletPluginsConfigureResultSchema = z
  .object({
    pluginId: nonEmptyString,
    diagnostics: z.array(orvletPluginDiagnosticSchema),
  })
  .strict();
export type OrvletPluginsConfigureResult = z.infer<typeof orvletPluginsConfigureResultSchema>;

export const orvletPluginsResetConfigParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    pluginId: nonEmptyString,
    scope: orvletPluginScopeSchema.optional(),
  })
  .strict();
export type OrvletPluginsResetConfigParams = z.infer<typeof orvletPluginsResetConfigParamsSchema>;

export const orvletPluginsValidateParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    pluginName: nonEmptyString.optional(),
    marketplace: nonEmptyString.optional(),
    source: nonEmptyString.optional(),
  })
  .strict();
export const orvletPluginsValidateResultSchema = z
  .object({
    ok: z.boolean(),
    diagnostics: z.array(orvletPluginDiagnosticSchema),
    compatibility: z
      .object({
        runnable: z.array(z.string()),
        diagnosticOnly: z.array(z.string()),
        unsupported: z.array(z.string()),
      })
      .strict(),
  })
  .strict();
export type OrvletPluginsValidateResult = z.infer<typeof orvletPluginsValidateResultSchema>;

// plugins/describe: Retrieves plugin manifest metadata including component names and descriptions.
// Installed plugins read from local cache; uninstalled plugins inspect candidate sources.
export const orvletPluginsDescribeParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    pluginName: nonEmptyString,
    marketplace: nonEmptyString,
  })
  .strict();
export const orvletPluginsDescribeResultSchema = z
  .object({
    components: z.array(orvletPluginComponentGroupSchema),
    diagnostics: z.array(orvletPluginDiagnosticSchema).optional(),
    // Inside the package plugin.json Showable return fields; not installed candidate details page information area in the store listing Lack at the absence.
    metadata: z
      .object({
        author: z.string().optional(),
        authorUrl: z.string().optional(),
        homepage: z.string().optional(),
        version: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type OrvletPluginsDescribeResult = z.infer<typeof orvletPluginsDescribeResultSchema>;

export const orvletAutomationScheduleRuleSchema = z
  .object({
    unit: z.enum(["minute", "hourly", "daily", "weekly", "monthly", "yearly"]),
    interval: z.number().int().positive(),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
    anchorAt: z.number().int(),
    weekdays: z.array(z.number().int().min(0).max(6)).optional(),
    monthDays: z.array(z.number().int().min(1).max(31)).optional(),
    /** yearly and use: 1-12 Humanity Month: Lack of Returns anchorAt the month, compatible with older records that lack this field. */
    months: z.array(z.number().int().min(1).max(12)).optional(),
    monthlyMode: z.enum(["date", "weekday"]).optional(),
  })
  .strict();
export type OrvletAutomationScheduleRuleProtocol = z.infer<typeof orvletAutomationScheduleRuleSchema>;

/** Session Side Spacing Cycle carrier of unit and the (and scheduleRule.unit The same group). */
export const orvletAutomationIntervalUnitSchema = z.enum([
  "minute",
  "hourly",
  "daily",
  "weekly",
  "monthly",
  "yearly",
]);

export const orvletAutomationProtocolSchema = z
  .object({
    automationId: nonEmptyString,
    title: z.string(),
    // Empty for an automation with an event trigger, which has no schedule (specs/automation-triggers.md).
    cronExpr: z.string(),
    prompt: nonEmptyString,
    modelSelection: modelSelectionSchema.optional(),
    mode: orvletTaskModeSchema.optional(),
    targetTaskId: nonEmptyString.optional(),
    enabled: z.boolean(),
    lifecycleStatus: z.enum(["active", "completed", "failed", "paused"]),
    nextRunAt: timestampMsSchema.optional(),
    lastRunAt: timestampMsSchema.optional(),
    runCount: z.number().int().nonnegative(),
    recurring: z.boolean(),
    maxRuns: z.number().int().positive().optional(),
    // Customized repeat rules; the absence of the period of conversion returns to the analysis cronExpr. Session card must read to this field to be displayed
    // cron The real intervals that cannot be expressed (such as each 50 Hours, every time 40 days, compatible with cronExpr Only 0 * * * *).
    scheduleRule: orvletAutomationScheduleRuleSchema.optional(),
    // Per-run budget (specs/model-cost-and-budgets.md "Automation budget"); absent means unlimited.
    budget: z
      .object({
        tokenBudget: z.number().int().positive().optional(),
        costBudgetUsd: z.number().finite().positive().optional(),
      })
      .strict()
      .optional(),
    // Event trigger instead of a schedule (specs/automation-triggers.md); read-only for the agent.
    eventTrigger: z
      .object({
        kind: z.enum(ORVLET_AGENT_AUTOMATION_EVENT_TRIGGER_KINDS),
        glob: z.string().optional(),
        debounceSeconds: z.number().int().positive().optional(),
        forge: z.enum(["github", "gitlab"]).optional(),
        pollSeconds: z.number().int().positive().optional(),
        allowedAuthors: z.array(z.string().max(120)).max(20).optional(),
        includeUpdates: z.boolean().optional(),
        includeDrafts: z.boolean().optional(),
        script: z.string().max(300).optional(),
        intervalSeconds: z.number().int().positive().optional(),
        // MCP event triggers (specs/automation-triggers.md "MCP events").
        serverUrl: z.string().max(2048).optional(),
        event: z.string().max(200).optional(),
        arguments: z.record(z.string(), z.unknown()).optional(),
        // GitHub pull-request webhook (specs/github-webhook-review-trigger.md): `owner/repo`; the secret ID stays on the Host.
        repository: z.string().max(200).optional(),
      })
      .strict()
      .optional(),
  })
  // Not strict: an automation from a newer Host may carry fields this agent does not know yet; they
  // are dropped instead of failing the whole answer. The Host still sends only advertised fields.
  .strip();
export type OrvletAutomationProtocol = z.infer<typeof orvletAutomationProtocolSchema>;

export const orvletAutomationCreateParamsSchema = z
  .object({
    title: z.string().optional(),
    cronExpr: nonEmptyString,
    relativeDelayMinutes: z.number().int().positive().max(525_600).optional(),
    prompt: nonEmptyString,
    modelSelection: modelSelectionSchema.optional(),
    mode: orvletTaskModeSchema.optional(),
    targetTaskId: nonEmptyString.optional(),
    recurring: z.boolean().optional(),
    maxRuns: z.number().int().positive().optional(),
    // Session Custom Repeat carrier: Every one N minutes/hours/days/Weekly/month/This field is annually united to authority scheduleRule,
    // cronExpr Only legal compatibility.
    intervalUnit: orvletAutomationIntervalUnitSchema.optional(),
    interval: z.number().int().min(1).max(200).optional(),
  })
  .strict()
  // intervalUnit and interval It must be accompanied by submission (only submitted one uncertain real interval).
  .refine((input) => (input.intervalUnit === undefined) === (input.interval === undefined), {
    message: "intervalUnit and interval must be set together",
    path: ["interval"],
  })
  // The cycle carrier Relatively delayed oral conflict with one-sex, prohibited co-communication.
  .refine((input) => input.intervalUnit === undefined || input.relativeDelayMinutes === undefined, {
    message: "intervalUnit cannot combine with a relative delayMinutes",
    path: ["intervalUnit"],
  })
  .refine((input) => input.intervalUnit === undefined || input.recurring !== false, {
    message: "intervalUnit is a recurring carrier and cannot combine with recurring=false",
    path: ["recurring"],
  })
  .refine((input) => input.intervalUnit === undefined || input.maxRuns === undefined, {
    message: "intervalUnit is a recurring carrier and cannot combine with maxRuns",
    path: ["maxRuns"],
  });
export type OrvletAutomationCreateProtocolParams = z.infer<typeof orvletAutomationCreateParamsSchema>;

export const orvletAutomationCreateResultSchema = z
  .object({ automation: orvletAutomationProtocolSchema })
  .strict();
export type OrvletAutomationCreateProtocolResult = z.infer<typeof orvletAutomationCreateResultSchema>;

export const orvletAutomationUpdateParamsSchema = z
  .object({
    automationId: nonEmptyString,
    title: nonEmptyString.optional(),
    cronExpr: nonEmptyString.optional(),
    prompt: nonEmptyString.optional(),
    recurring: z.boolean().optional(),
    maxRuns: z.number().int().positive().nullable().optional(),
    // Session Custom Repeat carrier (same create The side language).
    intervalUnit: orvletAutomationIntervalUnitSchema.optional(),
    interval: z.number().int().min(1).max(200).optional(),
  })
  .strict()
  .refine(
    (input) =>
      input.title !== undefined ||
      input.cronExpr !== undefined ||
      input.prompt !== undefined ||
      input.recurring !== undefined ||
      input.maxRuns !== undefined ||
      input.intervalUnit !== undefined,
    { message: "automation update requires at least one field" },
  )
  .refine((input) => input.maxRuns !== null || input.recurring === true, {
    message: "clearing maxRuns requires recurring=true",
    path: ["maxRuns"],
  })
  .refine((input) => input.recurring !== true || typeof input.maxRuns !== "number", {
    message: "recurring=true cannot be combined with a numeric maxRuns",
    path: ["maxRuns"],
  })
  // intervalUnit and interval must be submitted (with create The side language).
  .refine((input) => (input.intervalUnit === undefined) === (input.interval === undefined), {
    message: "intervalUnit and interval must be set together",
    path: ["interval"],
  })
  .refine((input) => input.intervalUnit === undefined || input.recurring !== false, {
    message: "intervalUnit is a recurring carrier and cannot combine with recurring=false",
    path: ["recurring"],
  })
  .refine(
    (input) =>
      input.intervalUnit === undefined ||
      input.maxRuns === undefined ||
      (input.maxRuns === null && input.recurring === true),
    {
      message:
        "intervalUnit is a recurring carrier and only allows maxRuns=null with recurring=true",
      path: ["maxRuns"],
    },
  );
export type OrvletAutomationUpdateProtocolParams = z.infer<typeof orvletAutomationUpdateParamsSchema>;
export const orvletAutomationUpdateResultSchema = z
  .object({ automation: orvletAutomationProtocolSchema })
  .strict();
export type OrvletAutomationUpdateProtocolResult = z.infer<typeof orvletAutomationUpdateResultSchema>;

export const orvletAutomationListParamsSchema = z.object({}).strict();
export type OrvletAutomationListProtocolParams = z.infer<typeof orvletAutomationListParamsSchema>;
export const orvletAutomationListResultSchema = z
  .object({ automations: z.array(orvletAutomationProtocolSchema) })
  .strict();
export type OrvletAutomationListProtocolResult = z.infer<typeof orvletAutomationListResultSchema>;

export const orvletAutomationCheckTaskBindingParamsSchema = z
  .object({ targetTaskId: nonEmptyString })
  .strict();
export type OrvletAutomationCheckTaskBindingProtocolParams = z.infer<
  typeof orvletAutomationCheckTaskBindingParamsSchema
>;
export const orvletAutomationCheckTaskBindingResultSchema = z
  .object({ bound: z.boolean() })
  .strict();
export type OrvletAutomationCheckTaskBindingProtocolResult = z.infer<
  typeof orvletAutomationCheckTaskBindingResultSchema
>;

// workspace/powerResumed (specs/interrupted-turns.md): the Host tells its agents that the Mac woke.
export const orvletWorkspacePowerResumedParamsSchema = z
  .object({
    resumedAtMs: z.number().int().nonnegative(),
    suspendedAtMs: z.number().int().nonnegative().optional(),
    graceMs: z.number().int().min(1_000).max(120_000).optional(),
  })
  .strict();
export const orvletWorkspacePowerResumedResultSchema = z
  .object({ watchedSessionIds: z.array(z.string()) })
  .strict();

export const orvletAutomationDeleteParamsSchema = z
  .object({ automationId: nonEmptyString })
  .strict();
export type OrvletAutomationDeleteProtocolParams = z.infer<typeof orvletAutomationDeleteParamsSchema>;
export const orvletAutomationDeleteResultSchema = z.object({ deleted: z.boolean() }).strict();
export type OrvletAutomationDeleteProtocolResult = z.infer<typeof orvletAutomationDeleteResultSchema>;

export const orvletProtocolMethods = {
  runtimeCapabilities: "runtime/capabilities",
  sessionCreate: "session/create",
  sessionResume: "session/resume",
  sessionList: "session/list",
  sessionSubagents: "session/subagents",
  sessionRequestRuntimePreferences: "session/requestRuntimePreferences",
  sessionRead: "session/read",
  sessionMessages: "session/messages",
  sessionEvents: "session/events",
  sessionDebug: "session/debug",
  /** Redacted last model request of a session, kept in memory only (specs/request-inspector.md). */
  sessionLastModelRequest: "session/lastModelRequest",
  /** What resuming an idle task would cost, from local facts (specs/prompt-cache-idle.md). */
  sessionEstimateResume: "session/estimateResume",
  /** Latest provider rate-limit headers the agent saw, memory only (specs/rate-limits-and-reset.md). */
  sessionProviderRateLimits: "session/providerRateLimits",
  /** Prefills a task's last engine prompt into its own partition (specs/provider-cache-controls.md). */
  sessionWarmPromptCache: "session/warmPromptCache",
  /** Prefills the authored draft on the task's exact rendered prefix (row 2142). */
  sessionDraftReadAhead: "session/draftReadAhead",
  /** Original value of a privacy-filter placeholder, from the agent's memory (specs/privacy-filter.md). */
  sessionPrivacyFilterReveal: "session/privacyFilterReveal",
  /** Grant or release the terminal's session driver lease (specs/terminal-handoff.md). */
  sessionMoveWorkspace: "session/moveWorkspace",
  sessionTerminalHandoff: "session/terminalHandoff",
  /** Checks an answer's file:line references and code quotes (specs/citation-check.md); same value as CITATION_CHECK_METHOD. */
  sessionCheckCitations: "session/checkCitations",
  sessionSubscribe: "session/subscribe",
  // @deprecated (Part of : send The main path is shrinking v4 sendText; Only remaining adapter Additional
  // Return to Consumption ( v4 attachmentRef uploaded/The storage command page is not modeled), until the attachment command is removed after the ground.
  sessionSend: "session/send",
  // @deprecated: host The client method has been deleted ( stop has been confined v4 stop and the order).
  // wire case It is compatible ( transport bypass The list remains referred), and is removed as the old word is completely removed.
  sessionStop: "session/stop",
  // @deprecated: host The client method has been deleted (successed) v4 cancelBackgroundWork and the order).
  // wire case Keep compatible and remove the old word as a whole.
  sessionCancelBackgroundTask: "session/cancelBackgroundTask",
  // @deprecated: host The client method has been deleted ( v4 forkAssistant originally handler by
  // forkSessionAtMessage The bandage is straight server-operations.forkSession op). wire case and
  // fork params/result schema retain=op the survival; fork record Return to v4 Original rewrite.
  sessionFork: "session/fork",
  sessionCompact: "session/compact",
  sessionGoal: "session/goal",
  sessionClose: "session/close",
  // setModel still being orvletSessionService of desktop Old link consumption; replayable
  // switchModelConfig Directly from the target Environment Registry Analysis Selection.
  sessionSetModel: "session/setModel",
  // replayable facade The depth of thinking/The model is shrinking v4 switchModelConfig/
  // switchCollaborationMode; The remaining consumption = orvletSessionService (desktop The old link
  // The table v4 UI finalize and clear) together with setMode of auto The remaining value ( v4 The value area is deliberately excluded auto).
  sessionSetThoughtLevel: "session/setThoughtLevel",
  sessionSetMode: "session/setMode",
  // Output styles (specs/personalization.md): applied to the open runtime's config.
  sessionSetOutputStyle: "session/setOutputStyle",
  sessionSetPhoneControl: "session/setPhoneControl",
  workspaceReadPresentation: "workspace/readPresentation",
  workspaceHookTrustGrant: "workspace/hooks/trustGrant",
  // level of process Account Provider Config and workspace Divide the directory.
  workspaceUpdateInteractionPreferences: "workspace/updateInteractionPreferences",
  workspaceUpdateModelIoPreferences: "workspace/updateModelIoPreferences",
  workspaceUpdateCompactionPreferences: "workspace/updateCompactionPreferences",
  // Dynamic workflow gate: same host→CLI synchronization model.
  workspaceUpdateDynamicWorkflowPolicy: "workspace/updateDynamicWorkflowPolicy",
  // LLM Implementation in CLI, It is not possible; consumption only services within
  // (commit message), Wait v4 workspace The query/Remove the order after covering.
  workspaceGenerateText: "workspace/generateText",
  workspaceCancelGenerateText: "workspace/cancelGenerateText",
  /** The Mac woke from sleep (specs/interrupted-turns.md); the agent watches running turns. */
  workspacePowerResumed: "workspace/powerResumed",
  /** Review changes (specs/change-review.md); cancelled with workspace/cancelGenerateText. */
  workspaceReviewChanges: "workspace/reviewChanges",
  /** Rooms (specs/model-rooms.md): one participant turn; cancelled with workspace/cancelGenerateText. */
  workspaceRoomTurn: "workspace/roomTurn",
  /** Rooms: the user's answer to a tool approval of a turn in flight. */
  workspaceRoomTurnApproval: "workspace/roomTurnApproval",
  providerTestModelConnectivity: "provider/testModelConnectivity",
  mcpList: "mcp/list",
  // MCP Apps (specs/mcp-apps.md); same values as orvletMcpAppMethods.
  mcpAppReadResource: "session/mcpApp/readResource",
  mcpAppCallTool: "session/mcpApp/callTool",
  mcpAppCallResult: "session/mcpApp/callResult",
  mcpAppSetPageTools: "session/mcpApp/setPageTools",
  // Live artifacts (specs/live-artifacts.md); same values as orvletLiveArtifactMethods.
  liveArtifactCallTool: "session/liveArtifact/callTool",
  liveArtifactCallResult: "session/liveArtifact/callResult",
  // MCP resources for the composer (specs/mcp-resources.md); same value as orvletMcpResourceMethods.
  mcpListResources: "session/mcp/listResources",
  // MCP tool inspector (specs/mcp-server-mode.md); same values as orvletMcpInspectMethods.
  mcpInspect: "mcp/inspect",
  mcpInspectCallTool: "mcp/inspectCallTool",
  // Settings → Memory review (specs/memory-review-corrections.md); same values as orvletMemoryReviewMethods.
  memoryReview: "memory/review",
  memoryRevise: "memory/revise",
  memorySourcesDeleted: "memory/sourcesDeleted",
  // Deleting a task's history (specs/task-history-deletion.md); same value as orvletTaskHistoryMethods.
  taskDeleteHistory: "task/deleteHistory",
  mcpSignOut: "mcp/signOut",
  mcpApproveToolDefinition: "mcp/approveToolDefinition",
  // MCP Apps page (specs/mcp-apps.md); same values as orvletMcpAppsPageMethods.
  mcpListApps: "mcp/listApps",
  mcpAppPageReadResource: "mcp/appReadResource",
  mcpAppPageCallTool: "mcp/appCallTool",
  pluginsList: "plugins/list",
  pluginsReferenceCatalog: "plugins/referenceCatalog",
  pluginsReferenceCatalogWithCategory: "plugins/referenceCatalogWithCategory",
  skillsReferenceCatalog: "skills/referenceCatalog",
  // The workflow has been preserved GUI The center: workspace Level, no session.
  workflowsList: "workflows/list",
  workflowsGet: "workflows/get",
  workflowsUpdateMeta: "workflows/updateMeta",
  workflowsDelete: "workflows/delete",
  workflowsRuns: "workflows/runs",
  // in the project archive / Moving the same name file between the entire archive.
  workflowsMove: "workflows/move",
  // Visual workflow editor (specs/visual-workflow-editor.md).
  workflowsCheck: "workflows/check",
  workflowsSave: "workflows/save",
  workflowsVersions: "workflows/versions",
  workflowsGetVersion: "workflows/getVersion",
  workflowsRestoreVersion: "workflows/restoreVersion",
  // Project permission rules and the rule tester (specs/tool-approvals.md); same values as
  // orvletPermissionRulesMethods.
  permissionRulesGet: "permissions/rules/get",
  // Tamper-evident audit log of tool approvals and executions (specs/audit-log.md).
  auditList: "audit/list",
  auditVerify: "audit/verify",
  auditSignTaskBundleReceipt: "audit/signTaskBundleReceipt",
  // Dry run of a shell command in an APFS clone (specs/command-dry-run.md).
  commandDryRun: "workspace/dryRunCommand",
  permissionRulesUpdate: "permissions/rules/update",
  permissionRulesTest: "permissions/rules/test",
  permissionRulesPropose: "permissions/rules/propose",
  // Editable approval scope preview (specs/tool-approvals.md) and /codesearch (specs/review-feedback.md).
  permissionScopePreview: "permissions/scope/preview",
  workspaceCodeSearch: "workspace/codeSearch",
  // Settings → Extensions (specs/extensions.md); same values as orvletExtensionsMethods.
  extensionsList: "extensions/list",
  extensionsUpdate: "extensions/update",
  extensionsWidgets: "extensions/widgets",
  extensionsTest: "extensions/test",
  pluginsSetEnabled: "plugins/setEnabled",
  pluginsOverview: "plugins/overview",
  pluginsMarketplaceAdd: "plugins/marketplace/add",
  pluginsMarketplaceRemove: "plugins/marketplace/remove",
  pluginsMarketplaceRestoreDefaults: "plugins/marketplace/restoreDefaults",
  pluginsMarketplaceUpdate: "plugins/marketplace/update",
  pluginsInstall: "plugins/install",
  pluginsCancelOperation: "plugins/cancelOperation",
  pluginsUninstall: "plugins/uninstall",
  pluginsUpdate: "plugins/update",
  pluginsRestoreBuiltin: "plugins/restoreBuiltin",
  pluginsConfigure: "plugins/configure",
  pluginsResetConfig: "plugins/resetConfig",
  pluginsValidate: "plugins/validate",
  pluginsDescribe: "plugins/describe",
  automationCreate: "automation/create",
  automationUpdate: "automation/update",
  automationCheckTaskBinding: "automation/checkTaskBinding",
  automationList: "automation/list",
  automationDelete: "automation/delete",
  // @deprecated: host The consumer is zero ( orvletAgentService change to go v4/usage/stats).
  // Only remaining CLI server of wire compatible case; The old word is removed as a whole.
  usageStats: "usage/stats",
  // Orvlet Protocol Yes agent Only exposed session-first the method; task is UI The concept of projection cannot disclose the method name of the agreement.
  // @deprecated: host has changed v4/conversation/usage; Following and usage/stats Together to remove.
  sessionUsage: "session/usage",
  // The Resource Manager: CLI rewarding it MCP The Child Process pid with the plugins attributed (pure memory, no I/O), Examples are Host The side is completed.
  processChildProcesses: "process/childProcesses",
  interactionRequestPermission: "interaction/requestPermission",
  interactionRequestUserInput: "interaction/requestUserInput",
  /**
   * The runtime asks the Host to hold a browser/computer-use ask before it becomes a visible
   * interaction (specs/takeover-audit.md): while the user holds control the Host answers only
   * after handback, so the ask is never offered to them for the agent's step.
   */
  interactionTakeoverGate: "interaction/takeoverGate",
  /** The runtime reports a successful turn's replayable learned-shortcut steps to its Host. */
  interactionRecordLearnedShortcut: "interaction/recordLearnedShortcut",
  // Learned shortcut replay (specs/learned-shortcut-replay.md): agent → owning Host before the model.
  interactionLearnedShortcut: "interaction/learnedShortcut",
  interactionOpenCodeTask: "interaction/openCodeTask",
  interactionRequestProviderRuntimeHeaders: "interaction/requestProviderRuntimeHeaders",
  // Workflow agent `isolation: "worktree"`: agent → owning Host (specs/worktrees.md).
  interactionWorktreeReadiness: "interaction/worktreeReadiness",
  interactionRequestWorkflowWorktree: "interaction/requestWorkflowWorktree",
  // SearchSessions: agent → owning Host task index (specs/session-search.md).
  interactionSearchSessions: "interaction/searchSessions",
  // ReviewCommentResolve: agent → owning Host review comment store (specs/review-feedback.md).
  interactionResolveReviewComments: "interaction/resolveReviewComments",
  // Encrypted storage key: agent → owning Host, only for the current key (specs/encrypted-storage.md).
  interactionRequestStorageKey: "interaction/requestStorageKey",
  // Audit log signing key: agent → owning Host (specs/audit-log.md).
  interactionRequestAuditSigningKey: "interaction/requestAuditSigningKey",
  // Audit log head after a signed append: agent → owning Host, its trust anchor (specs/audit-log.md).
  interactionRecordAuditHead: "interaction/recordAuditHead",
  // Secure Enclave signature of one audit entry hash: agent → owning Host
  // (specs/audit-log-secure-enclave-v153.md).
  interactionSignAuditHash: "interaction/signAuditHash",
  // Credential broker secret: agent → owning Host (specs/credential-broker.md).
  interactionRequestBrokerCredential: "interaction/requestBrokerCredential",
  // Pasted secret value by id: agent → owning Host (specs/pasted-secret-vault.md).
  interactionRequestPastedSecret: "interaction/requestPastedSecret",
  // Agent-requested secret: the user's answer goes agent → owning Host, which stores it (specs/agent-secret-requests.md).
  interactionStoreRequestedSecret: "interaction/storeRequestedSecret",
  interactionConsumeRequestedSecretFile: "interaction/consumeRequestedSecretFile",
  // UserTerminalRead: agent → owning Host integrated terminals (specs/interactive-terminals.md).
  interactionReadUserTerminal: "interaction/readUserTerminal",
  // Interrupted-turn terminal receipt: agent → owning Host (specs/interrupted-terminal-scrollback-v153-row-1230.md).
  interactionInterruptedTerminalSnapshot: "interaction/interruptedTerminalSnapshot",
  // KnowledgeSearch: agent → owning Host knowledge collections (specs/knowledge-collections.md).
  interactionSearchKnowledge: "interaction/searchKnowledge",
  /** Read a revision-fenced indexed passage for stored citation evidence. */
  interactionInspectKnowledgeCitation: "interaction/inspectKnowledgeCitation",
  // MemoryRecall by meaning: agent → owning Host's knowledge encoder, on this Mac only (specs/agent-memory.md).
  interactionEmbedTexts: "interaction/embedTexts",
  // GenerateImage: agent → owning Host → Orvlet Engine (specs/orvlet-engine-images.md).
  interactionGenerateImage: "interaction/generateImage",
  // GenerateMedia: agent → owning Host media jobs on a local route (specs/media-creation-jobs.md).
  interactionGenerateMedia: "interaction/generateMedia",
  // Read tool `knowledge://` references: agent → owning Host (specs/internal-references.md).
  interactionReadKnowledgeDocument: "interaction/readKnowledgeDocument",
  // Read/Grep GitHub references: agent → owning Local Host (specs/internal-references.md).
  interactionReadGitHubReference: "interaction/readGitHubReference",
  // CodeMap tool: agent → owning Host code map (specs/code-map.md).
  interactionCodeMap: "interaction/codeMap",
  /** Engine builds (specs/agent-built-inference-engines.md): the agent's EngineBuild tool asks its Host. */
  interactionEngineBuild: "interaction/engineBuild",
  /** CreateMotion / EditMotion / ReadMotion (specs/editable-motion.md, "Agent tools"). */
  interactionMotion: "interaction/motion",
  /** Run admission and settlement: agent CommandInbox → owning Local Host policy owner (specs/role-budget-administration.md). */
  interactionAdmitRun: "interaction/admitRun",
  interactionSettleRun: "interaction/settleRun",
  // WebSearch backend and key: agent → owning Host settings and credential store (specs/web-search.md).
  interactionResolveWebSearchBackend: "interaction/resolveWebSearchBackend",
  // MCP OAuth records: agent → owning Host credential file (specs/mcp-oauth-storage.md).
  interactionMcpOAuthCredentials: "interaction/mcpOAuthCredentials",
  // AccountRead / AccountWrite: agent → owning Local Host account service (specs/account-connectors.md).
  // SuggestTask / DismissSuggestedTask: agent → owning Host task store (specs/suggested-tasks.md).
  interactionSuggestTask: "interaction/suggestTask",
  interactionDismissSuggestedTask: "interaction/dismissSuggestedTask",
  // browser-use The reverse request agent to start, host Transfer to main In the CDP executor.
  interactionBrowserList: "interaction/browserList",
  interactionBrowserExecute: "interaction/browserExecute",
  // Computer Use: agent → host → main → native helper (specs/computer-use.md).
  interactionComputerUseExecute: "interaction/computerUseExecute",
  // App control tools: agent → owning Host → its window (specs/app-control-tools.md).
  interactionAppControl: "interaction/appControl",
  interactionConveneCouncil: "interaction/conveneCouncil",
  // PhoneControl: agent → owning Local Host (grant, verification and device dispatch) (specs/orvlet-engine-tensorfold-rows-1702-1706.md).
  interactionPhoneControlExecute: "interaction/phoneControlExecute",
  interactionPhoneControlReadable: "interaction/phoneControlReadable",
  // AccountRead / AccountWrite: agent → owning Local Host account connectors (specs/account-connectors.md).
  interactionAccountConnector: "interaction/accountConnector",
  // Google Docs/Slides export: agent → owning Host (specs/google-docs-slides-export.md).
  interactionGoogleWorkspaceExport: "interaction/googleWorkspaceExport",
  interactionGoogleWorkspaceDescribe: "interaction/googleWorkspaceDescribe",
  // In-place Google Docs/Sheets/Slides edits: agent → owning Host (specs/google-workspace-in-place-edit.md).
  interactionGoogleWorkspaceEdit: "interaction/googleWorkspaceEdit",
  // Page-registered MCP App tools: agent → owning Host → its window's bridge (specs/mcp-apps.md, row 1621).
  interactionMcpAppInvokePageTool: "interaction/mcpAppInvokePageTool",
  // Visual replies html_preview: agent → owning Host → Main offscreen artifact sandbox (specs/visual-replies.md).
  interactionHtmlPreview: "interaction/htmlPreview",
} as const;

export type OrvletProtocolMethod = (typeof orvletProtocolMethods)[keyof typeof orvletProtocolMethods];

export const orvletProtocolEmptyResultSchema = z.object({}).strict();

// The latest V4 The main chain is no longer dependent on the old version of the full-volume methods; here only remains compatible testing and browser broker
// Minimum consumption contracts to avoid re-introduction of removed legacy The method.
export const orvletProtocolSessionMethodContracts = {
  [orvletProtocolMethods.workspaceHookTrustGrant]: {
    params: orvletWorkspaceHookTrustGrantParamsSchema,
    result: orvletWorkspaceHookTrustGrantResultSchema,
  },
  [orvletProtocolMethods.mcpList]: {
    params: orvletMcpListParamsSchema,
    result: orvletMcpListResultSchema,
  },
  [orvletProtocolMethods.interactionBrowserList]: {
    params: orvletBrowserListParamsSchema,
    result: orvletBrowserListResultSchema,
  },
  [orvletProtocolMethods.interactionBrowserExecute]: {
    params: orvletBrowserExecuteParamsSchema,
    result: orvletBrowserExecuteResultSchema,
  },
  [orvletProtocolMethods.interactionComputerUseExecute]: {
    params: orvletComputerUseExecuteParamsSchema,
    result: orvletComputerUseExecuteResultSchema,
  },
} as const satisfies Partial<
  Record<OrvletProtocolMethod, { params: z.ZodTypeAny; result: z.ZodTypeAny }>
>;

export type OrvletProtocolSessionMethodContract =
  (typeof orvletProtocolSessionMethodContracts)[keyof typeof orvletProtocolSessionMethodContracts];

/** Only stored by the subprocess preparation private control routes, the original route does not enter business events or remote surveys. */
export const orvletStoragePreparationFrameSchema = z.discriminatedUnion("method", [
  z
    .object({
      method: z.literal("startup/storagePath"),
      params: z.object({ path: z.string().min(1).max(32768) }).strict(),
    })
    .strict(),
  z
    .object({ method: z.literal("startup/storagePrepared"), params: z.object({}).strict() })
    .strict(),
  z
    .object({ method: z.literal("startup/storageState"), params: orvletStorageStartupStateSchema })
    .strict(),
]);
export const orvletStoragePathReadySchema = z
  .object({ method: z.literal("startup/storagePathReady"), reuse: z.boolean().optional() })
  .strict();
