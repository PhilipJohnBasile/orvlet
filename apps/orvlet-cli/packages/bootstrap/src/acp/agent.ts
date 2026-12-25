// ACP method router (specs/acp.md). Owns the connection state and the map of open ACP sessions;
// everything about a turn belongs to the session's Orvlet app.
import type { PermissionBrokerPort, SessionInfo } from "@orvlet/contracts";
import type { AcpConnection, AcpRequestHandler, JsonRpcId } from "./connection.js";
import { requireDirectory } from "./directories.js";
import { acpInlineConfig, type AcpInlineConfig } from "./inline-config.js";
import type { AcpIsolation } from "./introspection.js";
import type { AcpAppFactoryInput, AcpCreatedApp, SessionOpenParams } from "./session-options.js";
import { isLocalRootSessionOf } from "./session-snapshot.js";
import { mergeClientMcpServers } from "./mcp-servers.js";
import { createAcpPermissionBroker } from "./permission-bridge.js";
import { acpPromptToOrvletInput } from "./prompt-content.js";
import {
  AcpError,
  AcpErrorCode,
  cancelRequestParamsSchema,
  externalContentParamsSchema,
  initializeParamsSchema,
  loadSessionParamsSchema,
  newSessionParamsSchema,
  parseParams,
  promptOrvletMeta,
  promptParamsSchema,
  resumeSessionParamsSchema,
  sessionIdParamsSchema,
  setModeParamsSchema,
  type AcpMcpServer,
} from "./protocol.js";
import {
  DEFAULT_CAPABILITIES,
  initializeResult,
  isExtensionMethod,
  negotiateCapabilities,
  unsupportedMethodError,
  type NegotiatedCapabilities,
} from "./client-protocol/capabilities.js";
import { requestCommandApproval } from "./client-protocol/command-approval.js";
import { reopenSession } from "./client-protocol/reopen-session.js";
import { parsePromptMeta, verbatimPromptInput } from "./client-protocol/prompt-meta.js";
import { ClientProtocol, type ClientProtocolServices } from "./client-protocol/router.js";
import {
  AcpSdkMethods,
  applySdkSession,
  NO_SDK_REQUEST,
  sdkHookRegistrations,
  sdkSessionRequest,
  type SdkMethodDeps,
  type SdkSessionRequest,
} from "./sdk-agent.js";
import { acpSessionProfiles, type AcpSessionProfiles } from "./profiles.js";
import { appendContextRequest, forkSessionRequest, listSessionsRequest, listTurnsRequest } from "./session-requests.js";
import { AcpSession } from "./session.js";
import { AcpSessionUpdates } from "./session-updates.js";
import type { AcpSettingsReader } from "./settings.js";

export type { AcpAppFactoryInput, AcpCreatedApp } from "./session-options.js";
export { acpSessionProfiles, type AcpSessionProfiles } from "./profiles.js";

export interface AcpAgentDeps extends SdkMethodDeps {
  connection: Pick<AcpConnection, "notify" | "request">;
  createApp: (input: AcpAppFactoryInput) => Promise<AcpCreatedApp>;
  readSettings: AcpSettingsReader;
  getStoredSession: (sessionId: string) => Promise<SessionInfo | null>;
  listStoredSessions: (directory: string) => Promise<SessionInfo[]>;
  version: string;
  warn: (message: string) => void;
  /** Rejects in-code definitions that clash with the folder's skills, agents or models. */
  checkInlineConfig?: (cwd: string, inline: AcpInlineConfig) => Promise<void>;
  /** The stored messages of a session (the background-task tree reads the transcripts, row 1778). */
  readSessionMessages?: (sessionId: string) => Promise<import("@orvlet/contracts").MessageWithParts[]>;
  /** Session snapshots for SDK session stores (specs/sdk-session-storage.md). */
  exportSession: (sessionId: string, cwd: string) => Promise<unknown>;
  importSession: (cwd: string, snapshot: unknown) => Promise<{ imported: boolean }>;
  /** Stores, sandbox and environment of the `_orvlet/...` client-protocol methods (row 1793 and others). */
  clientProtocol?: ClientProtocolServices;
}

// `session/load` and `session/resume` parameters.
type StoredSessionRequest = {
  sessionId: string;
  cwd: string;
  mcpServers?: AcpMcpServer[] | null;
  _meta?: Record<string, unknown> | null;
};

// The `_orvlet/...` requests are listed in client-protocol/capabilities.ts.
const SESSION_METHODS = new Set(["session/new", "session/load", "session/resume", "session/list", "session/close", "session/prompt", "session/set_mode"]);

export class AcpAgent implements AcpRequestHandler {
  private initialized = false;
  private readonly sessions = new Map<string, AcpSession>();
  /** Loads and resumes of one stored session run one after another (each replaces the previous). */
  private readonly storedSessionOpens = new Map<string, Promise<unknown>>();
  private readonly promptRequests = new Map<JsonRpcId, string>();
  private capabilities: NegotiatedCapabilities = DEFAULT_CAPABILITIES;
  private readonly openParams = new Map<string, SessionOpenParams>();
  private readonly permissionBrokers = new Map<string, PermissionBrokerPort>();
  private readonly clientProtocol: ClientProtocol;
  private shuttingDown = false;
  /** What each open session was isolated to (row 1902). */
  private readonly isolations = new Map<string, AcpIsolation | undefined>();

  private readonly sdkMethods: AcpSdkMethods;

  constructor(private readonly deps: AcpAgentDeps) {
    this.sdkMethods = new AcpSdkMethods({
      deps,
      requireSession: (sessionId) => this.requireSession(sessionId),
      isolations: this.isolations,
    });
    this.clientProtocol = new ClientProtocol(
      {
        notify: (method, notificationParams) => this.notify(method, notificationParams),
        requireSession: (sessionId) => this.requireSession(sessionId),
        openSessions: () => this.sessions.values(),
        requestCommandApproval: (session, input) => requestCommandApproval(this.permissionBrokers.get(session.id), session, input),
        reopenSession: async (sessionId, extraPluginDirs) => (await this.reopenSession(sessionId, extraPluginDirs)).pluginView,
      },
      deps.clientProtocol ?? { env: process.env },
    );
  }

  /** Sends a notification unless this connection opted out of it at `initialize` (row 1932). */
  private notify(method: string, params: unknown): void {
    if (this.capabilities.optedOutNotifications.has(method)) return;
    this.deps.connection.notify(method, params);
  }

  /** From now on new work is refused with `data.reason: "shutting_down"` (specs/sdk-host-control.md, row 1785). */
  beginShutdown(): void {
    this.shuttingDown = true;
  }

  async handleRequest(method: string, params: unknown, id: JsonRpcId): Promise<unknown> {
    if (method === "initialize") return this.initialize(params);
    const extension = isExtensionMethod(method);
    if (!SESSION_METHODS.has(method) && !extension && !this.sdkMethods.handles(method)) throw unsupportedMethodError(method);
    if (!this.initialized)
      throw new AcpError(AcpErrorCode.InvalidRequest, "The connection is not initialized.");
    if (this.shuttingDown && method !== "session/close")
      throw new AcpError(AcpErrorCode.InternalError, "The agent is shutting down and accepts no new work.", {
        reason: "shutting_down",
      });
    if (this.sdkMethods.handles(method)) return this.sdkMethods.dispatch(method, params);
    if (extension && this.clientProtocol.handles(method))
      return this.clientProtocol.handle(method, params, this.capabilities);
    switch (method) {
      case "session/new":
        return this.newSession(params);
      case "session/load":
        return this.openStoredSession(parseParams(loadSessionParamsSchema, params), true);
      case "session/resume":
        return this.openStoredSession(parseParams(resumeSessionParamsSchema, params), false);
      case "session/list":
        return listSessionsRequest(this.deps, params);
      case "session/close":
        await this.closeSession(
          this.requireSession(parseParams(sessionIdParamsSchema, params).sessionId),
        );
        return {};
      case "session/prompt":
        return this.prompt(params, id);
      case "_orvlet/session/external_content":
        return this.addExternalContent(params, id);
      case "_orvlet/session/append_context":
        return appendContextRequest((sessionId) => this.requireSession(sessionId), params);
      case "_orvlet/session/list_turns":
        return listTurnsRequest((sessionId) => this.requireSession(sessionId), params);
      case "_orvlet/session/fork":
        return forkSessionRequest((sessionId) => this.requireSession(sessionId), params);
      default:
        return this.setMode(params);
    }
  }

  handleNotification(method: string, params: unknown): void {
    if (method === "session/cancel") {
      const parsed = sessionIdParamsSchema.safeParse(params);
      if (parsed.success) this.sessions.get(parsed.data.sessionId)?.cancel();
      return;
    }
    if (method === "$/cancel_request") {
      const parsed = cancelRequestParamsSchema.safeParse(params);
      const sessionId = parsed.success ? this.promptRequests.get(parsed.data.requestId) : undefined;
      if (sessionId) this.sessions.get(sessionId)?.cancel();
    }
  }

  async closeAll(): Promise<void> {
    this.clientProtocol.dispose();
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(sessions.map((session) => session.close()));
  }

  private initialize(params: unknown) {
    const request = parseParams(initializeParamsSchema, params);
    const negotiation = negotiateCapabilities({ meta: request._meta, serverVersion: this.deps.version });
    this.capabilities = negotiation.capabilities;
    this.initialized = true;
    return initializeResult(this.deps.version, negotiation.result);
  }

  private async newSession(params: unknown) {
    const request = parseParams(newSessionParamsSchema, params);
    const cwd = await requireDirectory(request.cwd);
    const profiles = acpSessionProfiles(request._meta);
    const inline = await this.inlineConfig(cwd, request._meta);
    const session = await this.startSession(cwd, request.mcpServers, undefined, profiles, inline, sdkSessionRequest(request._meta));
    const settings = await this.deps.readSettings();
    return { sessionId: session.id, modes: session.modeState(settings.allowClientFullAccess) };
  }

  private async inlineConfig(
    cwd: string,
    meta: Record<string, unknown> | null | undefined,
  ): Promise<AcpInlineConfig | undefined> {
    const inline = acpInlineConfig(meta);
    if (inline.skills.length === 0 && inline.agents.length === 0) return undefined;
    await this.deps.checkInlineConfig?.(cwd, inline);
    return inline;
  }

  private async openStoredSession(
    request: StoredSessionRequest,
    replay: boolean,
  ) {
    // Without this, two concurrent opens both pass the "already open" check, and the second
    // registration overwrites the first, whose runtime is then never closed.
    const previous = this.storedSessionOpens.get(request.sessionId) ?? Promise.resolve();
    const opening = previous
      .catch(() => undefined)
      .then(() => this.openStoredSessionNow(request, replay));
    this.storedSessionOpens.set(request.sessionId, opening);
    try {
      return await opening;
    } finally {
      if (this.storedSessionOpens.get(request.sessionId) === opening) {
        this.storedSessionOpens.delete(request.sessionId);
      }
    }
  }

  private async openStoredSessionNow(
    request: StoredSessionRequest,
    replay: boolean,
  ) {
    const cwd = await requireDirectory(request.cwd);
    const inline = await this.inlineConfig(cwd, request._meta);
    const stored = await this.deps.getStoredSession(request.sessionId);
    if (!stored || !isLocalRootSessionOf(stored, cwd))
      throw new AcpError(AcpErrorCode.ResourceNotFound, `Session not found: ${request.sessionId}`);
    const open = this.sessions.get(request.sessionId);
    if (open) await this.closeSession(open);
    const session = await this.startSession(
      cwd,
      request.mcpServers ?? [],
      request.sessionId,
      {},
      inline,
      sdkSessionRequest(request._meta, stored.workspaceID),
    );
    if (replay) await session.replayTranscript();
    const settings = await this.deps.readSettings();
    return { modes: session.modeState(settings.allowClientFullAccess) };
  }

  private async startSession(
    cwd: string,
    clientServers: readonly AcpMcpServer[],
    storedSessionId?: string,
    profiles: AcpSessionProfiles = {},
    inline?: AcpInlineConfig,
    sdk: SdkSessionRequest = NO_SDK_REQUEST,
    extraPluginDirs: readonly string[] = [],
  ): Promise<AcpSession> {
    const { isolation } = sdk;
    const binding: { session?: AcpSession } = {};
    const mcpServers = await this.clientMcpServers(cwd, clientServers, isolation?.mcp === "only-passed");
    const permissionBroker: PermissionBrokerPort = {
      requestPermission: async (request, options) => {
        const session = binding.session;
        if (!session)
          return { decision: "deny", reason: "The session is not ready.", resolvedAt: new Date() };
        return createAcpPermissionBroker({
          acpSessionId: session.id,
          workingDirectory: cwd,
          updates: session.updates,
          requestClient: (method, requestParams, signal) =>
            this.deps.connection.request(method, requestParams, signal),
          permissionTimeoutMs: async () => (await this.deps.readSettings()).permissionTimeoutMs,
          getExternalContentSources: () => session.getExternalContentSources(),
        }).requestPermission(request, options);
      },
    };
    const sdkHooks = sdkHookRegistrations(this.deps.connection, binding, sdk.hooks.hooks);
    const app = await this.deps.createApp({
      workingDirectory: cwd,
      permissionBroker,
      ...(sdkHooks.length > 0 ? { sdkHooks } : {}),
      ...(sdk.deferToolDecisions ? { deferToolDecisions: true } : {}),
      ...(storedSessionId ? { sessionId: storedSessionId } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      ...(profiles.agentProfile || profiles.permissionProfile ? { profiles } : {}),
      ...(inline ? { inline } : {}),
      ...(isolation ? { isolation } : {}),
      ...(extraPluginDirs.length > 0 ? { extraPluginDirs } : {}),
    });
    const sessionId = String(app.sessionId);
    const workspaceIdentity = app.workspaceIdentity?.trim() || sdk.workspaceIdentity;
    const updates = new AcpSessionUpdates(sessionId, cwd, (update) => this.deps.connection.notify("session/update", { sessionId, update }), (method, params) => this.notify(method, params), workspaceIdentity);
    const session = new AcpSession(sessionId, cwd, app, updates, (method, params) => this.deps.connection.notify(method, params), {
      session: async (id) => (await this.deps.getStoredSession(id)) ?? null,
      messages: async (id) => (await this.deps.readSessionMessages?.(id)) ?? [],
    }, workspaceIdentity);
    binding.session = session;
    try {
      // A new session whose main-agent profile starts in plan mode keeps plan (a restriction).
      await session.resetStartMode({
        keepPlan: storedSessionId === undefined && app.startsInPlan === true,
      });
    } catch (error) {
      await session.close();
      throw error;
    }
    applySdkSession(session, sdk, inline);
    this.sessions.set(sessionId, session);
    this.isolations.set(sessionId, isolation);
    this.permissionBrokers.set(sessionId, permissionBroker);
    this.openParams.set(sessionId, {
      cwd,
      clientServers,
      ...(inline ? { inline } : {}),
      sdk,
      extraPluginDirs,
    });
    return session;
  }

  private async clientMcpServers(cwd: string, clientServers: readonly AcpMcpServer[], onlyPassed = false) {
    if (clientServers.length === 0 && !onlyPassed) return undefined;
    const configuration = await this.deps.readMcpConfiguration(cwd);
    const merged = mergeClientMcpServers({
      clientServers,
      // Isolated to the passed servers: the configured ones are not part of the session.
      configuredServers: onlyPassed ? {} : configuration.servers,
      mcpEnabled: configuration.enabled,
    });
    for (const skipped of merged.skipped)
      this.deps.warn(`ACP client MCP server "${skipped.name}" was not added: ${skipped.reason}.`);
    return merged.servers;
  }

  private async prompt(params: unknown, id: JsonRpcId) {
    const request = parseParams(promptParamsSchema, params);
    const session = this.requireSession(request.sessionId);
    const options = parsePromptMeta(request._meta, session.id);
    const input = options.verbatim ? verbatimPromptInput(request.prompt) : acpPromptToOrvletInput(request.prompt);
    const meta = { ...promptOrvletMeta(request._meta), ...(options.traceContext ? { traceContext: options.traceContext } : {}) };
    // The richer result is for hosts that ask for it: a prompt without `_meta.orvlet` gets the plain
    // ACP result, so existing clients see no change.
    const rich = request._meta?.orvlet !== undefined && request._meta.orvlet !== null;
    this.promptRequests.set(id, session.id);
    try {
      const result = await session.prompt(input, meta);
      return rich ? result : { stopReason: result.stopReason };
    } finally {
      this.promptRequests.delete(id);
    }
  }

  private async addExternalContent(params: unknown, id: JsonRpcId) {
    const request = parseParams(externalContentParamsSchema, params);
    const session = this.requireSession(request.sessionId);
    // A start runs like `session/prompt` and is cancellable by `$/cancel_request`. A guide join
    // only admits one CommandInbox input and must not cancel the already-running turn if withdrawn.
    const started = !session.isPrompting;
    if (started) this.promptRequests.set(id, session.id);
    try {
      return await session.addExternalContent(request.source, request.content);
    } finally {
      if (started) this.promptRequests.delete(id);
    }
  }

  private async setMode(params: unknown) {
    const request = parseParams(setModeParamsSchema, params);
    const session = this.requireSession(request.sessionId);
    const settings = await this.deps.readSettings();
    await session.setMode(request.modeId, settings.allowClientFullAccess);
    return {};
  }

  private requireSession(sessionId: string): AcpSession {
    const session = this.sessions.get(sessionId);
    if (!session)
      throw new AcpError(AcpErrorCode.ResourceNotFound, `Session not found: ${sessionId}`);
    return session;
  }

  private async closeSession(session: AcpSession, options: { reload?: boolean } = {}): Promise<void> {
    this.sessions.delete(session.id);
    if (!options.reload) {
      this.clientProtocol.closeSession(session.id);
      this.openParams.delete(session.id);
    }
    this.permissionBrokers.delete(session.id);
    this.isolations.delete(session.id);
    await session.close();
  }

  /** Reopens a session's app with extra plugin folders (`_orvlet/plugins/reload`); see reopen-session.ts. */
  private reopenSession(sessionId: string, extraPluginDirs: readonly string[]): Promise<AcpSession> {
    const session = this.requireSession(sessionId);
    const open = this.openParams.get(sessionId);
    if (!open) throw new AcpError(AcpErrorCode.ResourceNotFound, `Session not found: ${sessionId}`);
    return reopenSession({
      session,
      extraPluginDirs,
      pending: this.storedSessionOpens,
      close: (closing) => this.closeSession(closing, { reload: true }),
      start: (dirs) => this.startSession(open.cwd, open.clientServers, sessionId, {}, open.inline, open.sdk, dirs),
      allowClientFullAccess: async () => (await this.deps.readSettings()).allowClientFullAccess,
    });
  }
}
