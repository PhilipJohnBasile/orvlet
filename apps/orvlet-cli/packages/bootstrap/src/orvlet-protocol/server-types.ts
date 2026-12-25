import type { AppleDataRuntimePreference, OrvletProtocolMcpServer } from "@orvlet/shared";
import type { InheritedContextBundle } from "@orvlet/shared/config-inheritance";
import {
  createRootTraceContext,
  createTraceId,
  type Logger,
  type LoggerFactory,
  type McpPort,
  type SessionEventStorePort,
  type SessionId,
  type SessionTaskType,
  type SessionStorePort,
  type TraceContext,
} from "@orvlet/contracts";
import type { McpTelemetryTracker } from "@orvlet/adapters";
import type { WorkspaceHookPolicyProvider } from "@orvlet/core";
import {
  orvletProtocolErrorCodes,
  type OrvletDeliveryKind,
  type ModelSelection,
  type OrvletModelContextBudgetStrategy,
  type OrvletProtocolMessage,
  type OrvletProtocolMethod,
  type OrvletProtocolNotification,
  type OrvletProtocolRequest,
  type OrvletProtocolRequestId,
  type OrvletProtocolTrace,
  type OrvletSessionPersistence,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import type { OrvletApp, OrvletAppOptions } from "../app/types.js";
import type { V4InteractionRegistry } from "../orvlet-protocol-v4/interaction-registry.js";
import type { ConversationV4Gateway } from "../orvlet-protocol-v4/v4-gateway.js";
import type { SessionResidentPool, SessionResidentPoolOptions } from "./session-resident-pool.js";

export interface ParamsSchema<T> {
  parse(input: unknown): T;
}

export interface OrvletProtocolAgentDependencies {
  createOrvletApp(options?: Omit<OrvletAppOptions, "providerRegistry">): OrvletApp | Promise<OrvletApp>;
  /**
   * Factory for per-session records in the memory event store.
   * Default turn window retention strategy; tests can inject a spy or an unbounded strategy for comparison.
   */
  createSessionEventStore?(sessionId: string): SessionEventStorePort;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  loggerFactory?: LoggerFactory;
  mcpPort?: McpPort;
  /** The Resource Manager reads the MCP child process pids related to plugins from `process/childProcesses` */
  mcpTelemetry?: Pick<McpTelemetryTracker, "listProcesses">;
  platform?: NodeJS.Platform | string;
  /** Used only to construct the mixed resident strategy for an individual CLI/app-server; the standard definition of the production pool. */
  sessionResidentPoolOptions?: SessionResidentPoolOptions;
  /** Compatibility with old tests/inbound calls; new code must configure low-water via sessionResidentPoolOptions. */
  sessionResidentTargetCount?: number;
  sessionStore?: SessionStorePort;
  /**
   * Refreshes an explicitly imported conversation from its recorded source before a stored session
   * is resumed (specs/imported-agent-chat-sync-v153-row-1395.md). Throws to report a refusal; the
   * saved task is then untouched and the resume continues.
   */
  refreshImportedSession?: (input: { sessionId: string; directory: string }) => Promise<string>;
  version?: string;
  /** The host is managed by the received Hook policy; workspace/project configuration cannot override it. */
  workspaceHookPolicyProvider?: WorkspaceHookPolicyProvider;
  /** Syncs the host's third-level account status config overlay to the process registry. */
  /** Before the connection test, reads the current process config source and waits for the registry to publish. */
  refreshProviderRegistry?: (reason: string) => Promise<void>;
  /** Non-secret capability of the selected provider; keyless models skip credential RPC. */
  requiresProviderRequestAuth?: (input: { providerId: string; modelId: string }) => boolean;
}

export type OrvletProtocolAgentResolvedDependencies = OrvletProtocolAgentDependencies & {
  createSessionEventStore(sessionId: string): SessionEventStorePort;
  workspaceHookPolicyProvider: WorkspaceHookPolicyProvider;
};

export interface OrvletProtocolEventSequenceState {
  lastSeq: number;
  seqBySourceEventKey: Map<string, number>;
}

export interface OrvletProtocolToolInputTransmissionState {
  streamedToolCallIdsWithInput: Set<string>;
}

export interface OrvletProtocolSessionRecord {
  app: OrvletApp;
  memoryEnabled: boolean;
  /** Automatic memory recall captured at create/resume (specs/memory-auto-recall.md). */
  memoryAutoRecallEnabled?: boolean;
  /** Prompt history persistence captured at create/resume (specs/history-persistence.md). */
  historyPersistence?: "save-all" | "none";
  /** Secure wipe on delete (specs/recoverable-deletes.md). */
  secureWipeOnDelete?: boolean;
  /** Computer Use preference captured when the session was created or resumed. */
  computerUse?: { enabled: boolean; allowedApps: string[]; readOnlyApps: string[]; deniedApps: string[] };
  /** Web search backend choice captured when the session was created or resumed (specs/web-search.md). */
  webSearch?: import("@orvlet/shared").WebSearchRuntimePreference;
  /** GenerateImage preference captured when the session was created or resumed (specs/orvlet-engine-images.md). */
  imageGeneration?: import("@orvlet/shared").ImageGenerationRuntimePreference;
  /** GenerateMedia preference captured when the session was created or resumed (specs/media-creation-jobs.md). */
  mediaGeneration?: import("@orvlet/shared").MediaGenerationRuntimePreference;
  /** Account connectors of the project captured when the session was created or resumed (specs/account-connectors.md). */
  accountConnectors?: import("@orvlet/shared/account-connectors").AccountConnectorsRuntimePreference;
  /** Prompt-injection warnings captured at create/resume (specs/prompt-injection-warnings.md). */
  promptInjection?: import("@orvlet/shared/prompt-injection").PromptInjectionRuntimePreference;
  /** Phone-local lock and grant captured at create/resume (row 1706). */
  phoneControl?: import("@orvlet/shared/phone-control").PhoneControlRuntimePreference;
  /** Git rules for agent commands captured at create/resume (specs/git-agent-policy.md); absent means no restriction. */
  gitAgentPolicy?: import("@orvlet/shared/git-agent-policy").GitAgentPolicy;
  /** Apple data connectors captured when the session was created or resumed (specs/apple-connectors.md). */
  appleData?: AppleDataRuntimePreference;
  /** Host workspace instructions captured when the session was created or resumed. */
  workspaceInstructions?: string;
  tasteInstructionSnapshot?: import("@orvlet/shared").TasteInstructionSnapshot;
  /** Current output style (specs/personalization.md); a fork keeps it. */
  outputStyle?: { id: string; name: string; prompt: string; reminder?: string };
  /** Config inherited from other agent tools, captured at create/resume (specs/config-inheritance.md). */
  inheritedContext?: InheritedContextBundle;
  /** Inherited MCP servers this runtime was built with; a fork keeps them (specs/config-inheritance.md). */
  inheritedMcpServers?: OrvletProtocolMcpServer[];
  nativeSearchEnhancementsEnabled: boolean;
  modelContextBudgetStrategy: OrvletModelContextBudgetStrategy;
  /** Safe-budget percentage captured from the Host and updated by preference sync. */
  autoCompactThresholdPercent?: number;
  /** Compaction strategy captured from the Host and updated by preference sync (specs/model-context-compaction.md). */
  autoCompactStrategy?: import("@orvlet/shared").AutoCompactStrategy;
  /** Tiered system-prompt profile captured from the Host (specs/compact-prompt-profiles-and-state-handoff.md). */
  systemPromptProfile?: import("@orvlet/shared/system-prompt-profiles").SystemPromptProfileId;
  /** Attached file budget in tokens; absent means off (specs/model-context-compaction.md). */
  attachmentTokenBudget?: number;
  /** Hand-over budget in characters; absent means the default (specs/multi-ai-chat.md). */
  contextHandoffMaxChars?: number;
  createdAt: number;
  deliveryKind?: OrvletDeliveryKind;
  /**
   * Old session/subscribe had no unsubscribe RPC; it was only set on a real subscribe. Do not use
   * it; otherwise, session/read written by deliveryKind will destroy the entire CLI process when the connection ends.
   */
  legacyStreamSubscribed?: boolean;
  eventStore: SessionEventStorePort;
  parentSessionId?: SessionId;
  persistence: OrvletSessionPersistence;
  /** Temporary chat (specs/temporary-chat.md): never listed, purged when closed. */
  temporary?: true;
  /** Main-agent profile of this session (specs/agent-profiles.md); projected as config.agentProfile. */
  agentProfile?: { id: string; name: string; generationDefaults?: import("@orvlet/shared").AgentGenerationDefaults };
  /** Permission profile of this session (specs/permission-profiles.md); config.permissionProfile. */
  permissionProfile?: { id: string; name: string };
  protocolEventSequences: Map<string, OrvletProtocolEventSequenceState>;
  protocolToolInputTransmissions: Map<string, OrvletProtocolToolInputTransmissionState>;
  stateRevision: number;
  taskType?: SessionTaskType;
  traceContext: TraceContext;
  unsubscribe?: () => void;
  updatedAt: number;
  workspace: OrvletWorkspaceRef;
  activeAbortController?: AbortController;
  /** The background runner releases the ready lock and later handles persistence/snapshot/broadcast pending reference counts. */
  residencyFinalizationCount?: number;
  /** Automation is currently being shipped; CronCreate is prohibited only while the turn is running. */
  activeAutomationId?: string;
  restoreWarning?: { message: string; type: string };
  /** Cold recovery candidates are only for the initial projection; a new selection event is immediately deleted and cannot replace the runtime implementation of connectivity. */
  restoredModelSelection?: ModelSelection;
}

export interface OrvletProtocolClientRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  trace?: OrvletProtocolTrace;
  reannounceIntervalMs?: number;
}

export interface OrvletProtocolAgentServerContext {
  /** During shutdown, the delayed exopharmacy cannot re-register the session. */
  assertServing?: () => void;
  deps: OrvletProtocolAgentResolvedDependencies;
  logger?: Logger;
  appRuntimePreferences: {
    askUserQuestionAutoResolutionEnabled: boolean;
    modelIoFullRetentionEnabled: boolean;
    autoCompactThresholdPercent?: number;
    autoCompactStrategy?: import("@orvlet/shared").AutoCompactStrategy;
    systemPromptProfile?: import("@orvlet/shared/system-prompt-profiles").SystemPromptProfileId;
    attachmentTokenBudget?: number;
    contextHandoffMaxChars?: number;
    /** Idle compaction before the prompt cache expires (specs/prompt-cache-idle.md); absent is off. */
    idleCacheCompaction?: import("@orvlet/shared/prompt-cache-idle").IdleCacheCompactionPreference;
    /**
     * Host-synchronized dynamic workflow feature gate.
     * Absent means false (fail-closed): for an unknown/older host or one not yet in the synchronized enablement window,
     * workflow tools, `/workflow`, and dynamic-workflows skills are not exposed.
     */
    dynamicWorkflowEnabled: boolean;
  };
  // Cutover: v4 conversation channel (Subscribe)/↓/Ordinance coexists with old session/* methods.
  // The gateway closure context is centralized in an optional field set during server construction.
  v4Gateway?: ConversationV4Gateway;
  // v4 Go to the order resolveInteraction with the opposite request ( permission/AskUserQuestion)The combination point.
  // broker Registered deferred, v4 Reply to the order (the same case) binder Injection V4CommandCoreHost).
  v4Interactions: V4InteractionRegistry;
  // The Single CLI resident session Cold recovery entrance waitForDeactivation Waiting for the old app.close The end,
  // The agreement is requested operation lease, Prohibited Exit handler Errors with capacity recovery.
  sessionResidentPool?: SessionResidentPool;
  sessions: Map<string, OrvletProtocolSessionRecord>;
  /** Set by the v4 bridge (specs/prompt-cache-idle.md). */
  idleCacheCompaction?: { noteIdle(record: OrvletProtocolSessionRecord): void; clear(sessionId: string): void };
  notify(notification: OrvletProtocolNotification): void;
  requestClient<T>(
    method: OrvletProtocolMethod,
    params: unknown,
    resultSchema: ParamsSchema<T>,
    options?: OrvletProtocolClientRequestOptions,
  ): Promise<T>;
}

export class ProtocolRequestError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "ProtocolRequestError";
  }
}

export function isRequest(message: OrvletProtocolMessage): message is OrvletProtocolRequest {
  return "method" in message && "id" in message;
}

export function isNotification(
  message: OrvletProtocolMessage,
): message is OrvletProtocolNotification {
  return "method" in message && !("id" in message);
}

export function isResponse(
  message: OrvletProtocolMessage,
): message is { id: OrvletProtocolRequestId; result: unknown } {
  return "id" in message && "result" in message;
}

export function isErrorResponse(message: OrvletProtocolMessage): message is {
  id: OrvletProtocolRequestId;
  error: { code: number; message: string; data?: unknown };
} {
  return "id" in message && "error" in message;
}

/**
 * from zod (or class zod)The test error in the refined field level summary, attached to "Invalid params" in the news.
 * Only back "Invalid params" Not to say which fields are wrong, model (such as browser evaluate the error function,
 * The coordinates NaN No self-repair, will repeatedly be blind. here with the type of cat read ZodError.issues (Not to draw zod depend on it,
 * to compare `expression: Expected string, received function` Such operational tips.
 */
function summarizeParamsError(error: unknown): string | undefined {
  const issues = (error as { issues?: Array<{ path?: unknown[]; message?: string }> })?.issues;
  if (!Array.isArray(issues) || issues.length === 0) {
    return undefined;
  }
  const parts = issues.slice(0, 5).map((issue) => {
    const path =
      Array.isArray(issue.path) && issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message ?? "invalid"}`;
  });
  const more = issues.length > 5 ? ` (+${issues.length - 5} more)` : "";
  return parts.join("; ") + more;
}

export function parseParams<T>(schema: ParamsSchema<T>, params: unknown): T {
  try {
    return schema.parse(params);
  } catch (error) {
    const detail = summarizeParamsError(error);
    throw new ProtocolRequestError(
      -32602,
      detail ? `Invalid params — ${detail}` : "Invalid params",
      error,
    );
  }
}

export function assertExpectedRevision(
  record: OrvletProtocolSessionRecord,
  expectedRevision: number | undefined,
): void {
  if (expectedRevision !== undefined && expectedRevision !== record.stateRevision) {
    throw new ProtocolRequestError(-32009, "Session state revision mismatch", {
      actualRevision: record.stateRevision,
      expectedRevision,
    });
  }
}

export function toProtocolError(error: unknown): {
  code: number;
  data?: unknown;
  message: string;
} {
  if (error instanceof ProtocolRequestError) {
    return { code: error.code, data: error.data, message: error.message };
  }
  if (error instanceof Error) {
    const businessCode = "code" in error && typeof error.code === "string" ? error.code : undefined;
    return {
      code: -32603,
      // ModelProtocolError The business is wrong code Need to cross JSON-RPC retained to UI.
      // The outside is still JSON-RPC internal error, Stability of business code put in data.code to localization.
      // not communicated error.context: Upward is not guaranteed JSON-safe, The error response cannot fail due to the diagnosis information twice.
      data: {
        name: error.name,
        stack: error.stack,
        ...(businessCode ? { code: businessCode } : {}),
      },
      message: error.message,
    };
  }
  return {
    code: -32603,
    message: String(error),
  };
}

function createProtocolTraceId(_sessionId: SessionId): TraceContext["traceId"] {
  // traceId is session The link should not be observed sessionId Getting out.
  // Recycled here agent/contracts of UUID Algorithm is guaranteed app and agent The two ends trace The format is consistent.
  return createTraceId();
}

export function createProtocolRootTraceContext(
  sessionId: SessionId,
  trace?: OrvletProtocolTrace,
): TraceContext {
  const context = createRootTraceContext({
    sessionId,
    traceId: (trace?.traceId ?? createProtocolTraceId(sessionId)) as TraceContext["traceId"],
  });
  if (trace?.spanId) {
    context.spanId = trace.spanId;
  }
  if (trace?.parentId) {
    context.parentId = trace.parentId;
    context.parentSpanId = trace.parentId;
  }
  return context;
}

export function protocolTraceFromTraceContext(context: TraceContext): OrvletProtocolTrace {
  return {
    traceId: context.traceId,
    ...(context.spanId ? { spanId: context.spanId } : {}),
    ...((context.parentId ?? context.parentSpanId)
      ? { parentId: context.parentId ?? context.parentSpanId }
      : {}),
  };
}

export function requireSession(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  options: { deliveryKind?: OrvletDeliveryKind; operation?: string } = {},
): OrvletProtocolSessionRecord {
  const record = context.sessions.get(sessionId);
  if (!record) {
    // Distinguishes cold session awaiting restoration from invalid session IDs.
    context.logger?.warn("Orvlet Protocol session runtime missing", {
      activeSessionCount: context.sessions.size,
      event: "orvlet_protocol.session.require_missing",
      hasSessionStore: Boolean(context.deps.sessionStore),
      module: "bootstrap.orvlet_protocol",
      operation: options.operation ?? "unknown",
      ...(options.deliveryKind ? { deliveryKind: options.deliveryKind } : {}),
      sessionId,
    });
    throw new ProtocolRequestError(
      orvletProtocolErrorCodes.sessionUnavailable,
      `Session is not active: ${sessionId}`,
    );
  }
  return record;
}

export function createProtocolLogger(deps: OrvletProtocolAgentDependencies): Logger | undefined {
  return deps.loggerFactory?.createLogger("orvlet").child({
    module: "bootstrap.orvlet_protocol",
  });
}
