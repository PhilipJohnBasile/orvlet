import type { ShellEnvironmentPolicy } from "@orvlet/shared/shell-environment";
import { CommandSandboxSettingsStore } from "../sandbox/settings-store.js";
import { randomUUID } from "node:crypto";
import { type AuthProvider, type OAuthClientProvider } from "@modelcontextprotocol/client";
import type {
  Logger,
  McpCallToolOptions,
  McpCallToolRequest,
  McpChannelApprovalReply,
  McpChannelApprovalRequest,
  McpChannelEvent,
  McpCompleteRequest,
  McpCompleteResult,
  McpConnectOptions,
  McpConnectionSnapshot,
  McpGetPromptRequest,
  McpGetSkillRequest,
  McpGetSkillResult,
  McpListResourcesRequest,
  McpListSkillsRequest,
  McpPort,
  McpPromptListing,
  McpPromptResult,
  McpReadResourceRequest,
  McpReadSkillDirectoryRequest,
  McpReadSkillFileRequest,
  McpResourceContent,
  McpResourceListing,
  McpServerConfig,
  McpServerStatus,
  McpSkillDirectoryListing,
  McpSkillFile,
  McpSkillListing,
  McpToolCallResult,
  McpToolDescriptor,
} from "@orvlet/contracts";
import { createMcpDefinitionLedger, type McpDefinitionLedger } from "./definition-ledger.js";
import { mcpServerFingerprint } from "./server-fingerprint.js";
import { McpElicitationRouter } from "./elicitation.js";
import { CHANNEL_PERMISSION_CAPABILITY, McpChannelHub, serverDeclaresChannelCapability } from "./channels.js";
import { type McpServerFailureKind } from "@orvlet/shared";
import { type NetworkEgressEnvPolicy } from "./network.js";
import { type McpConnectionContext } from "./pool.js";
import { type McpOAuthRuntimeOptions } from "./oauth.js";
import { type InteractiveAuthorizationTrigger } from "./oauth-errors.js";
import { type McpInteractiveAuthorizationOutcome } from "./oauth-interactive.js";
import { type SharedOrvletCredentialStore } from "../auth/shared-credentials.js";
import type { McpTelemetryTracker } from "./telemetry.js";
import { type McpDeadline } from "./timeout.js";
import type { McpToolCallProgressBudget } from "./tool-progress.js";
import type { CreateMcpAdapterOptions, McpClient, McpTransport, AuthorizationCodeOAuthConfig, McpServerRecord } from "./adapter-types.js";
import { MCP_DEFERRED_IDLE_RELEASE_MS } from "./adapter-policy.js";

export abstract class McpAdapterOwner implements McpPort {
  protected readonly adapterInstanceId = randomUUID();
  protected readonly clientName: string;
  protected readonly clientVersion: string;
  protected readonly connectionContext?: McpConnectionContext;
  protected readonly env?: NodeJS.ProcessEnv;
  protected readonly logger?: Logger;
  protected readonly mcpOAuth?: McpOAuthRuntimeOptions;
  protected readonly network?: NetworkEgressEnvPolicy;
  protected readonly telemetry?: McpTelemetryTracker;
  protected readonly connectionGenerations = new Map<string, number>();
  protected credentialStore?: SharedOrvletCredentialStore;
  protected readonly connectionDiagnosticByServer = new Map<
    string,
    Pick<McpServerStatus, "failureKind" | "serverRequestId">
  >();
  protected readonly records = new Map<string, McpServerRecord>();
  /** Idle release of started deferred servers (specs/resident-memory.md), keyed by server name. */
  protected readonly deferredIdleReleaseMs: number;
  protected readonly deferredActiveCalls = new Map<string, number>();
  protected readonly deferredIdleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** In-flight tool calls that can answer the server's elicitations (specs/mcp-elicitation.md). */
  protected readonly elicitationRouter = new McpElicitationRouter();
  /** Channel events and approval relay (specs/mcp-channels.md). */
  protected readonly channels: McpChannelHub;
  protected readonly definitionLedger: McpDefinitionLedger;
  protected readonly workingDirectory?: string;
  protected readonly workspaceIdentity?: string;
  protected readonly commandSandboxSettingsPath?: string;
  protected commandSandboxStore?: CommandSandboxSettingsStore;

  constructor(options: CreateMcpAdapterOptions) {
    this.clientName = options.clientName ?? "orvlet";
    this.clientVersion = options.clientVersion ?? "0.0.0";
    this.connectionContext = options.connectionContext;
    this.env = options.env;
    this.logger = options.logger?.child({
      ...this.connectionContext,
      module: "adapters.mcp",
    });
    this.channels = new McpChannelHub(this.logger);
    this.deferredIdleReleaseMs = options.deferredIdleReleaseMs ?? MCP_DEFERRED_IDLE_RELEASE_MS;
    this.definitionLedger = createMcpDefinitionLedger(options.definitionLedgerPath);
    this.mcpOAuth = options.mcpOAuth;
    this.network = options.network;
    this.telemetry = options.telemetry;
    this.workingDirectory = options.workingDirectory;
    this.workspaceIdentity = options.workspaceIdentity;
    this.commandSandboxSettingsPath = options.commandSandboxSettingsPath;
  }


  async approveToolDefinition(serverName: string, toolName: string, definitionHash: string): Promise<boolean> {
    const record = this.records.get(serverName);
    const tool = record?.tools.find((candidate) => candidate.toolName === toolName);
    if (!record || !tool) return false;
    const approved = await this.definitionLedger.approve(serverName, mcpServerFingerprint(record.config), tool, definitionHash);
    if (!approved) return false;
    const { definitionChange: _cleared, ...rest } = tool;
    record.tools = record.tools.map((candidate) => (candidate === tool ? rest : candidate));
    return true;
  }

  subscribeChannelEvents(
    listener: (event: McpChannelEvent) => void,
    options: { serverNames: readonly string[] },
  ): () => void {
    return this.channels.subscribe(listener, options.serverNames);
  }

  async relayChannelApproval(
    request: McpChannelApprovalRequest,
    options: { signal?: AbortSignal; serverNames?: readonly string[] } = {},
  ): Promise<McpChannelApprovalReply | undefined> {
    const allowed = options.serverNames ? new Set(options.serverNames) : undefined;
    const targets = [...this.records.entries()]
      .filter(([name, record]) => {
        if (allowed && !allowed.has(name)) return false;
        return (
          record.status.status === "connected" &&
          record.client !== undefined &&
          record.config.channelEnabled === true &&
          record.config.channelRelayApprovals === true &&
          serverDeclaresChannelCapability(record.client, CHANNEL_PERMISSION_CAPABILITY)
        );
      })
      .map(([name, record]) => ({ name, client: record.client! }));
    return this.channels.relayApproval(request, targets, options.signal);
  }

  protected abstract sandboxStore(): CommandSandboxSettingsStore;
  protected abstract resolveEnvironmentPolicy(workingDirectory?: string): Promise<ShellEnvironmentPolicy>;
  abstract connectConfiguredServers(
    servers: Record<string, McpServerConfig>,
    options?: McpConnectOptions,
  ): Promise<McpConnectionSnapshot>;
  abstract connectServer(
    name: string,
    config: McpServerConfig,
    options?: McpConnectOptions,
  ): Promise<McpServerStatus>;
  abstract disconnectServer(name: string): Promise<McpServerStatus | undefined>;
  abstract status(): Promise<Record<string, McpServerStatus>>;
  abstract pingServer(name: string, options?: { timeoutMs?: number }): Promise<boolean>;
  abstract listTools(): Promise<McpToolDescriptor[]>;
  abstract callTool(
    request: McpCallToolRequest,
    options?: McpCallToolOptions,
  ): Promise<McpToolCallResult>;
  protected abstract callToolTracked(
    request: McpCallToolRequest,
    options: McpCallToolOptions,
  ): Promise<McpToolCallResult>;
  abstract listResourceServers(): Promise<string[]>;
  abstract listResources(
    request?: McpListResourcesRequest,
    options?: McpCallToolOptions,
  ): Promise<McpResourceListing>;
  abstract listPrompts(
    request: { serverName: string },
    options?: McpCallToolOptions,
  ): Promise<McpPromptListing>;
  abstract getPrompt(
    request: McpGetPromptRequest,
    options?: McpCallToolOptions,
  ): Promise<McpPromptResult>;
  abstract complete(
    request: McpCompleteRequest,
    options?: McpCallToolOptions,
  ): Promise<McpCompleteResult>;
  abstract listSkillServers(): Promise<string[]>;
  abstract listSkills(
    request?: McpListSkillsRequest,
    options?: McpCallToolOptions,
  ): Promise<McpSkillListing>;
  abstract getSkill(
    request: McpGetSkillRequest,
    options?: McpCallToolOptions,
  ): Promise<McpGetSkillResult>;
  abstract readSkillFile(
    request: McpReadSkillFileRequest,
    options?: McpCallToolOptions,
  ): Promise<McpSkillFile>;
  abstract readSkillDirectory(
    request: McpReadSkillDirectoryRequest,
    options?: McpCallToolOptions,
  ): Promise<McpSkillDirectoryListing>;
  abstract readResource(
    request: McpReadResourceRequest,
    options?: McpCallToolOptions,
  ): Promise<{ contents: McpResourceContent[] }>;
  protected abstract callToolOnClient(
    client: McpClient,
    request: McpCallToolRequest,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    progress: McpToolCallProgressBudget,
    timeoutMessage?: string,
  ): Promise<McpToolCallResult>;
  protected abstract reconnectForCall(name: string, config: McpServerConfig): Promise<void>;
  protected abstract recoverToolCallAuthorization(input: {
    deadline: McpDeadline;
    error: unknown;
    record: McpServerRecord;
    request: McpCallToolRequest;
    signal?: AbortSignal;
    progress: McpToolCallProgressBudget;
    timeoutMessage: string;
    trigger: InteractiveAuthorizationTrigger;
  }): Promise<McpToolCallResult>;
  protected abstract ensureToolCallAuthorizationRecovery(input: {
    config: Extract<McpServerConfig, { type: "http" | "sse" }>;
    name: string;
    oauthConfig: AuthorizationCodeOAuthConfig;
    record: McpServerRecord;
    trigger: InteractiveAuthorizationTrigger;
  }): Promise<McpServerStatus>;
  protected abstract runToolCallAuthorizationRecovery(input: {
    abortController: AbortController;
    config: Extract<McpServerConfig, { type: "http" | "sse" }>;
    generation: number;
    name: string;
    oauthConfig: AuthorizationCodeOAuthConfig;
    previousClient?: McpClient;
    previousTransport?: McpTransport;
    trigger: InteractiveAuthorizationTrigger;
  }): Promise<McpServerStatus>;
  abstract close(): Promise<void>;
  protected abstract waitForSharedConnection(
    name: string,
    record: McpServerRecord,
    options: McpConnectOptions,
  ): Promise<McpServerStatus>;
  protected abstract openServerConnection(input: {
    config: McpServerConfig;
    generation: number;
    name: string;
    oauthAuthorizationTimeoutMs?: number;
    signal: AbortSignal;
    timeoutMs: number;
    workingDirectory?: string;
    oauthAuthorizationAttempted?: boolean;
  }): Promise<McpServerStatus>;
  protected abstract runInteractiveOAuthAuthorization(input: {
    config: Extract<McpServerConfig, { type: "http" | "sse" }>;
    generation: number;
    name: string;
    oauthConfig: AuthorizationCodeOAuthConfig;
    serverUrl: string;
    signal: AbortSignal;
    trigger: InteractiveAuthorizationTrigger;
  }): Promise<McpInteractiveAuthorizationOutcome>;
  protected abstract failConnection(input: {
    client?: McpClient;
    config: McpServerConfig;
    connectDurationMs?: number;
    error: unknown;
    failureKind?: McpServerFailureKind;
    generation: number;
    getRecentStderr?: () => string | undefined;
    listToolsDurationMs?: number;
    name: string;
    startedAt: number;
    transport?: McpTransport;
  }): Promise<McpServerStatus>;
  protected abstract createTransport(
    config: McpServerConfig,
    serverName: string,
    generation: number,
    _oauthAuthorizationTimeoutMs?: number,
    workingDirectory?: string,
    signal?: AbortSignal,
  ): Promise<{ transport: McpTransport }>;
  protected abstract createOAuthClientProvider(
    serverName: string,
    config: McpServerConfig,
  ): AuthProvider | OAuthClientProvider | undefined;
  protected abstract resolveCredentialStore(): SharedOrvletCredentialStore;
  protected abstract createAuthorizationCodeOAuthOptions(
    config: McpServerConfig,
    serverName: string,
    generation: number,
    oauthAuthorizationTimeoutMs?: number,
  ): McpOAuthRuntimeOptions | undefined;
  protected abstract attachStdioLogging(name: string, transport: McpTransport): () => string | undefined;
  protected abstract closeRecord(name: string): Promise<void>;
  protected abstract closeClientAndTransport(
    name: string,
    client?: McpClient,
    transport?: McpTransport,
  ): Promise<void>;
  protected abstract terminateStdioProcessTree(name: string, transport?: McpTransport): Promise<void>;
  protected abstract nextConnectionGeneration(name: string): number;
  protected abstract isCurrentConnection(name: string, generation: number): boolean;
  protected abstract updateCurrentRecord(
    name: string,
    generation: number,
    patch: Partial<Pick<McpServerRecord, "client" | "transport">>,
  ): void;
  protected abstract updateCurrentRecordStatus(
    name: string,
    generation: number,
    patch: Partial<McpServerStatus>,
  ): void;
  protected abstract createStatus(
    config: McpServerConfig,
    status: McpServerStatus["status"],
    extra?: {
      authorization?: McpServerStatus["authorization"];
      error?: string;
      failureKind?: McpServerStatus["failureKind"];
      protocolEra?: McpServerStatus["protocolEra"];
      serverRequestId?: string;
      toolCount?: number;
      hiddenToolCount?: number;
    },
  ): McpServerStatus;
}
