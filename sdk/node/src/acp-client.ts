/* eslint-disable max-lines -- the ACP client is one class over one connection; the new session requests live in acp-session-extras.ts */
// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// OrvletAcpClient: drive the Orvlet agent from Node through `orvlet acp` (Agent Client Protocol v1,
// JSON-RPC 2.0 over the child's stdin/stdout). The agent runtime keeps its tools, approvals and
// command sandbox; this client only asks, streams and answers approvals through your handler.
import { appendContextRequest, forkSessionRequest, listTurnsRequest, type AppendContextItem, type ForkSessionInput, type ForkSessionResult, type SessionTurn } from "./acp-session-extras.js";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isAcpMessage, type AcpMessage } from "./acp-envelope.js";
import { OrvletAcpError, OrvletUnsupportedMethodError } from "./acp-error.js";
import {
  createClientProtocolApi,
  parseServerCapabilities,
  promptTraceMeta,
  type ClientProtocolApi,
  type OrvletServerCapabilities,
} from "./client-protocol.js";
import { resolveOrvletCommand, type ResolvedOrvletCommand } from "./resolve-command.js";
import { inlineMeta, type OrvletInlineDefinitions } from "./inline-definitions.js";
import { isOrvletSessionSnapshot, type OrvletSessionStore } from "./session-store.js";
import {
  isolationMeta,
  type ContextUsageReport,
  type EffectiveConfiguration,
  type EffectiveSettings,
  type OrvletIsolation,
  type SessionCapabilities,
} from "./host-introspection.js";
import { promptMeta, readRunSummary, type PromptRunOptions, type RunSummary } from "./host-results.js";
import { OrvletTurnHandle, TurnRecord, type TurnControl } from "./turn-handle.js";
import { mcpServerWire, type McpControlServer, type McpToolCallResult, type McpToolPolicy, type OrvletMcpServerInput } from "./host-mcp.js";
import { taskEventsMeta, type TaskEvent, type TaskEventOptions, type TaskNode, type TaskSnapshot, type TaskTextChunk } from "./host-tasks.js";
import { prepareHooks, type DeferredToolCall, type OrvletHookInput, type OrvletHookRunEvent, type OrvletHooks } from "./host-hooks.js";
import {
  OrvletClientCapabilityHub,
  type ClientCapabilityHandler,
} from "./client-capabilities.js";


export * from "./permission-callback.js";
import { DEFER_PERMISSION, permissionResult, type ApprovalAnswer, type ApprovalHandler, type PermissionOption, type PermissionRequest } from "./permission-callback.js";

export interface SessionUpdate {
  sessionId: string;
  sessionUpdate: string;
  /** `_meta.orvlet.turnId` stamps the turn; tool updates carry `_meta.orvlet.tool` (see `toolDisplayOf`). */
  _meta?: unknown;
  [key: string]: unknown;
}

/** ACP prompt content: text, an image (base64) or a text resource such as an attached file. */
export type PromptContent =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string }
  | { type: "resource"; resource: { uri: string; text: string; mimeType?: string } };

export interface PromptResult {
  stopReason: string;
  text: string;
  updates: SessionUpdate[];
  /** Why the run ended (specs/sdk-host-control.md, row 1785). */
  terminalReason: RunSummary["terminalReason"];
  turnId?: string;
  usage?: RunSummary["usage"];
  timings?: RunSummary["timings"];
  /** The run was stopped by a cap or an interrupt; its partial results are kept. */
  partial?: boolean;
  costCap?: "unpriced";
  /** The parsed final answer when `outputSchema` was given and matched. */
  structuredOutput?: unknown;
  /** Tool calls a hook deferred in this run: the run waits for a person to decide (row 1828). */
  deferredToolCalls?: import("./host-hooks.js").DeferredToolCall[];
}

/** Per-session options of `newSession`, `loadSession` and `resumeSession`. */
export interface OrvletSessionOptions {
  /** Isolation from the user's and project's configuration (row 1902); it only removes capability. */
  isolation?: OrvletIsolation;
  /** In-process hooks (row 1758): functions of this program, asked when the event happens. */
  hooks?: OrvletHooks;
  /** Receives the lifecycle of every hook run of the session: user, project, managed and SDK hooks. */
  onHookEvent?: (event: OrvletHookRunEvent) => void;
  /** A hook's `defer` stops the run at the call until a person decides (row 1828). */
  deferToolDecisions?: boolean;
  /** Background-task tree snapshots and events for this session (row 1778). */
  taskEvents?: TaskEventOptions;
}

export interface OrvletAcpClientOptions {
  /** The command that starts the agent: defaults to `ORVLET_CLI` (a path to orvlet.cjs or a binary) or `orvlet`. */
  command?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  approvalHandler?: ApprovalHandler;
  clientName?: string;
  /** Where the agent's own diagnostics go (default: ignored). */
  stderr?: "inherit" | "ignore";
  /**
   * The agent's local SQLite session database at this absolute path instead of Orvlet's data folder
   * (specs/sdk-session-storage.md). Not together with `sessionStore`.
   */
  sessionDatabase?: string;
  /**
   * A session store in this process: the agent works on a private scratch database and every
   * finished turn is saved here; resume and load read from it first (specs/sdk-session-storage.md).
   */
  sessionStore?: OrvletSessionStore;
  /**
   * Opt in to the experimental `_orvlet/...` methods (command sessions, file watches, plugin reload)
   * for this connection (specs/client-protocol-extensions.md, "Capability negotiation").
   */
  experimentalApi?: boolean;
  /** Notification methods this connection does not want (for example `_orvlet/fs/changed`). */
  optOutNotifications?: string[];
  /** Methods the program needs; `start` fails with `OrvletUnsupportedMethodError` if the server lacks any. */
  requireMethods?: string[];
  /**
   * The client capability hub shared by this program (specs/sdk-client-capabilities.md, row 2560).
   * Without one, a private hub serves only this client.
   */
  capabilityHub?: OrvletClientCapabilityHub;
}

export { OrvletAcpError, OrvletUnsupportedMethodError };
export * from "./client-protocol.js";
export {
  resolveOrvletCommand,
  type OrvletCommandSource,
  type ResolvedOrvletCommand,
  type ResolveOrvletCommandOptions,
} from "./resolve-command.js";
export {
  validateInlineDefinitions,
  type OrvletInlineAgent,
  type OrvletInlineDefinitions,
  type OrvletInlineSkill,
} from "./inline-definitions.js";

/** Watcher that ends the agent's process group when this process's end of fd 3 closes. */
const WATCHDOG_SCRIPT = [
  "( trap '' TERM HUP INT; while read -r _ <&3; do :; done; kill -TERM 0 2>/dev/null; sleep 3 2>/dev/null; kill -KILL 0 2>/dev/null ) </dev/null >/dev/null 2>&1 &",
  "exec 3<&-",
  'exec "$@"',
].join("\n");

/** Denies every request (the default). */
export const denyAll: ApprovalHandler = () => null;

/** Allows once when `predicate` accepts the request; denies otherwise. */
export function allowOnceIf(predicate: (request: PermissionRequest) => boolean): ApprovalHandler {
  return (request) => (predicate(request) ? (request.options.find((option) => option.kind === "allow_once")?.optionId ?? null) : null);
}

export class OrvletAcpClient {
  private readonly child: ChildProcess;
  private buffer = "";
  private nextId = 1;
  private readonly waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private readonly listeners = new Set<(update: SessionUpdate) => void>();
  private readonly pendingPermissions = new Map<number | string, AbortController>();
  /** Deferred requests by request id, waiting for respondToPermission. */
  private readonly deferredPermissions = new Map<string, (answer: Exclude<ApprovalAnswer, typeof DEFER_PERMISSION>) => void>();
  private approvalHandler: ApprovalHandler;
  private exited = false;
  private watchdog = false;
  private stoppedError?: OrvletAcpError;
  private closing?: Promise<void>;
  private readonly sessionStore?: OrvletSessionStore;
  private readonly scratchDirectory?: string;
  /** Capabilities other parts of the program can request (row 2560). */
  private readonly capabilityHub: OrvletClientCapabilityHub;
  /** Working folders of the sessions this client opened, for snapshots. */
  private readonly sessionFolders = new Map<string, string>();
  private serverCaps: OrvletServerCapabilities | undefined;
  private readonly notificationListeners = new Map<string, Set<(params: unknown) => void>>();
  /** The `_orvlet/...` method groups of this connection (filesystem, commands, resources, config, plugins). */
  readonly protocol: ClientProtocolApi = createClientProtocolApi((method, params) => this.extension(method, params));
  /** In-process hooks of this program by id (row 1758); the agent asks for their answer. */
  private readonly hookTable = new Map<string, { id: string; event: string; registration: { callback: (input: OrvletHookInput, context: { hookId: string; sessionId: string; signal: AbortSignal }) => unknown } }>();
  private readonly pendingHookCalls = new Map<number | string, AbortController>();
  private readonly hookEventHandlers = new Map<string, (event: OrvletHookRunEvent) => void>();
  private readonly taskHandlers = new Map<string, TaskEventOptions>();
  /** The turn each session is running, for turn handles (row 1763). */
  private readonly activeTurns = new Map<string, TurnRecord>();
  /** Ids of this client's ended turns per session: their late updates never belong to a new turn. */
  private readonly endedTurnIds = new Map<string, Set<string>>();
  private initializedAgent: { name?: string; version?: string } = {};
  private readonly turnControl: TurnControl = {
    steer: async (sessionId, text, expectedTurnId) => {
      const result = (await this.request("_orvlet/session/steer", { sessionId, text, expectedTurnId })) as { turnId?: string };
      return { turnId: result.turnId ?? expectedTurnId };
    },
    interrupt: (sessionId) => this.cancel(sessionId),
  };

  private constructor(options: OrvletAcpClientOptions, resolved: ResolvedOrvletCommand, scratchDirectory?: string) {
    const baseEnv = resolved.env ? { ...(options.env ?? process.env), ...resolved.env } : (options.env ?? process.env);
    const sessionDb = scratchDirectory ? join(scratchDirectory, "sessions.db") : options.sessionDatabase;
    // With an adapter the agent also removes, on exit, the files it kept beside the scratch
    // database in Orvlet's data folder (model input/output records, per-session folders).
    const env = scratchDirectory
      ? { ...baseEnv, ORVLET_SESSION_DB_PATH: sessionDb, ORVLET_ACP_SESSION_FILES: "remove-on-exit" }
      : sessionDb
        ? { ...baseEnv, ORVLET_SESSION_DB_PATH: sessionDb }
        : baseEnv;
    this.sessionStore = options.sessionStore;
    this.scratchDirectory = scratchDirectory;
    this.capabilityHub = options.capabilityHub ?? new OrvletClientCapabilityHub();
    const [file, ...args] = [...resolved.command, "acp"];
    this.approvalHandler = options.approvalHandler ?? denyAll;
    // The agent runs in its own process group behind a parent-death watchdog (the same wrapper as
    // Orvlet's own children): if this program dies, the watcher ends the agent and its children.
    // The watchdog needs a POSIX shell; elsewhere (Windows) the agent is started directly.
    this.watchdog = process.platform !== "win32";
    this.child = this.watchdog
      ? spawn("/bin/sh", ["-c", WATCHDOG_SCRIPT, "orvlet-parent-watchdog", file!, ...args], {
          env,
          ...(options.cwd ? { cwd: options.cwd } : {}),
          detached: true,
          stdio: ["pipe", "pipe", options.stderr ?? "ignore", "pipe"],
        })
      : spawn(file!, args, { env, ...(options.cwd ? { cwd: options.cwd } : {}), stdio: ["pipe", "pipe", options.stderr ?? "ignore"] });
    const watchdogPipe = (this.watchdog ? this.child.stdio[3] : null) as { unref?(): void; destroy?(): void } | null;
    watchdogPipe?.unref?.();
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => this.receive(chunk));
    this.child.stdin!.on("error", () => undefined);
    this.child.once("error", () => {
      watchdogPipe?.destroy?.();
      this.exited = true;
      this.stoppedError = new OrvletAcpError(-32603, "The agent process could not start.");
      this.rejectPending(this.stoppedError);
    });
    this.child.once("exit", () => {
      watchdogPipe?.destroy?.();
      this.exited = true;
      for (const controller of this.pendingPermissions.values()) controller.abort();
      this.pendingPermissions.clear();
      for (const waiter of this.waiting.values()) waiter.reject(new OrvletAcpError(-32603, "The agent process ended."));
      this.waiting.clear();
    });
  }

  /** Starts the agent and performs the ACP `initialize` handshake. */
  static async start(options: OrvletAcpClientOptions = {}): Promise<OrvletAcpClient> {
    if (options.sessionDatabase !== undefined && options.sessionStore)
      throw new OrvletAcpError(-32602, "Choose either sessionDatabase or sessionStore.");
    if (options.sessionDatabase !== undefined && !isAbsolute(options.sessionDatabase))
      throw new OrvletAcpError(-32602, "sessionDatabase must be an absolute path.");
    const resolved: ResolvedOrvletCommand = options.command
      ? { command: options.command, source: "default" }
      : await resolveOrvletCommand(options.env ?? process.env);
    // A private scratch database (mode 0700 folder) keeps sessions out of Orvlet's data folder.
    const scratch = options.sessionStore ? await mkdtemp(join(tmpdir(), "orvlet-sdk-sessions-")) : undefined;
    let client: OrvletAcpClient;
    try {
      client = new OrvletAcpClient(options, resolved, scratch);
    } catch (error) {
      if (scratch) await rm(scratch, { recursive: true, force: true });
      throw error;
    }
    try {
      const negotiation = {
        ...(options.experimentalApi !== undefined ? { experimentalApi: options.experimentalApi } : {}),
        ...(options.optOutNotifications?.length ? { optOutNotifications: options.optOutNotifications } : {}),
        ...(options.requireMethods?.length ? { requireMethods: options.requireMethods } : {}),
      };
      const initialized = (await client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: options.clientName ?? "orvlet-sdk-node", version: "0.1.0" },
        ...(Object.keys(negotiation).length > 0 ? { _meta: { orvlet: negotiation } } : {}),
      })) as { agentInfo?: { name?: unknown; version?: unknown } } | undefined;
      const info = initialized?.agentInfo;
      client.initializedAgent = {
        ...(typeof info?.name === "string" ? { name: info.name } : {}),
        ...(typeof info?.version === "string" ? { version: info.version } : {}),
      };
      client.serverCaps = parseServerCapabilities(initialized);
      // An older server answers without capabilities and would ignore the options silently: say so.
      if (!client.serverCaps) {
        const missing = options.requireMethods?.[0] ?? (options.experimentalApi ? "experimentalApi" : undefined);
        if (missing) throw new OrvletUnsupportedMethodError(missing, "server_too_old", `The server is too old to negotiate ${missing}; upgrade Orvlet.`);
      }
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  /**
   * A new session in `cwd` (absolute). Profiles restrict the session; they never widen it. In-code
   * skills and agents live for this open session only (specs/sdk-inline-skills.md).
   */
  async newSession(
    input: {
      cwd: string;
      agentProfile?: string;
      permissionProfile?: string;
      mcpServers?: unknown[];
    } & OrvletInlineDefinitions &
      OrvletSessionOptions,
  ): Promise<{ sessionId: string; modeId: string }> {
    const prepared = this.prepareSessionOptions(input);
    const orvlet = {
      ...(input.agentProfile ? { agentProfile: input.agentProfile } : {}),
      ...(input.permissionProfile ? { permissionProfile: input.permissionProfile } : {}),
      ...inlineMeta(input),
      ...prepared.meta,
    };
    const meta = Object.keys(orvlet).length > 0 ? { _meta: { orvlet } } : {};
    let result: { sessionId: string; modes?: { currentModeId?: string } };
    try {
      result = (await this.request("session/new", { cwd: input.cwd, mcpServers: input.mcpServers ?? [], ...meta })) as typeof result;
    } catch (error) {
      prepared.discard();
      throw error;
    }
    prepared.attach(result.sessionId);
    this.sessionFolders.set(result.sessionId, input.cwd);
    return { sessionId: result.sessionId, modeId: result.modes?.currentModeId ?? "build" };
  }

  /**
   * Starts or reattaches a session (specs/sdk-client-capabilities.md, row 2560). A session this
   * client already has open — including one with a turn running — is returned as it is, with its
   * live turn id, so the caller never starts a second runtime under it. A stored session of `cwd`
   * is resumed; a new one is created only when no id was given or the stored session no longer
   * exists.
   */
  async openSession(input: {
    cwd: string;
    sessionId?: string;
    onUpdate?: (update: SessionUpdate) => void;
    definitions?: OrvletInlineDefinitions;
    options?: OrvletSessionOptions;
  }): Promise<{ sessionId: string; reattached: boolean; running: boolean; modeId?: string; turnId?: string }> {
    if (input.sessionId) {
      const openHere = this.sessionFolders.has(input.sessionId);
      const liveTurn = this.activeTurns.get(input.sessionId);
      if (openHere || liveTurn) {
        return {
          sessionId: input.sessionId,
          reattached: true,
          running: Boolean(liveTurn),
          ...(liveTurn?.turnId ? { turnId: liveTurn.turnId } : {}),
        };
      }
      try {
        if (input.onUpdate) {
          await this.loadSession(input.sessionId, input.cwd, input.onUpdate, input.definitions, input.options);
        } else {
          await this.resumeSession(input.sessionId, input.cwd, input.definitions, input.options);
        }
        return { sessionId: input.sessionId, reattached: true, running: false };
      } catch (error) {
        // A session that is simply not there yet becomes a new session; every other refusal is real.
        if (!(error instanceof OrvletAcpError) || error.code !== -32002) throw error;
      }
    }
    const created = await this.newSession({ cwd: input.cwd, ...input.definitions, ...input.options });
    return { sessionId: created.sessionId, reattached: false, running: false, modeId: created.modeId };
  }

  /** A connected client in the capability hub. */
  get capabilityClientName(): string {
    return this.initializedAgent.name ? `orvlet-sdk (${this.initializedAgent.name})` : "orvlet-sdk";
  }

  get capabilityConnected(): boolean {
    return !this.exited;
  }

  /** Registers a handler other parts of the program can request from this connected client. */
  registerCapability(capability: string, handler: ClientCapabilityHandler): () => void {
    return this.capabilityHub.register(this, capability, handler);
  }

  /** Asks the first connected client that registered `capability`; throws when none is connected. */
  requestCapability(capability: string, params: unknown = {}): Promise<unknown> {
    return this.capabilityHub.request(capability, params);
  }

  canServeCapability(capability: string): boolean {
    return this.capabilityHub.canServe(capability);
  }

  /** Checks the per-session options, registers the in-process hooks and returns the request fields. */
  private prepareSessionOptions(input: OrvletSessionOptions): { meta: Record<string, unknown>; attach(sessionId: string): void; discard(): void } {
    const prepared = prepareHooks(input.hooks);
    for (const [id, hook] of prepared.registered) this.hookTable.set(id, hook);
    return {
      meta: {
        ...isolationMeta(input.isolation),
        ...(prepared.declarations.length > 0 ? { hooks: prepared.declarations } : {}),
        ...(input.onHookEvent ? { hookEvents: true } : {}),
        ...(input.deferToolDecisions ? { deferToolDecisions: true } : {}),
        ...taskEventsMeta(input.taskEvents),
      },
      attach: (sessionId) => {
        if (input.onHookEvent) this.hookEventHandlers.set(sessionId, input.onHookEvent);
        if (input.taskEvents) this.taskHandlers.set(sessionId, input.taskEvents);
      },
      discard: () => {
        for (const id of prepared.registered.keys()) this.hookTable.delete(id);
      },
    };
  }

  /** Each MCP server of the session: status, source, capabilities, tools (with policies) and errors (row 1810). */
  async mcpStatus(sessionId: string): Promise<McpControlServer[]> {
    return ((await this.request("_orvlet/mcp/status", { sessionId })) as { servers: McpControlServer[] }).servers;
  }

  /** Adds an MCP server to the running session; its tools are offered from the next turn. */
  async mcpAddServer(sessionId: string, server: OrvletMcpServerInput): Promise<McpControlServer> {
    return ((await this.request("_orvlet/mcp/add", { sessionId, server: mcpServerWire(server) })) as { server: McpControlServer }).server;
  }

  /** Removes a server this session has (not one of Orvlet's own). */
  async mcpRemoveServer(sessionId: string, name: string): Promise<void> {
    await this.request("_orvlet/mcp/remove", { sessionId, name });
  }

  async mcpReconnectServer(sessionId: string, name: string): Promise<McpControlServer> {
    return ((await this.request("_orvlet/mcp/reconnect", { sessionId, name })) as { server: McpControlServer }).server;
  }

  /** Turns a server on or off for this session. */
  async mcpSetServerEnabled(sessionId: string, name: string, enabled: boolean): Promise<McpControlServer> {
    return ((await this.request("_orvlet/mcp/set_enabled", { sessionId, name, enabled })) as { server: McpControlServer }).server;
  }

  /** Sets the request timeout of a server (1,000 to 3,600,000 ms); the server reconnects with it. */
  async mcpSetServerTimeout(sessionId: string, name: string, timeoutMs: number): Promise<McpControlServer> {
    return ((await this.request("_orvlet/mcp/set_timeout", { sessionId, name, timeoutMs })) as { server: McpControlServer }).server;
  }

  /** `ask`: the tool always asks; `deny`: it never runs; `default`: the permission service decides. */
  async mcpSetToolPolicy(sessionId: string, server: string, tool: string, policy: McpToolPolicy): Promise<McpControlServer> {
    return ((await this.request("_orvlet/mcp/set_tool_policy", { sessionId, server, tool, policy })) as { server: McpControlServer }).server;
  }

  /**
   * Calls a server's tool directly. It follows a model call's rules: a project deny rule refuses it,
   * an allow rule runs it, otherwise the approval handler is asked.
   */
  async mcpCallTool(sessionId: string, server: string, tool: string, args: Record<string, unknown> = {}): Promise<McpToolCallResult> {
    return (await this.request("_orvlet/mcp/call_tool", { sessionId, server, tool, arguments: args })) as McpToolCallResult;
  }

  /** Reads a resource of a connected server. */
  async mcpReadResource(sessionId: string, server: string, uri: string): Promise<{ contents: Array<Record<string, unknown>> }> {
    return (await this.request("_orvlet/mcp/read_resource", { sessionId, server, uri })) as { contents: Array<Record<string, unknown>> };
  }

  /** The session's background-task tree now: subagents (at any depth), commands, workflows, watchers (row 1778). */
  async taskTree(sessionId: string): Promise<TaskNode[]> {
    return ((await this.request("_orvlet/session/tasks", { sessionId })) as { tasks: TaskNode[] }).tasks;
  }

  /** Tool calls a hook deferred in this session: pending and decided (row 1828). */
  async deferredToolCalls(sessionId: string): Promise<DeferredToolCall[]> {
    return ((await this.request("_orvlet/session/deferred", { sessionId })) as { calls: DeferredToolCall[] }).calls;
  }

  /**
   * A person's decision for a pending deferred call. It applies once, when the same call (same tool,
   * same input) is made again; resume the run with `prompt(..., { resumeDeferred: true })`.
   */
  async decideDeferredToolCall(sessionId: string, toolCallId: string, decision: { decision: "allow" | "deny"; message?: string }): Promise<DeferredToolCall> {
    return ((await this.request("_orvlet/session/decide_deferred", { sessionId, toolCallId, ...decision })) as { call: DeferredToolCall }).call;
  }

  /** Reopens a stored session of `cwd`; its transcript is replayed as updates to `onUpdate`. */
  async loadSession(
    sessionId: string,
    cwd: string,
    onUpdate?: (update: SessionUpdate) => void,
    definitions?: OrvletInlineDefinitions,
    options?: OrvletSessionOptions,
  ): Promise<void> {
    const prepared = this.prepareSessionOptions(options ?? {});
    const meta = this.openMeta(definitions, prepared.meta);
    try {
      await this.restoreFromStore(sessionId, cwd);
      await this.withUpdates(sessionId, onUpdate, () => this.request("session/load", { sessionId, cwd, mcpServers: [], ...meta }));
    } catch (error) {
      prepared.discard();
      throw error;
    }
    prepared.attach(sessionId);
    this.sessionFolders.set(sessionId, cwd);
  }

  /** Reopens a stored session of `cwd` without replaying its transcript. */
  async resumeSession(sessionId: string, cwd: string, definitions?: OrvletInlineDefinitions, options?: OrvletSessionOptions): Promise<void> {
    const prepared = this.prepareSessionOptions(options ?? {});
    const meta = this.openMeta(definitions, prepared.meta);
    try {
      await this.restoreFromStore(sessionId, cwd);
      await this.request("session/resume", { sessionId, cwd, mcpServers: [], ...meta });
    } catch (error) {
      prepared.discard();
      throw error;
    }
    prepared.attach(sessionId);
    this.sessionFolders.set(sessionId, cwd);
  }

  private openMeta(definitions: OrvletInlineDefinitions | undefined, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const orvlet = { ...inlineMeta(definitions), ...extra };
    return Object.keys(orvlet).length > 0 ? { _meta: { orvlet } } : {};
  }

  /** With a session store, writes its snapshot into the scratch database before opening. */
  private async restoreFromStore(sessionId: string, cwd: string): Promise<void> {
    if (!this.sessionStore) return;
    const snapshot = await this.sessionStore.load(sessionId);
    if (snapshot === null) return;
    if (!isOrvletSessionSnapshot(snapshot) || snapshot.sessionId !== sessionId)
      throw new OrvletAcpError(-32602, "The session store returned an invalid snapshot.");
    await this.request("_orvlet/session/import", { cwd, snapshot });
  }

  /** With a session store, saves the session's snapshot there (after every turn). */
  private async saveToStore(sessionId: string): Promise<void> {
    const cwd = this.sessionFolders.get(sessionId);
    if (!this.sessionStore || !cwd) return;
    const { snapshot } = (await this.request("_orvlet/session/export", { sessionId, cwd })) as { snapshot: unknown };
    if (!isOrvletSessionSnapshot(snapshot)) throw new OrvletAcpError(-32603, "The agent returned an invalid session snapshot.");
    await this.sessionStore.save(snapshot);
  }

  async listSessions(cwd: string): Promise<Array<{ sessionId: string; title?: string; updatedAt?: string }>> {
    return ((await this.request("session/list", { cwd })) as { sessions: Array<{ sessionId: string; title?: string; updatedAt?: string }> }).sessions;
  }

  async setMode(sessionId: string, modeId: "build" | "edit" | "plan"): Promise<void> {
    await this.request("session/set_mode", { sessionId, modeId });
  }

  /** The agent's name and version from `initialize` (row 1910). */
  get agentInfo(): { name?: string; version?: string } {
    return this.initializedAgent;
  }

  /** The agent's version, for example `0.1.0`; undefined when it did not say. */
  get agentVersion(): string | undefined {
    return this.initializedAgent.version;
  }

  /**
   * Runs one turn with text or content blocks and waits for it; `onUpdate` sees each streamed
   * update. `options` sets per-run caps, a structured-output schema and the host's message id
   * (specs/sdk-host-control.md); the result says why the run ended.
   */
  async prompt(
    sessionId: string,
    input: string | readonly PromptContent[],
    onUpdate?: (update: SessionUpdate) => void,
    options?: PromptRunOptions,
  ): Promise<PromptResult> {
    const result = await this.startTurn(sessionId, input, { ...options, ...(onUpdate ? { onUpdate } : {}) }).result();
    return {
      stopReason: result.stopReason,
      text: result.text,
      updates: result.items,
      terminalReason: result.status,
      ...(result.turnId !== undefined ? { turnId: result.turnId } : {}),
      ...(result.usage ? { usage: result.usage } : {}),
      ...(result.timings ? { timings: result.timings } : {}),
      ...(result.partial ? { partial: true as const } : {}),
      ...(result.costCap ? { costCap: result.costCap } : {}),
      ...(result.structuredOutput !== undefined ? { structuredOutput: result.structuredOutput } : {}),
      ...(result.deferredToolCalls ? { deferredToolCalls: result.deferredToolCalls } : {}),
    };
  }

  /**
   * Starts a turn and returns its handle at once: stream only its events, steer it, interrupt it or
   * wait for its result. A client runs the turns of several sessions at the same time; one session
   * runs one turn at a time.
   */
  private rememberEndedTurn(sessionId: string, turnId: string): void {
    const ended = this.endedTurnIds.get(sessionId) ?? new Set<string>();
    ended.add(turnId);
    // Late updates arrive within moments of the turn's end; a short history is enough.
    while (ended.size > 32) ended.delete(ended.values().next().value!);
    this.endedTurnIds.set(sessionId, ended);
  }

  startTurn(
    sessionId: string,
    input: string | readonly PromptContent[],
    options: PromptRunOptions & { onUpdate?: (update: SessionUpdate) => void } = {},
  ): OrvletTurnHandle {
    if (this.activeTurns.has(sessionId)) throw new OrvletAcpError(-32600, "A turn is already running in this session.");
    const record = new TurnRecord(sessionId, (turnId) => this.endedTurnIds.get(sessionId)?.has(turnId) === true);
    this.activeTurns.set(sessionId, record);
    const prompt = typeof input === "string" ? [{ type: "text", text: input }] : input;
    const listener = options.onUpdate
      ? (update: SessionUpdate) => {
          if (update.sessionId === sessionId) options.onUpdate!(update);
        }
      : undefined;
    if (listener) this.listeners.add(listener);
    void (async () => {
      try {
        const raw = await this.request("session/prompt", { sessionId, prompt, _meta: { ...promptTraceMeta(options), orvlet: promptMeta(options) } });
        await this.saveToStore(sessionId);
        const stopReason = String((raw as { stopReason?: unknown } | undefined)?.stopReason ?? "end_turn");
        const summary = readRunSummary(raw);
        const reply = record.items
          .filter((update) => update.sessionUpdate === "agent_message_chunk")
          .map((update) => String((update.content as { text?: unknown } | undefined)?.text ?? ""))
          .join("");
        const { text: finalText, ...rest } = summary ?? ({} as Partial<NonNullable<typeof summary>>);
        record.settle({
          sessionId,
          stopReason,
          status: summary?.terminalReason ?? "completed",
          text: finalText ?? reply,
          items: [...record.items],
          ...(rest.turnId !== undefined ? { turnId: rest.turnId } : record.turnId !== undefined ? { turnId: record.turnId } : {}),
          ...(rest.usage ? { usage: rest.usage } : {}),
          ...(rest.timings ? { timings: rest.timings } : {}),
          ...(rest.partial ? { partial: true as const } : {}),
          ...(rest.costCap ? { costCap: rest.costCap } : {}),
          ...(rest.structuredOutput !== undefined ? { structuredOutput: rest.structuredOutput } : {}),
          ...(rest.messageId !== undefined ? { messageId: rest.messageId } : {}),
          ...(rest.deferredToolCalls ? { deferredToolCalls: rest.deferredToolCalls } : {}),
        });
      } catch (error) {
        record.fail(error);
      } finally {
        if (listener) this.listeners.delete(listener);
        if (this.activeTurns.get(sessionId) === record) this.activeTurns.delete(sessionId);
        if (record.turnId !== undefined) this.rememberEndedTurn(sessionId, record.turnId);
      }
    })();
    return new OrvletTurnHandle(record, this.turnControl);
  }

  /**
   * A second handle on the turn a session is running now: it receives the items the turn already
   * produced, then the live ones, and the same result. Throws when the session runs no turn.
   */
  joinTurn(sessionId: string): OrvletTurnHandle {
    const record = this.activeTurns.get(sessionId);
    if (!record) throw new OrvletAcpError(-32600, "No turn is running in this session to join.");
    return new OrvletTurnHandle(record, this.turnControl);
  }

  /** Context-usage rows with stable ids: `summary` is cheap, `full` adds the item lists (row 1910). */
  contextUsage(sessionId: string, mode: "summary" | "full" = "summary"): Promise<ContextUsageReport> {
    return this.request("_orvlet/session/context_usage", { sessionId, mode }) as Promise<ContextUsageReport>;
  }

  /** Commands, subagents, models and plugin load errors of the session (row 1910). */
  capabilities(sessionId: string): Promise<SessionCapabilities> {
    return this.request("_orvlet/session/capabilities", { sessionId }) as Promise<SessionCapabilities>;
  }

  /** The merged settings the agent would use for a folder, without starting a session or a model (row 1910). */
  effectiveSettings(cwd: string): Promise<EffectiveSettings> {
    return this.request("_orvlet/settings/effective", { cwd }) as Promise<EffectiveSettings>;
  }

  /** What an isolated session actually has: setting layers, tools, skills, MCP servers (row 1902). */
  effectiveConfiguration(sessionId: string): Promise<EffectiveConfiguration> {
    return this.request("_orvlet/session/effective_configuration", { sessionId }) as Promise<EffectiveConfiguration>;
  }

  /** Adds items without starting a turn (specs/acp.md, "Append context without a turn"). */
  async appendContext(sessionId: string, items: readonly AppendContextItem[]) {
    return this.saved(sessionId, await appendContextRequest(this.request.bind(this), sessionId, items));
  }

  listTurns(sessionId: string): Promise<SessionTurn[]> {
    return listTurnsRequest(this.request.bind(this), sessionId);
  }

  /** Forks at an earlier message with a drop guard (specs/acp.md, "Fork at an earlier message"). */
  async forkSession(sessionId: string, input: ForkSessionInput): Promise<ForkSessionResult> {
    const forked = await forkSessionRequest(this.request.bind(this), sessionId, input);
    return this.saved(forked.sessionId, forked, this.sessionFolders.get(sessionId));
  }

  private async saved<T>(id: string, result: T, folder = this.sessionFolders.get(id)): Promise<T> {
    if (folder) this.sessionFolders.set(id, folder);
    if (folder) await this.saveToStore(id);
    return result;
  }

  private async withUpdates<T>(sessionId: string, onUpdate: ((update: SessionUpdate) => void) | undefined, run: () => Promise<T>): Promise<T> {
    if (!onUpdate) return run();
    const listener = (update: SessionUpdate) => {
      if (update.sessionId === sessionId) onUpdate(update);
    };
    this.listeners.add(listener);
    try {
      return await run();
    } finally {
      this.listeners.delete(listener);
    }
  }

  /**
   * Replaces the approval handler. A prewarmed spare (specs/sdk-embedding.md, "Prewarmed agent
   * process") takes its handler when it is claimed; requests already waiting keep the old one.
   */
  setApprovalHandler(handler: ApprovalHandler | undefined): void {
    this.approvalHandler = handler ?? denyAll;
  }

  /**
   * A spare must not keep the host program alive: its pipes and process are unreferenced until it
   * is claimed (`false` references them again).
   */
  holdAsSpare(spare: boolean): void {
    const streams = [this.child.stdin, this.child.stdout, this.child.stderr].filter(Boolean) as Array<{ unref?(): void; ref?(): void }>;
    if (spare) {
      this.child.unref();
      for (const stream of streams) stream.unref?.();
    } else {
      this.child.ref();
      for (const stream of streams) stream.ref?.();
    }
  }

  /** Ends the agent's process group at once and synchronously (process exit handlers cannot await). */
  killNow(): void {
    if (this.exited) return;
    this.stoppedError ??= new OrvletAcpError(-32603, "The SDK connection is closed.");
    try {
      if (this.watchdog && this.child.pid) process.kill(-this.child.pid, "SIGTERM");
      else this.child.kill();
    } catch {
      // Already gone.
    }
  }

  /** Whether the agent process has ended. */
  get hasExited(): boolean {
    return this.exited;
  }

  /** Process id of the agent (it is also the id of its process group). */
  get pid(): number | undefined {
    return this.child.pid;
  }

  /** What the server offered at `initialize`; undefined for a server without the `_orvlet` extensions. */
  get serverCapabilities(): OrvletServerCapabilities | undefined {
    return this.serverCaps;
  }

  /** Can this connection call the method now? Experimental methods need `experimentalApi: true`. */
  supports(method: string): boolean {
    return this.serverCaps?.methods.includes(method) ?? false;
  }

  /** Calls an `_orvlet/...` method after checking the server's capabilities. */
  private async extension(method: string, params: unknown): Promise<unknown> {
    const capabilities = this.serverCaps;
    if (!capabilities) throw new OrvletUnsupportedMethodError(method, "server_too_old", `The server does not offer ${method}: it is too old to negotiate capabilities.`);
    if (!capabilities.methods.includes(method)) {
      throw capabilities.experimentalMethods.includes(method)
        ? new OrvletUnsupportedMethodError(method, "experimental_opt_in_required", `${method} is experimental: start the client with experimentalApi: true.`)
        : new OrvletUnsupportedMethodError(method, "unsupported_method");
    }
    return this.request(method, params);
  }

  /** Listens to a server notification such as `_orvlet/fs/changed` or `_orvlet/command/output`; returns the remover. */
  onNotification(method: string, listener: (params: unknown) => void): () => void {
    const set = this.notificationListeners.get(method) ?? new Set();
    set.add(listener);
    this.notificationListeners.set(method, set);
    return () => void set.delete(listener);
  }

  cancel(sessionId: string): void {
    this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
  }

  /** Ends the agent process (its sessions are closed and stored). */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stoppedError ??= new OrvletAcpError(-32603, "The SDK connection is closed.");
    this.rejectPending(this.stoppedError);
    this.closing = this.closeProcess();
    return this.closing;
  }

  private rejectPending(error: OrvletAcpError): void {
    for (const controller of this.pendingHookCalls.values()) controller.abort();
    this.pendingHookCalls.clear();
    for (const controller of this.pendingPermissions.values()) controller.abort();
    this.pendingPermissions.clear();
    for (const waiter of this.waiting.values()) waiter.reject(error);
    this.waiting.clear();
  }

  private async closeProcess(): Promise<void> {
    try {
      await this.endProcess();
    } finally {
      if (this.scratchDirectory) await rm(this.scratchDirectory, { recursive: true, force: true });
    }
  }

  private async endProcess(): Promise<void> {
    if (this.exited) return;
    const exited = new Promise((resolve) => this.child.once("exit", resolve));
    this.child.stdin!.end();
    const timer = setTimeout(() => {
      try {
        if (this.watchdog && this.child.pid) process.kill(-this.child.pid, "SIGTERM");
        else this.child.kill();
      } catch {
        // Already gone.
      }
    }, 15_000);
    await exited;
    clearTimeout(timer);
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.stoppedError) return Promise.reject(this.stoppedError);
    if (this.exited) return Promise.reject(new OrvletAcpError(-32603, "The agent process ended."));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private write(message: unknown): void {
    if (!this.exited && !this.stoppedError) this.child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  private receive(chunk: string): void {
    if (this.stoppedError) return;
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message: AcpMessage;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isAcpMessage(parsed) || (parsed.method === "session/request_permission" &&
            parsed.id !== undefined && this.pendingPermissions.has(parsed.id))) {
          throw new Error("Invalid envelope");
        }
        message = parsed;
      } catch {
        this.buffer = "";
        this.stoppedError = new OrvletAcpError(-32600, "The agent sent an invalid ACP message.");
        void this.close();
        return;
      }
      if (message.method === "session/update") {
        const update = { ...message.params.update, sessionId: message.params.sessionId } as SessionUpdate;
        this.activeTurns.get(update.sessionId)?.accept(update);
        for (const listener of this.listeners) listener(update);
      } else if (message.method === "_orvlet/turn/started") {
        const sessionId = message.params?.sessionId;
        const turnId = message.params?.turnId;
        if (typeof sessionId === "string" && typeof turnId === "string") this.activeTurns.get(sessionId)?.learn(turnId);
      } else if (message.method === "$/cancel_request") {
        const requestId = message.params?.requestId;
        if (typeof requestId === "number" || typeof requestId === "string") {
          this.pendingPermissions.get(requestId)?.abort();
          this.pendingHookCalls.get(requestId)?.abort();
        }
      } else if (message.method === "_orvlet/hook/invoke" && message.id !== undefined) {
        void this.handleHookInvoke(message.id, message.params);
      } else if (message.method === "_orvlet/tasks/snapshot" || message.method === "_orvlet/tasks/event" || message.method === "_orvlet/tasks/text") {
        const sessionId = message.params?.sessionId;
        const handlers = typeof sessionId === "string" ? this.taskHandlers.get(sessionId) : undefined;
        if (handlers) {
          if (message.method === "_orvlet/tasks/snapshot") handlers.onSnapshot?.(message.params as TaskSnapshot);
          else if (message.method === "_orvlet/tasks/event") handlers.onEvent?.(message.params as TaskEvent);
          else handlers.onText?.(message.params as TaskTextChunk);
        }
      } else if (message.method === "_orvlet/hook/event") {
        const sessionId = message.params?.sessionId;
        if (typeof sessionId === "string") this.hookEventHandlers.get(sessionId)?.(message.params as OrvletHookRunEvent);
      } else if (message.method === "session/request_permission" && message.id !== undefined) {
        void this.handlePermissionRequest(message.id, message.params);
      } else if (message.method && message.id === undefined) {
        for (const listener of this.notificationListeners.get(message.method) ?? []) listener(message.params);
      } else if (message.method && message.id !== undefined) {
        this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Not supported: ${message.method}` } });
      } else if (typeof message.id === "number") {
        const waiter = this.waiting.get(message.id);
        if (!waiter) continue;
        this.waiting.delete(message.id);
        if (message.error) waiter.reject(errorFromResponse(message.error));
        else waiter.resolve(message.result);
      }
    }
  }

  /** Runs a hook of this program for the agent and sends its answer back (row 1758). */
  private async handleHookInvoke(id: number | string, params: any): Promise<void> {
    const hook = typeof params?.hookId === "string" ? this.hookTable.get(params.hookId) : undefined;
    if (!hook || typeof params?.sessionId !== "string") {
      this.write({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown hook." } });
      return;
    }
    const controller = new AbortController();
    this.pendingHookCalls.set(id, controller);
    try {
      const input = { ...(params.input && typeof params.input === "object" ? params.input : {}), hookEventName: hook.event, sessionId: params.sessionId } as OrvletHookInput;
      const output = await hook.registration.callback(input, { hookId: hook.id, sessionId: params.sessionId, signal: controller.signal });
      if (controller.signal.aborted) return;
      this.write({ jsonrpc: "2.0", id, result: { output: output ?? null } });
    } catch (error) {
      if (controller.signal.aborted) return;
      this.write({ jsonrpc: "2.0", id, error: { code: -32603, message: error instanceof Error && error.message ? error.message : "The hook failed." } });
    } finally {
      this.pendingHookCalls.delete(id);
    }
  }

  /**
   * Answers a request the handler deferred (returned {@link DEFER_PERMISSION}), matched by its
   * request id. Returns false when no such request is waiting (answered, withdrawn or unknown).
   */
  respondToPermission(requestId: string, answer: Exclude<ApprovalAnswer, typeof DEFER_PERMISSION>): boolean {
    const resolve = this.deferredPermissions.get(requestId);
    if (!resolve) return false;
    this.deferredPermissions.delete(requestId);
    resolve(answer);
    return true;
  }

  private async handlePermissionRequest(id: number | string, params: any): Promise<void> {
    const controller = new AbortController();
    this.pendingPermissions.set(id, controller);
    const meta = params?._meta?.["orvlet/permission"];
    const facts = meta && typeof meta === "object" ? (meta as Record<string, any>) : {};
    const options: PermissionOption[] = Array.isArray(params.options) ? params.options : [];
    const requestId = typeof facts.requestId === "string" && facts.requestId ? facts.requestId : String(id);
    const subagent = facts.subagent && typeof facts.subagent === "object" ? facts.subagent : undefined;
    const request: PermissionRequest = {
      sessionId: String(params.sessionId),
      requestId,
      toolCallId: String(params.toolCall?.toolCallId ?? ""),
      title: String(params.toolCall?.title ?? ""),
      ...(params.toolCall?.kind ? { kind: String(params.toolCall.kind) } : {}),
      ...(typeof facts.toolName === "string" ? { toolName: facts.toolName } : {}),
      ...(params.toolCall?.rawInput !== undefined ? { rawInput: params.toolCall.rawInput, input: params.toolCall.rawInput } : {}),
      ...(typeof facts.reason === "string" ? { reason: facts.reason } : {}),
      ...(subagent && typeof subagent.agentId === "string"
        ? {
            subagent: {
              agentId: subagent.agentId,
              agentType: String(subagent.agentType ?? ""),
              ...(typeof subagent.description === "string" ? { description: subagent.description } : {}),
              childSessionId: String(subagent.childSessionId ?? ""),
            },
          }
        : {}),
      ...(typeof facts.mcpServer === "string" ? { mcpServer: facts.mcpServer } : {}),
      suggestedRules: Array.isArray(facts.suggestedRules) ? facts.suggestedRules : [],
      hints: {
        declineByDefault: facts.hints?.declineByDefault === true,
        allowAlways: facts.hints ? facts.hints.allowAlways === true : options.some((option) => option.kind === "allow_always"),
        editableInput: facts.hints?.editableInput === true,
      },
      options,
      signal: controller.signal,
    };
    let chosen: Exclude<ApprovalAnswer, typeof DEFER_PERMISSION> = null;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<null>((resolve) => {
      onAbort = () => resolve(null);
      controller.signal.addEventListener("abort", onAbort, { once: true });
      if (controller.signal.aborted) onAbort();
    });
    try {
      const first = await Promise.race([this.approvalHandler(request), aborted]);
      if (first === DEFER_PERMISSION) {
        // Out of band: wait for respondToPermission, the agent withdrawing the request, or close.
        const later = new Promise<Exclude<ApprovalAnswer, typeof DEFER_PERMISSION>>((resolve) => {
          this.deferredPermissions.set(requestId, resolve);
        });
        chosen = await Promise.race([later, aborted]);
      } else {
        chosen = first as Exclude<ApprovalAnswer, typeof DEFER_PERMISSION>;
      }
    } catch {
      chosen = null;
    } finally {
      this.deferredPermissions.delete(requestId);
    }
    try {
      if (controller.signal.aborted) return;
      this.write({ jsonrpc: "2.0", id, result: permissionResult(chosen, options) });
    } finally {
      if (onAbort) controller.signal.removeEventListener("abort", onAbort);
      if (this.pendingPermissions.get(id) === controller) this.pendingPermissions.delete(id);
    }
  }
}


/** Maps a JSON-RPC error response to an SDK error; "method not offered" answers become `OrvletUnsupportedMethodError`. */
function errorFromResponse(error: { code: number; message: string; data?: unknown }): OrvletAcpError {
  const data = error.data as { reason?: unknown; method?: unknown } | undefined;
  if (error.code === -32601 && typeof data?.method === "string" && (data.reason === "unsupported_method" || data.reason === "experimental_opt_in_required"))
    return new OrvletUnsupportedMethodError(data.method, data.reason, error.message);
  return new OrvletAcpError(error.code, error.message, error.data);
}
