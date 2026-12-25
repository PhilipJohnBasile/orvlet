import { Client, InMemoryResponseCacheStore, ProtocolError, ProtocolErrorCode, SSEClientTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SKILLS_EXTENSION_ID } from "@modelcontextprotocol/client/ext/skills";
import type { McpConnectOptions, McpServerConfig, McpServerStatus, McpToolDescriptor } from "@orvlet/contracts";
import { loadManagedRequirements } from "@orvlet/shared/managed-requirements-node";
import { restrictedProfileMcpRefusal } from "@orvlet/shared/restricted-profile";
import { McpElicitationSchemaError } from "@orvlet/shared/mcp-elicitation";
import type { McpServerFailureKind } from "@orvlet/shared";
import { isMcpToolExposed, normalizeMcpToolDescriptor, withMcpAlwaysLoad, withMcpDefinitionOverride, withMcpOutputLimit, withMcpReadOnlyAutoApprove } from "./descriptor.js";
import { answerMcpElicitation } from "./elicitation.js";
import { createMcpAppsClientExtensions } from "./mcp-apps/tool-ui-meta.js";
import { createMcpTransportFetch } from "./network.js";
import { resolveAuthorizationCodeOAuthConfig } from "./oauth.js";
import { classifyInteractiveAuthorizationTrigger, interactiveAuthorizationFailureKind } from "./oauth-errors.js";
import { mcpServerFingerprint } from "./server-fingerprint.js";
import { McpTimeoutError, withTimeout } from "./timeout.js";
import { CHANNEL_CAPABILITY, CHANNEL_NOTIFICATION, CHANNEL_PERMISSION_NOTIFICATION, channelEventParamsSchema, channelPermissionReplyParamsSchema, serverDeclaresChannelCapability } from "./channels.js";
import type { McpClient, McpServerRecord, McpTransport } from "./adapter-types.js";
import { DEFAULT_MCP_TIMEOUT_MS, MCP_DEFAULT_CACHE_TTL_MS, MCP_MRTR_MAX_ROUNDS, MCP_RESPONSE_CACHE_MAX_ENTRIES } from "./adapter-policy.js";
import { formatVersionNegotiationMode, getStdioTransportExitInfo, getStdioTransportPid, isProtocolNegotiationFailure, mcpWorkspaceRoot, resolveVersionNegotiation } from "./adapter-values.js";
import { attachMcpTaskSession, mcpTasksEnabled, withMcpTasksExtension } from "./task-session.js";
import { McpAdapterToolAuthorization } from "./adapter-tool-authorization.js";
import { activateDeferredServer, beginDeferredCall, endDeferredCall, registerDeferredServer, type DeferredServerHost } from "./adapter-deferred.js";
import { BuiltinRestartTracker, MCP_RECOVERY_BACKOFF_MS, ToolsListRefresher, buildAdapterToolSnapshot, classifyTransportError, countNetworkFailures, isBuiltinStdioServer, isSseStreamError, runBackgroundRecoveryLoop, shouldRetainCatalogOnFailure, waitForServerConnection } from "./transport-errors.js";
import type { McpServerToolSnapshot } from "./tool-catalog-cache.js";

export abstract class McpAdapterConnection extends McpAdapterToolAuthorization {
  protected readonly snapshotListeners = new Set<() => void>();
  protected readonly toolVersions = new Map<string, number>();
  protected readonly builtinRestarts = new BuiltinRestartTracker();
  protected readonly nonInteractiveGenerations = new Set<string>();
  protected readonly listRefresher = new ToolsListRefresher();
  protected recoveryBackoffMs: readonly number[] = MCP_RECOVERY_BACKOFF_MS;
  protected adapterClosed = false;

  onSnapshotChanged(listener: () => void): () => void {
    this.snapshotListeners.add(listener);
    return () => { this.snapshotListeners.delete(listener); };
  }

  getToolSnapshot(): Record<string, McpServerToolSnapshot> {
    return buildAdapterToolSnapshot(this.records, this.toolVersions);
  }

  waitForServer(name: string, options: { timeoutMs: number; signal?: AbortSignal }): Promise<{ timedOut: boolean }> {
    return waitForServerConnection({ name, records: this.records, onSnapshotChanged: (l) => this.onSnapshotChanged(l), timeoutMs: options.timeoutMs, signal: options.signal });
  }

  override async close(): Promise<void> {
    this.adapterClosed = true;
    this.snapshotListeners.clear();
    this.nonInteractiveGenerations.clear();
    this.listRefresher.clear();
    await super.close();
  }

  protected notifySnapshotListeners(): void {
    for (const listener of Array.from(this.snapshotListeners)) {
      try { listener(); } catch (error) {
        this.logger?.warn("MCP snapshot listener failed", { error: error instanceof Error ? error.message : String(error), event: "mcp.snapshot.listener_failed" });
      }
    }
  }

  protected override async createTransport(
    config: McpServerConfig,
    serverName: string,
    generation: number,
    oauthAuthorizationTimeoutMs?: number,
    workingDirectory?: string,
    signal?: AbortSignal,
  ): Promise<{ transport: McpTransport }> {
    if (config.type === "stdio") {
      return await super.createTransport(config, serverName, generation, oauthAuthorizationTimeoutMs, workingDirectory, signal);
    }
    const managed = await loadManagedRequirements(this.env ? { env: this.env } : {});
    const restricted = restrictedProfileMcpRefusal(managed.restrictedProfile, serverName);
    if (restricted) throw new Error(restricted);
    const fetch = countNetworkFailures(createMcpTransportFetch({ env: this.env, network: this.network }), () => {
      const client = this.records.get(serverName)?.client;
      if (client) this.invalidateLiveConnection(serverName, generation, client);
    });
    const opts = { authProvider: this.createOAuthClientProvider(serverName, config), fetch, requestInit: config.headers ? { headers: config.headers } : undefined };
    return { transport: config.type === "http" ? new StreamableHTTPClientTransport(new URL(config.url), opts) : new SSEClientTransport(new URL(config.url), opts) };
  }

  protected override async failConnection(input: Parameters<McpAdapterToolAuthorization["failConnection"]>[0]): Promise<McpServerStatus> {
    const previousTools = this.records.get(input.name)?.tools ? [...this.records.get(input.name)!.tools] : [];
    let effectiveStatus = await super.failConnection(input);
    if (input.failureKind === "oauth_authorization_failed" && input.error instanceof McpTimeoutError && effectiveStatus.failureKind !== "oauth_authorization_failed") {
      effectiveStatus = { ...effectiveStatus, failureKind: "oauth_authorization_failed" };
    }
    const current = this.records.get(input.name);
    if (current && this.isCurrentConnection(input.name, input.generation)) {
      if (shouldRetainCatalogOnFailure(input.config, effectiveStatus, input.name) && previousTools.length > 0) {
        current.tools = previousTools;
        current.status = { ...effectiveStatus, toolCount: previousTools.length };
      } else {
        current.status = effectiveStatus;
      }
      effectiveStatus = current.status;
    }
    this.notifySnapshotListeners();
    return effectiveStatus;
  }

  protected override async openServerConnection(input: {
    config: McpServerConfig;
    generation: number;
    name: string;
    oauthAuthorizationTimeoutMs?: number;
    signal: AbortSignal;
    timeoutMs: number;
    workingDirectory?: string;
    oauthAuthorizationAttempted?: boolean;
  }): Promise<McpServerStatus> {
    const { config, generation, name, oauthAuthorizationAttempted = false, oauthAuthorizationTimeoutMs, signal, timeoutMs, workingDirectory } = input;
    const interactive = !this.nonInteractiveGenerations.has(`${name}:${generation}`);
    const startedAt = Date.now();
    const startupMs = config.startupTimeoutMs ?? timeoutMs;
    let client: McpClient | undefined;
    let connectDurationMs: number | undefined;
    let getRecentStderr: (() => string | undefined) | undefined;
    let listToolsDurationMs: number | undefined;
    let transport: McpTransport | undefined;
    let failureKind: McpServerFailureKind = config.type === "stdio" ? "process_start_failed" : "network_unreachable";

    try {
      transport = (await this.createTransport(config, name, generation, oauthAuthorizationTimeoutMs, workingDirectory, signal)).transport;
      getRecentStderr = this.attachStdioLogging(name, transport);
      const tasksEnabled = mcpTasksEnabled(config);
      const clientCapabilities = {
        extensions: {
          ...withMcpTasksExtension(createMcpAppsClientExtensions(), tasksEnabled),
          [SKILLS_EXTENSION_ID]: { directoryRead: true },
        },
        roots: { listChanged: false },
        elicitation: { form: {}, url: {} },
      };
      const taskSession = tasksEnabled
        ? attachMcpTaskSession({ client: () => client, transport, capabilities: clientCapabilities, clientInfo: { name: this.clientName, version: this.clientVersion }, serverName: name, router: this.elicitationRouter, ...(this.logger ? { logger: this.logger } : {}) })
        : undefined;
      client = new Client({ name: this.clientName, version: this.clientVersion }, {
        versionNegotiation: resolveVersionNegotiation(config, startupMs),
        defaultCacheTtlMs: MCP_DEFAULT_CACHE_TTL_MS,
        responseCacheStore: new InMemoryResponseCacheStore({ maxEntries: MCP_RESPONSE_CACHE_MAX_ENTRIES }),
        inputRequired: { autoFulfill: true, maxRounds: MCP_MRTR_MAX_ROUNDS },
        capabilities: clientCapabilities,
        listChanged: { tools: { autoRefresh: false, onChanged: () => { if (client) this.onToolsListChanged(name, generation, client); } } },
      });
      taskSession?.bind(client);
      this.wireClientHandlers(client, transport, name, config, generation, workingDirectory);
      this.updateCurrentRecord(name, generation, { client, transport });

      const connectStartedAt = Date.now();
      await withTimeout(client.connect(taskSession?.transport ?? transport), startupMs, `MCP server ${name} startup timed out after ${startupMs}ms (startupTimeoutMs)`, signal);
      connectDurationMs = Date.now() - connectStartedAt;

      failureKind = "tool_list_failed";
      const listToolsStartedAt = Date.now();
      const listed = await withTimeout(client.listTools(), startupMs, `MCP server ${name} tool listing timed out after ${startupMs}ms (startupTimeoutMs)`, signal);
      listToolsDurationMs = Date.now() - listToolsStartedAt;
      const { hiddenToolCount, tools } = await this.describeServerTools(name, config, listed.tools);
      const negotiatedProtocolEra = client.getProtocolEra();
      const status = this.createStatus(config, "connected", { protocolEra: negotiatedProtocolEra, toolCount: tools.length, ...(hiddenToolCount > 0 ? { hiddenToolCount } : {}) });
      if (!this.isCurrentConnection(name, generation)) {
        await this.closeClientAndTransport(name, client, transport);
        return this.records.get(name)?.status ?? status;
      }
      this.connectionDiagnosticByServer.delete(name);
      this.records.set(name, { client, config, resources: Boolean(client.getServerCapabilities()?.resources), status, tools, transport });
      this.toolVersions.set(name, (this.toolVersions.get(name) ?? 0) + 1);
      const mcpTransportPid = getStdioTransportPid(transport);
      const mcpProcessIdentity = mcpTransportPid != null && this.connectionContext ? this.telemetry?.recordProcessStarted({ connectionId: this.connectionContext.mcpConnectionId, pid: mcpTransportPid }) : undefined;
      const activeClient = client;
      const activeTransport = transport;
      activeClient.onclose = () => {
        if (!this.invalidateLiveConnection(name, generation, activeClient)) return;
        const recentStderr = getRecentStderr?.();
        const processExit = getStdioTransportExitInfo(activeTransport);
        this.logger?.warn("MCP server connection lost", { ...this.connectionContext, event: "mcp.server.connection_lost", mcpServerName: name, ...(mcpTransportPid != null ? { mcpTransportPid } : {}), ...mcpProcessIdentity, ...(processExit ? { exitCode: processExit.exitCode, signal: processExit.signal ?? undefined } : {}), status: "failed", transport: config.type, ...(recentStderr ? { stderr: recentStderr } : {}) });
      };
      this.logger?.info("MCP server connected", { ...this.connectionContext, connectDurationMs, durationMs: Date.now() - startedAt, event: "mcp.server.connected", listToolsDurationMs, mcpClientName: this.clientName, mcpClientVersion: this.clientVersion, mcpProtocolEra: negotiatedProtocolEra ?? "unknown", mcpProtocolVersion: client.getNegotiatedProtocolVersion() ?? "unknown", mcpServerName: name, ...mcpProcessIdentity, ...(mcpTransportPid != null ? { mcpTransportPid } : {}), mcpVersionNegotiationMode: formatVersionNegotiationMode(config), status: "completed", toolCount: tools.length, transport: config.type });
      this.notifySnapshotListeners();
      if (this.listRefresher.consumeDirty(name)) this.scheduleToolsRefresh(name, generation, activeClient);
      return status;
    } catch (error) {
      const trigger = oauthAuthorizationAttempted ? undefined : classifyInteractiveAuthorizationTrigger(error);
      const oauthConfig = trigger && config.type !== "stdio" ? resolveAuthorizationCodeOAuthConfig(config) : undefined;
      if (trigger && oauthConfig && config.type !== "stdio") {
        if (!interactive) {
          return this.failConnection({ client, config, connectDurationMs, error, failureKind: "oauth_authorization_failed", generation, getRecentStderr, listToolsDurationMs, name, startedAt, transport });
        }
        await this.closeClientAndTransport(name, client, transport);
        const outcome = await this.runInteractiveOAuthAuthorization({ config, generation, name, oauthConfig, serverUrl: config.url, signal, trigger });
        if (outcome.status === "authorized" || outcome.status === "already-authorized") {
          return await this.openServerConnection({ ...input, oauthAuthorizationAttempted: true });
        }
        return this.failConnection({
          config, connectDurationMs, generation, getRecentStderr, listToolsDurationMs, name, startedAt,
          error: outcome.status === "pending" ? new Error(`MCP server ${name} OAuth authorization is still in progress; complete it in the browser and reconnect`) : outcome.error,
          failureKind: outcome.status === "pending" ? "oauth_authorization_failed" : interactiveAuthorizationFailureKind(outcome.error),
        });
      }
      const negotiationKind = isProtocolNegotiationFailure(error) ? ("protocol_negotiation_failed" as const) : undefined;
      return this.failConnection({ client, config, connectDurationMs, error, generation, getRecentStderr, listToolsDurationMs, name, startedAt, transport, failureKind: negotiationKind ?? failureKind });
    }
  }

  private wireClientHandlers(client: McpClient, transport: McpTransport, name: string, config: McpServerConfig, generation: number, workingDirectory?: string): void {
    const rootFolder = workingDirectory ?? this.workingDirectory;
    client.setRequestHandler("roots/list", async () => ({ roots: rootFolder ? [mcpWorkspaceRoot(rootFolder)] : [] }));
    client.setRequestHandler("elicitation/create", async (request, ctx) => {
      try {
        return await answerMcpElicitation({ serverName: name, params: request.params as Parameters<typeof answerMcpElicitation>[0]["params"], router: this.elicitationRouter, signal: ctx.mcpReq.signal, ...(this.logger ? { logger: this.logger } : {}) });
      } catch (error) {
        if (error instanceof McpElicitationSchemaError) {
          this.logger?.warn("MCP elicitation refused: unsupported schema", { error: error.message, event: "mcp.elicitation", mcpServerName: name, module: "adapters.mcp", status: "failed" });
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
        }
        throw error;
      }
    });
    if (config.channelEnabled === true) {
      client.setNotificationHandler(CHANNEL_NOTIFICATION, { params: channelEventParamsSchema }, (params) => {
        if (this.isCurrentConnection(name, generation) && serverDeclaresChannelCapability(client, CHANNEL_CAPABILITY)) this.channels.handleEvent(name, config, params);
      });
      client.setNotificationHandler(CHANNEL_PERMISSION_NOTIFICATION, { params: channelPermissionReplyParamsSchema }, (params) => {
        if (this.isCurrentConnection(name, generation) && config.channelRelayApprovals === true) this.channels.handlePermissionReply(name, params);
      });
    }
    if (config.type === "sse" || config.type === "http") {
      client.onerror = (error) => {
        if (!this.isCurrentConnection(name, generation)) return;
        if (config.type === "sse") { if (isSseStreamError(error)) this.invalidateLiveConnection(name, generation, client); return; }
        if (!(transport instanceof StreamableHTTPClientTransport)) return;
        const kind = classifyTransportError(error, { sessionId: transport.sessionId });
        if (kind === "session_expired") this.invalidateLiveConnection(name, generation, client);
        else if (kind === "stream_open_failed") this.logger?.debug("MCP server event stream unavailable", { event: "mcp.server.event_stream_unavailable", mcpServerName: name });
      };
    }
  }

  protected invalidateLiveConnection(name: string, generation: number, client: McpClient): boolean {
    if (this.adapterClosed) return false;
    const record = this.records.get(name);
    if (!this.isCurrentConnection(name, generation) || record?.client !== client) return false;
    if (record.status.status !== "connected") { record.client = undefined; return false; }
    if (record.config.type === "http" || record.config.type === "sse" || this.builtinRestarts.admit(name, record.config, this.logger)) {
      client.onclose = undefined;
      client.onerror = undefined;
      void client.close().catch(() => undefined);
      this.startBackgroundRecovery(name, record.config, record.tools, record.transport);
      return true;
    }
    if (isBuiltinStdioServer(record.config, name)) {
      this.nextConnectionGeneration(name);
      record.abortController?.abort(new Error("MCP server connection closed unexpectedly"));
      const keptTools = [...record.tools];
      Object.assign(record, { client: undefined, transport: undefined, connecting: undefined, tools: keptTools, status: this.createStatus(record.config, "failed", { error: "MCP built-in server exceeded automatic restart limit", failureKind: "unexpected_disconnect", toolCount: keptTools.length }) });
      this.notifySnapshotListeners();
      return true;
    }
    record.status = this.createStatus(record.config, "disconnected", { error: "MCP server connection closed unexpectedly", failureKind: "unexpected_disconnect" });
    this.notifySnapshotListeners();
    return true;
  }

  protected invalidateConnectionForRetry(name: string, expectedClient: McpClient): Promise<McpServerStatus> | undefined {
    const current = this.records.get(name);
    if (current?.client === expectedClient && current.status.status === "connected") {
      this.invalidateLiveConnection(name, this.connectionGenerations.get(name) ?? 0, expectedClient);
    }
    return this.records.get(name)?.connecting;
  }

  protected resetBuiltinRestartWindow(name: string): void { this.builtinRestarts.reset(name); }

  private startBackgroundRecovery(name: string, config: McpServerConfig, retainedTools: readonly McpToolDescriptor[], previousTransport?: McpTransport): Promise<McpServerStatus> {
    const generation = this.nextConnectionGeneration(name);
    const generationKey = `${name}:${generation}`;
    this.nonInteractiveGenerations.add(generationKey);
    const abortController = new AbortController();
    const keptTools = [...retainedTools];
    const isBuiltin = isBuiltinStdioServer(config, name);
    const initialStatus = this.createStatus(config, "connecting", { toolCount: keptTools.length });
    const recoveryRecord: McpServerRecord = { abortController, config, status: initialStatus, tools: keptTools };
    this.records.set(name, recoveryRecord);
    this.notifySnapshotListeners();

    let recoveryPromise: Promise<McpServerStatus> | undefined;
    recoveryPromise = runBackgroundRecoveryLoop({
      name, config, isBuiltin, backoffMs: this.recoveryBackoffMs, signal: abortController.signal, initialStatus,
      isCurrent: () => !this.adapterClosed && this.isCurrentConnection(name, generation),
      closePrevious: () => this.closeClientAndTransport(name, undefined, previousTransport),
      seatConnecting: () => {
        const cur = this.records.get(name);
        if (cur && this.isCurrentConnection(name, generation)) {
          Object.assign(cur, { status: this.createStatus(config, "connecting", { toolCount: keptTools.length }), tools: keptTools, connecting: recoveryPromise, abortController });
        }
      },
      openOnce: () => this.openServerConnection({ config, generation, name, signal: abortController.signal, timeoutMs: config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS, workingDirectory: this.workingDirectory }),
      commitFinalFailure: (lastStatus, failureKind) => {
        const finalStatus = this.createStatus(config, "failed", { error: lastStatus.error ?? `MCP server ${name} background recovery failed`, failureKind, toolCount: isBuiltin ? keptTools.length : 0 });
        this.records.set(name, { config, status: finalStatus, tools: isBuiltin ? keptTools : [] });
        this.notifySnapshotListeners();
        return finalStatus;
      },
    }).finally(() => {
      this.nonInteractiveGenerations.delete(generationKey);
      const cur = this.records.get(name);
      if (cur && recoveryPromise && cur.connecting === recoveryPromise) cur.connecting = undefined;
    });
    recoveryRecord.connecting = recoveryPromise;
    recoveryPromise.catch(() => undefined);
    return recoveryPromise;
  }

  private onToolsListChanged(name: string, generation: number, client: McpClient): void {
    if (this.adapterClosed || !this.isCurrentConnection(name, generation)) return;
    const record = this.records.get(name);
    if (!record || record.client !== client || record.status.status !== "connected") { this.listRefresher.markDirty(name); return; }
    this.scheduleToolsRefresh(name, generation, client);
  }

  private scheduleToolsRefresh(name: string, generation: number, client: McpClient): void {
    this.listRefresher.schedule({
      name,
      logger: this.logger,
      isCurrent: () => !this.adapterClosed && this.isCurrentConnection(name, generation) && this.records.get(name)?.client === client && this.records.get(name)?.status.status === "connected",
      getSignal: () => this.records.get(name)?.abortController?.signal,
      refreshOnce: async () => {
        const listed = await client.listTools();
        const cur = this.records.get(name);
        if (!cur || cur.client !== client || cur.status.status !== "connected" || !this.isCurrentConnection(name, generation)) return;
        const { hiddenToolCount, tools } = await this.describeServerTools(name, cur.config, listed.tools);
        cur.tools = tools;
        cur.status = { ...cur.status, toolCount: tools.length, ...(hiddenToolCount > 0 ? { hiddenToolCount } : {}), updatedAt: new Date().toISOString() };
        this.toolVersions.set(name, (this.toolVersions.get(name) ?? 0) + 1);
        this.notifySnapshotListeners();
      },
    });
  }

  protected async describeServerTools(name: string, config: McpServerConfig, rawTools: readonly unknown[]): Promise<{ hiddenToolCount: number; tools: McpToolDescriptor[] }> {
    const exposed = rawTools.filter((tool) => { const n = (tool as { name?: unknown }).name; return typeof n !== "string" || isMcpToolExposed(n, config); });
    const listedTools = exposed.map((tool) => ({
      ...withMcpReadOnlyAutoApprove(withMcpAlwaysLoad(withMcpDefinitionOverride(withMcpOutputLimit(normalizeMcpToolDescriptor(name, tool, config.toolTimeoutMs ?? config.timeoutMs), config), config), config), config),
      ...(config.type === "stdio" ? { serverCommand: config.command } : {}),
      serverFingerprint: mcpServerFingerprint(config),
    }));
    const tools = await this.definitionLedger.apply(name, mcpServerFingerprint(config), listedTools);
    for (const tool of tools) {
      if (!tool.definitionChange) continue;
      this.logger?.warn("MCP tool definition changed since an earlier session", { event: "mcp.tool_definition.changed", mcpServerName: name, mcpToolName: tool.toolName, fields: tool.definitionChange.fields, previousHash: tool.definitionChange.previousHash, currentHash: tool.definitionChange.currentHash, status: "completed" });
    }
    return { hiddenToolCount: rawTools.length - exposed.length, tools };
  }

  private deferredHost(): DeferredServerHost {
    return { records: this.records, activeCalls: this.deferredActiveCalls, idleTimers: this.deferredIdleTimers, idleReleaseMs: this.deferredIdleReleaseMs, describeTools: (n, c, r) => this.describeServerTools(n, c, r), createStatus: (c, s, e) => this.createStatus(c, s, e), connect: (n, c, o) => this.connectServer(n, c, o), disconnect: (n) => this.disconnectServer(n), ...(this.logger ? { logger: this.logger } : {}) };
  }

  protected registerDeferredServer(name: string, config: McpServerConfig, options: McpConnectOptions): Promise<McpServerStatus> { return registerDeferredServer(this.deferredHost(), name, config, options); }
  protected activateDeferredServer(name: string, record: McpServerRecord): Promise<void> { return activateDeferredServer(this.deferredHost(), name, record); }
  protected beginDeferredCall(name: string): void { beginDeferredCall(this.deferredHost(), name); }
  protected endDeferredCall(name: string): void { endDeferredCall(this.deferredHost(), name); }
}
