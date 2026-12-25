/* eslint-disable max-lines -- One running agent's process + ACP protocol state machine; the setup buffer and session fencing belong to the same connection owner. */
// One running external agent: its process and the ACP client protocol (specs/external-agents.md,
// "Protocol (client side)"). No file system capability; terminals only with a host (row 3099).
import type {
  ExternalAgentCommandInfo,
  ExternalAgentOption,
  ExternalAgentPermissionAnswer,
  ExternalAgentPromptBlock,
  ExternalAgentRollbackTarget,
  ExternalAgentSessionBranch,
  ExternalAgentToolCallState,
  ExternalAgentTurnHandlers,
  ExternalAgentTurnResult,
} from "@orvlet/contracts";
import {
  ExternalAgentProcess,
  type ExternalAgentExit,
  type ExternalAgentTransport,
  type ExternalAgentTransportFactory,
} from "./agent-process.js";
import {
  ACP_PROTOCOL_VERSION,
  ACP_SUPPORTED_VERSIONS,
  agentCapabilitiesOf,
  asRecord,
  mergeToolCall,
  permissionOptionsOf,
  promptUsageOf,
  selectPermissionOption,
  stopReasonOf,
  type AcpAgentCapabilities,
} from "./acp-wire.js";
import { ExternalAgentError } from "./errors.js";
import { withApprovalPolicy, type ExternalAgentApprovalPolicy } from "./approval-policy.js";
import { AcpTerminalRouter, type AcpTerminalOptions } from "./acp-terminal.js";
import { answerAgentElicitation } from "./acp-elicitation.js";
import { ASK_USER_QUESTION_METHODS, askUserQuestionAsElicitation, askUserQuestionResponse, parseAskUserQuestion } from "./acp-ask-user-question.js";
import { mapAcpV135SubagentUpdate, mapSessionUpdate } from "./acp-update-mapper.js";
import { raceCancel, waitForCancelledPrompt } from "./race-cancel.js";
import { requestAuthenticate, requestAuthLogout } from "./acp-sign-in.js";
import {
  acpV135PlanEntriesToExternal,
  buildAcpV135AdditionalDirectoriesRequest,
  parseAcpV135AdditionalDirectoryEntries,
  parseAcpV135PlanUpdateNotification,
  parseAcpV135SubagentRecord,
  type AcpAdditionalDirectoryInput,
} from "./acp-v135.js";
import type { AcpAdditionalDirectoriesRequest } from "@orvlet/shared/dec2026-acp-v135";
import { AcpSessionState } from "./acp-session-state.js";
import { requestSessionCompact, type AcpCompactOutcome } from "./acp-compact.js";
import { executeAcpRewind } from "./antigravity-acp-helpers.js";
import { translateAgentError } from "./acp-connection-errors.js";
import {
  type JsonRpcId,
  JsonRpcClosedError,
  JsonRpcPeer,
  JsonRpcResponseError,
} from "./json-rpc-peer.js";

export const INITIALIZE_TIMEOUT_MS = 30_000;
const SESSION_SETUP_TIMEOUT_MS = 120_000;
export const CANCEL_GRACE_MS = 10_000;
/** An agent cannot make Orvlet hold unbounded setup state before its session id is known. */
export const MAX_SESSION_SETUP_UPDATES = 256;
const SESSION_STATE_UPDATE_KINDS = new Set([
  "available_commands_update",
  "config_option_update",
  "current_mode_update",
]);

export interface ExternalAgentLogger {
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
}

/** One stdio MCP server passed to `session/new` (ACP `McpServer.stdio`). */
export interface AcpMcpServer {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

export interface AcpConnectionStartOptions {
  agentId: string;
  title: string;
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  installHint: string;
  clientVersion: string;
  /** Advertise elicitation only when the runtime installs its explicit-user-answer handler. */
  elicitation?: boolean;
  logger?: ExternalAgentLogger;
  /** Called once when the process has exited (crash, stop or normal exit). */
  onExit?: (exit: ExternalAgentExit) => void;
  initializeTimeoutMs?: number;
  cancelGraceMs?: number;
  /** Stop while the agent starts: the process is stopped and `start` rejects. */
  signal?: AbortSignal;
  /** How the agent is reached; default: its own child process. */
  transport?: ExternalAgentTransportFactory;
  /**
   * Client terminals (row 3099): when present the agent is told it may run commands through Orvlet.
   * `approve` is wired to the user's approval at call time; absent, `terminal` stays false.
   */
  terminal?: Omit<AcpTerminalOptions, "approve" | "signal">;
  /** Opt-in mode-aware approvals (row 3098); absent or disabled: every request asks the user. */
  approvalPolicy?: () => ExternalAgentApprovalPolicy | undefined;
  /** Scoped Orvlet MCP servers (row 3100); absent or empty: the agent is told it has none. */
  mcpServers?: readonly AcpMcpServer[];
  /** Validated additional workspace directories (ACP v1.35, row 3455); forwarded only when the agent advertises support. */
  additionalDirectories?: readonly AcpAdditionalDirectoryInput[];
}

interface ActivePrompt {
  sessionId: string;
  handlers: ExternalAgentTurnHandlers;
  /** Aborted on cancel/close so a pending permission prompt resolves as cancelled. */
  controller: AbortController;
}

export class AcpAgentConnection {
  private readonly process: ExternalAgentTransport;
  private readonly peer: JsonRpcPeer;
  private readonly toolCalls = new Map<string, ExternalAgentToolCallState>();
  private active: ActivePrompt | undefined;
  /** Session whose replayed history (session/load) is being ignored. */
  private replayingSessionId: string | undefined;
  /** The ACP session currently open on this connection; other sessions' notifications are ignored. */
  private openSessionId: string | undefined;
  /** Monotonic revision fence for ACP v1.35 `session/plan_update` notifications on the open session. */
  private lastPlanRevision = -1;
  /**
   * State notifications received while `session/new` or `session/load` is in flight. ACP agents may
   * announce commands before the result supplies the session id; only the returned session's
   * entries are applied (row 3096).
   */
  private setupUpdates: Array<{ sessionId: string; update: Record<string, unknown> }> | undefined;
  private capabilitiesValue: AcpAgentCapabilities | undefined;
  private closed = false;
  /** A fresh process-local generation; a replacement connection cannot inherit response addresses. */
  private readonly connectionId = crypto.randomUUID();
  private readonly openElicitations = new Set<string>();
  private readonly elicitationRequestIds = new Set<JsonRpcId>();
  /** Options and commands of the open session, kept current by the agent's own updates. */
  private readonly sessionState: AcpSessionState;
  private readonly terminalRouter: AcpTerminalRouter | undefined;

  private constructor(private readonly options: AcpConnectionStartOptions) {
    this.sessionState = new AcpSessionState(options.title);
    this.terminalRouter = options.terminal ? new AcpTerminalRouter(options.terminal) : undefined;
    this.peer = new JsonRpcPeer((line) => this.process.write(line), {
      onRequest: (method, params, id) => this.onAgentRequest(method, params, id),
      onNotification: (method, params) => this.onAgentNotification(method, params),
      onInvalidLine: (length) =>
        options.logger?.warn("External agent sent an invalid line", { agentId: options.agentId, length }),
    });
    this.process = (options.transport ?? ((processOptions) => new ExternalAgentProcess(processOptions)))({
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      onStdout: (chunk) => this.peer.receive(chunk),
      onExit: (exit) => this.onProcessExit(exit),
    });
  }

  /** Starts the agent and runs `initialize`. Throws an ExternalAgentError. */
  static async start(options: AcpConnectionStartOptions): Promise<AcpAgentConnection> {
    const connection = new AcpAgentConnection(options);
    options.logger?.info("External agent started", {
      agentId: options.agentId,
      pid: connection.process.pid,
    });
    const onAbort = () => void connection.close();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    try {
      const result = await connection.peer.request(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: Boolean(options.terminal),
            // Both modes are implemented in onAgentRequest; an agent may only ask an advertised mode.
            ...(options.elicitation ? { elicitation: { form: {}, url: {} } } : {}),
          },
          clientInfo: { name: "orvlet", title: "Orvlet", version: options.clientVersion },
        },
        { timeoutMs: options.initializeTimeoutMs ?? INITIALIZE_TIMEOUT_MS },
      );
      const capabilities = agentCapabilitiesOf(result);
      if (!(ACP_SUPPORTED_VERSIONS as readonly number[]).includes(capabilities.protocolVersion)) {
        throw new ExternalAgentError(
          "protocol",
          `${options.title} speaks ACP version ${capabilities.protocolVersion}; Orvlet supports versions ${ACP_SUPPORTED_VERSIONS.join(" and ")}.`,
        );
      }
      connection.capabilitiesValue = capabilities;
      return connection;
    } catch (error) {
      const translated = await connection.translateError(error, "initialize");
      await connection.close();
      throw translated;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  get capabilities(): AcpAgentCapabilities {
    const reported = this.capabilitiesValue ?? { kiro: false, steer: false, kiroCompact: false, authMethods: [], canLogout: false, supportsAdditionalDirectories: false, acpV135Elicitation: false, canListSessions: false, canForkSession: false, canRewindSession: false, supportsNativeGoals: false, autoReviewSupported: false, loadSession: false, image: false, protocolVersion: ACP_PROTOCOL_VERSION };
    return { ...reported, kiro: this.options.agentId === "kiro" || reported.kiro };
  }

  async authenticate(methodId: string, signal: AbortSignal): Promise<void> {
    try {
      await requestAuthenticate(this.peer, this.options.title, this.capabilities.authMethods, methodId, signal);
    } catch (error) {
      if (error instanceof ExternalAgentError) throw error;
      throw await this.translateError(error, "authenticate");
    }
  }

  async logout(methodId: string, signal: AbortSignal, options?: { revokeRemoteSession?: boolean }): Promise<void> {
    try {
      await requestAuthLogout(
        this.peer,
        this.options.title,
        this.capabilities,
        { methodId, ...(options?.revokeRemoteSession !== undefined ? { revokeRemoteSession: options.revokeRemoteSession } : {}) },
        signal,
      );
    } catch (error) {
      if (error instanceof ExternalAgentError) throw error;
      throw await this.translateError(error, this.capabilities.logoutMethod ?? "auth/logout");
    }
  }

  /** A one-off agent request with the usual error translation (session/list, session/fork). */
  async request(method: string, params: unknown): Promise<unknown> {
    try {
      return await this.peer.request(method, params, { timeoutMs: SESSION_SETUP_TIMEOUT_MS });
    } catch (error) {
      throw await this.translateError(error, method);
    }
  }

  get isAlive(): boolean {
    return !this.closed && !this.process.hasExited && !this.peer.isClosed;
  }

  get pid(): number | undefined {
    return this.process.pid;
  }

  async newSession(cwd: string, sessionMeta?: Record<string, unknown>): Promise<string> {
    const additionalDirectories = this.validatedInitialAdditionalDirectories();
    this.beginSessionSetup();
    try {
      const result = await this.peer.request(
        "session/new",
        {
          cwd,
          mcpServers: this.options.mcpServers ?? [],
          ...(additionalDirectories ? { additionalDirectories } : {}),
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        },
        { timeoutMs: SESSION_SETUP_TIMEOUT_MS },
      );
      const sessionId = asRecord(result).sessionId;
      if (typeof sessionId !== "string" || !sessionId) {
        throw new ExternalAgentError("protocol", `${this.options.title} did not return a session id.`);
      }
      this.finishSessionSetup(sessionId, result);
      return sessionId;
    } catch (error) {
      this.openSessionId = undefined;
      throw await this.translateError(error, "session/new");
    } finally {
      this.setupUpdates = undefined;
    }
  }

  /** Loads a stored ACP session; the history the agent replays is ignored. */
  async loadSession(sessionId: string, cwd: string, handlers?: ExternalAgentTurnHandlers, signal?: AbortSignal): Promise<void> {
    if (this.active) throw new ExternalAgentError("protocol", "A prompt is already running for this task.");
    const additionalDirectories = this.validatedSessionAdditionalDirectories(sessionId);
    const active = handlers ? { sessionId, handlers: withApprovalPolicy(handlers, this.options.approvalPolicy, this.options.title), controller: new AbortController() } : undefined;
    const onAbort = () => active?.controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    this.active = active;
    this.replayingSessionId = sessionId;
    this.beginSessionSetup();
    try {
      const result = await this.peer.request(
        "session/load",
        {
          sessionId,
          cwd,
          mcpServers: this.options.mcpServers ?? [],
          ...(additionalDirectories ? { additionalDirectories } : {}),
        },
        { timeoutMs: SESSION_SETUP_TIMEOUT_MS },
      );
      this.finishSessionSetup(sessionId, result);
    } catch (error) {
      this.openSessionId = undefined;
      throw await this.translateError(error, "session/load");
    } finally {
      this.replayingSessionId = undefined;
      this.setupUpdates = undefined;
      signal?.removeEventListener("abort", onAbort);
      active?.controller.abort();
      if (this.active === active) this.active = undefined;
    }
  }

  /** Updates additional workspace directories on an open ACP session when the agent advertised v1.35 support. */
  async setAdditionalDirectories(
    sessionId: string,
    directories: readonly AcpAdditionalDirectoryInput[],
  ): Promise<AcpAdditionalDirectoriesRequest> {
    if (!this.capabilities.supportsAdditionalDirectories) {
      throw new ExternalAgentError("protocol", `${this.options.title} does not support additional workspace directories.`);
    }
    if (this.active) {
      throw new ExternalAgentError("protocol", "Stop the running turn before changing additional workspace directories.");
    }
    if (!this.openSessionId || sessionId !== this.openSessionId) {
      throw new ExternalAgentError("protocol", "Additional workspace directories must target the open ACP session.");
    }
    let validated: AcpAdditionalDirectoriesRequest;
    try {
      validated = buildAcpV135AdditionalDirectoriesRequest(sessionId, directories);
    } catch (error) {
      throw new ExternalAgentError("protocol", error instanceof Error ? error.message : "Invalid additional workspace directories.");
    }
    await this.request("session/set_additional_directories", validated);
    return validated;
  }

  private validatedInitialAdditionalDirectories(): AcpAdditionalDirectoriesRequest["additionalDirectories"] | undefined {
    if (!this.capabilities.supportsAdditionalDirectories || !this.options.additionalDirectories?.length) return undefined;
    try {
      return parseAcpV135AdditionalDirectoryEntries(this.options.additionalDirectories);
    } catch (error) {
      throw new ExternalAgentError("protocol", error instanceof Error ? error.message : "Invalid additional workspace directories.");
    }
  }

  private validatedSessionAdditionalDirectories(
    sessionId: string,
  ): AcpAdditionalDirectoriesRequest["additionalDirectories"] | undefined {
    if (!this.capabilities.supportsAdditionalDirectories || !this.options.additionalDirectories?.length) return undefined;
    try {
      return buildAcpV135AdditionalDirectoriesRequest(sessionId, this.options.additionalDirectories).additionalDirectories;
    } catch (error) {
      throw new ExternalAgentError("protocol", error instanceof Error ? error.message : "Invalid additional workspace directories.");
    }
  }

  /** Runs one prompt. Resolves with the stop reason; throws an ExternalAgentError on failure. */
  async prompt(input: {
    sessionId: string;
    prompt: ExternalAgentPromptBlock[];
    handlers: ExternalAgentTurnHandlers;
    signal: AbortSignal;
  }): Promise<ExternalAgentTurnResult> {
    if (input.prompt.some((block) => block.type === "image") && !this.capabilities.image) {
      throw new ExternalAgentError("unsupported_input", `${this.options.title} does not accept images.`);
    }
    if (this.active) throw new ExternalAgentError("protocol", "A prompt is already running for this task.");
    const active: ActivePrompt = {
      sessionId: input.sessionId,
      handlers: withApprovalPolicy(input.handlers, this.options.approvalPolicy, this.options.title),
      controller: new AbortController(),
    };
    this.active = active;
    const request = this.peer.request("session/prompt", {
      sessionId: input.sessionId,
      prompt: input.prompt,
    });
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      active.controller.abort();
      this.peer.notify("session/cancel", { sessionId: input.sessionId });
    };
    if (input.signal.aborted) onAbort();
    else input.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const result = cancelled ? await this.awaitAfterCancel(request) : await raceCancel(request, input.signal, () => this.awaitAfterCancel(request));
      if (cancelled) return { stopReason: "cancelled" };
      const usage = promptUsageOf(result);
      return { stopReason: stopReasonOf(result), ...(usage ? { usage } : {}) };
    } catch (error) {
      if (cancelled) return { stopReason: "cancelled" };
      throw await this.translateError(error, "session/prompt");
    } finally {
      input.signal.removeEventListener("abort", onAbort);
      active.controller.abort();
      if (this.active === active) this.active = undefined;
    }
  }

  /** After `session/cancel`: wait for the prompt to return, then stop the process. */
  private awaitAfterCancel(request: Promise<unknown>): Promise<unknown> {
    return waitForCancelledPrompt(request, this.options.cancelGraceMs ?? CANCEL_GRACE_MS, async () => {
      this.options.logger?.warn("External agent did not end a cancelled prompt; stopping it", { agentId: this.options.agentId });
      await this.close();
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.openSessionId = undefined;
    this.lastPlanRevision = -1;
    this.setupUpdates = undefined;
    // A kept agent outlives this connection: its running turn is cancelled, not left running.
    if (this.active) {
      try {
        this.peer.notify("session/cancel", { sessionId: this.active.sessionId });
      } catch {
        // The agent's input is closed already.
      }
    }
    this.active?.controller.abort();
    this.terminalRouter?.dispose();
    this.peer.close(new JsonRpcClosedError("The agent was stopped."));
    await this.process.stop();
  }

  private onProcessExit(exit: ExternalAgentExit): void {
    this.options.logger?.info("External agent exited", {
      agentId: this.options.agentId,
      code: exit.code,
      signal: exit.signal,
      spawnErrorCode: exit.spawnErrorCode,
    });
    this.active?.controller.abort();
    this.peer.close(new JsonRpcClosedError("The agent exited."));
    try {
      this.options.onExit?.(exit);
    } catch (error) {
      // An exit observer must never take the runtime down with the agent.
      this.options.logger?.warn("External agent exit handler failed", {
        agentId: this.options.agentId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async translateError(error: unknown, method: string): Promise<ExternalAgentError> {
    return translateAgentError({
      error,
      method,
      title: this.options.title,
      installHint: this.options.installHint,
      process: this.process,
      closed: this.closed,
    });
  }

  private async onAgentRequest(method: string, params: unknown, id: JsonRpcId): Promise<unknown> {
    if (method.startsWith("terminal/") && this.terminalRouter) return this.terminalRouter.route(method, params, this.active);
    if (method === "elicitation/create") {
      if (!this.options.elicitation) throw new JsonRpcResponseError(-32602, "Elicitation was not advertised by this client.");
      if (this.elicitationRequestIds.has(id) || this.elicitationRequestIds.size >= 2048) {
        throw new JsonRpcResponseError(-32602, "Duplicate or excessive elicitation request ID.");
      }
      this.elicitationRequestIds.add(id);
      return this.onElicitationRequest(params, id);
    }
    if (ASK_USER_QUESTION_METHODS.has(method) && this.options.elicitation) {
      // Grok's question extension (row 3105): the same admission as a standard form.
      if (this.elicitationRequestIds.has(id) || this.elicitationRequestIds.size >= 2048) {
        throw new JsonRpcResponseError(-32602, "Duplicate or excessive question request ID.");
      }
      const question = parseAskUserQuestion(params);
      this.elicitationRequestIds.add(id);
      return askUserQuestionResponse(question, await this.onElicitationRequest(askUserQuestionAsElicitation(question), id, "askUserQuestion"));
    }
    if (method !== "session/request_permission") {
      throw new JsonRpcResponseError(-32601, `Method not found: ${method}`);
    }
    const record = asRecord(params);
    const active = this.active;
    if (!active || record.sessionId !== active.sessionId || active.controller.signal.aborted) {
      return { outcome: { outcome: "cancelled" } };
    }
    const merged = mergeToolCall(this.toolCalls.get(String(asRecord(record.toolCall).toolCallId)), record.toolCall);
    if (!merged) return { outcome: { outcome: "cancelled" } };
    this.toolCalls.set(merged.id, merged);
    const options = permissionOptionsOf(params);
    let answer: ExternalAgentPermissionAnswer;
    try {
      answer = await active.handlers.requestPermission(
        {
          toolCall: merged,
          hasAllowOnce: options.some((option) => option.kind === "allow_once"),
          hasAllowAlways: options.some((option) => option.kind === "allow_always"),
        },
        active.controller.signal,
      );
    } catch {
      answer = "cancelled";
    }
    if (answer === "cancelled" || active.controller.signal.aborted) return { outcome: { outcome: "cancelled" } };
    const selected = selectPermissionOption(options, answer);
    return selected
      ? { outcome: { outcome: "selected", optionId: selected.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }

  /**
   * ACP v1 `elicitation/create` (specs/external-agents.md, row 3105). The request belongs to the
   * running prompt's session; a request for another session, an unadvertised mode or a missing
   * payload is `-32602`. An unanswered request stays pending in the runtime interaction registry.
   */
  private onElicitationRequest(params: unknown, rpcId: JsonRpcId, presentation?: "askUserQuestion"): Promise<Record<string, unknown>> {
    const active = this.active;
    const resumeDeadline = this.replayingSessionId ? this.peer.pauseRequestTimeout("session/load") : () => undefined;
    return answerAgentElicitation({
      params,
      ...(presentation ? { presentation } : {}),
      requesterLabel: this.options.title,
      includeV135Envelope: this.capabilities.acpV135Elicitation,
      correlation: { connectionId: this.connectionId, rpcId },
      open: this.openElicitations,
      active: active
        ? {
            sessionId: active.sessionId,
            signal: active.controller.signal,
            requestElicitation: active.handlers.requestElicitation,
          }
        : undefined,
    }).finally(resumeDeadline);
  }

  private onAgentNotification(method: string, params: unknown): void {
    if (method === "elicitation/complete") {
      // Completion is the agent's out-of-band flow, never the user's answer. Unknown and repeated
      // ids are ignored; Orvlet never holds a prompt open waiting for it.
      return;
    }
    if (method === "session/plan_update") {
      this.onPlanUpdateNotification(params);
      return;
    }
    if (method === "session/subagent_update") {
      this.onSubagentUpdateNotification(params);
      return;
    }
    if (method !== "session/update") return;
    const record = asRecord(params);
    const update = asRecord(record.update);
    const sessionId = typeof record.sessionId === "string" ? record.sessionId : undefined;
    // Setup may announce commands or options before the response supplies the new session id.
    // Buffer only state updates; every other update has no owner yet and is dropped.
    if (this.setupUpdates) {
      if (
        sessionId &&
        SESSION_STATE_UPDATE_KINDS.has(String(update.sessionUpdate)) &&
        this.setupUpdates.length < MAX_SESSION_SETUP_UPDATES
      ) {
        this.setupUpdates.push({ sessionId, update });
      }
      return;
    }
    // A different session on this process is not this task's session. Replayed `session/load`
    // history is ignored too; only the setup buffer above may seed state.
    if (!sessionId || sessionId !== this.openSessionId) return;
    if (this.replayingSessionId) return;
    // Option and command updates can arrive between turns, so they do not need a running prompt.
    if (this.sessionState.onUpdate(update)) return;
    const active = this.active;
    if (!active || sessionId !== active.sessionId) return;
    // Once a session accepts versioned `session/plan_update`, ignore redundant legacy `plan`
    // updates so dual-emitting peers do not duplicate rows or overwrite failed/skipped statuses.
    if (update.sessionUpdate === "plan" && this.lastPlanRevision >= 0) return;
    mapSessionUpdate(update, this.toolCalls, active.handlers, this.options.title, this.options.agentId, sessionId);
  }

  /** ACP v1.35 `session/plan_update`: fenced by open session, active prompt and monotonic revision. */
  private onPlanUpdateNotification(params: unknown): void {
    if (this.setupUpdates || this.replayingSessionId || !this.openSessionId) return;
    const parsed = parseAcpV135PlanUpdateNotification("session/plan_update", params);
    if (!parsed) return;
    const { sessionId, revision, entries } = parsed.params;
    const active = this.active;
    if (!active || sessionId !== this.openSessionId || sessionId !== active.sessionId) return;
    if (revision <= this.lastPlanRevision) return;
    this.lastPlanRevision = revision;
    active.handlers.onUpdate({ type: "plan", entries: acpV135PlanEntriesToExternal(entries) });
  }

  /** ACP v1.35 `session/subagent_update`: strict schema and parent-session ownership fencing. */
  private onSubagentUpdateNotification(params: unknown): void {
    if (this.setupUpdates || this.replayingSessionId || !this.openSessionId) return;
    const active = this.active;
    if (!active || active.sessionId !== this.openSessionId) return;
    const envelope = asRecord(params);
    if (envelope.sessionId !== undefined && envelope.sessionId !== this.openSessionId) return;
    const candidate = envelope.subagent !== undefined ? envelope.subagent : params;
    const parsed = parseAcpV135SubagentRecord(candidate, this.openSessionId);
    if (!parsed) return;
    const explicitResult =
      typeof envelope.result === "string"
        ? envelope.result
        : typeof asRecord(envelope.output).result === "string"
          ? String(asRecord(envelope.output).result)
          : undefined;
    mapAcpV135SubagentUpdate(parsed, active.handlers, explicitResult);
  }

  /** Clear the previous session before a new/load response can establish the new identity. */
  private beginSessionSetup(): void {
    this.openSessionId = undefined;
    this.lastPlanRevision = -1;
    this.sessionState.reset();
    this.setupUpdates = [];
  }

  /** Apply only the buffered state that belongs to the session the agent actually returned. */
  private finishSessionSetup(sessionId: string, result: unknown): void {
    this.openSessionId = sessionId;
    const buffered = this.setupUpdates ?? [];
    this.setupUpdates = undefined;
    this.sessionState.replaceFromSessionResult(
      result,
      buffered.filter((entry) => entry.sessionId === sessionId).map((entry) => entry.update),
    );
  }

  get sessionOptions(): { options: ExternalAgentOption[]; commands: ExternalAgentCommandInfo[] } {
    return this.sessionState.snapshot();
  }

  /** Called when the agent announces new options or commands. Returns an unsubscribe function. */
  onOptionsChanged(listener: () => void): () => void {
    return this.sessionState.subscribe(listener);
  }

  /** Sends the user's choice to the agent (see AcpSessionState.setOption). */
  async setOption(sessionId: string, optionId: string, value: string): Promise<void> {
    try {
      await this.sessionState.setOption(this.peer, sessionId, optionId, value);
    } catch (error) {
      throw await this.translateError(error, "session/set_config_option");
    }
  }

  /** Deliver text only to the current session's live prompt, using its negotiated Kiro extension. */
  async steer(sessionId: string, message: string): Promise<boolean> {
    const active = this.active;
    if (!this.capabilities.steer || !active || active.sessionId !== sessionId || active.controller.signal.aborted || !message.trim()) return false;
    try {
      const result = asRecord(await this.peer.request("_session/steer", { sessionId, message }, { timeoutMs: SESSION_SETUP_TIMEOUT_MS }));
      if (this.active !== active || active.controller.signal.aborted) return false;
      if (result.queued !== true) throw new ExternalAgentError("protocol", `${this.options.title} did not acknowledge steering.`);
      return true;
    } catch (error) {
      // Never retry an uncertain guide: the native owner may already have queued it.
      throw await this.translateError(error, "_session/steer");
    }
  }

  /** Attempts native ACP `session/rewind` when advertised, returning a structured fallback otherwise. */
  async rewind(sessionId: string, target?: ExternalAgentRollbackTarget): Promise<ExternalAgentSessionBranch> {
    const result = await executeAcpRewind({
      peer: this.peer,
      sessionId,
      capabilities: this.capabilities,
      ...(target ? { target } : {}),
      title: this.options.title,
      hasActivePrompt: Boolean(this.active),
      timeoutMs: SESSION_SETUP_TIMEOUT_MS,
    });
    if (result.native) {
      if (result.acpSessionId) this.openSessionId = result.acpSessionId;
      this.lastPlanRevision = -1;
    } else if (result.reasonCode !== "turn_active") {
      this.openSessionId = undefined;
      this.lastPlanRevision = -1;
    }
    return result;
  }

  /** Use Kiro's advertised compaction method; ordinary ACP retains its existing extension. */
  async compact(sessionId: string): Promise<AcpCompactOutcome> {
    if (this.active) throw new ExternalAgentError("protocol", "A prompt is already running for this task.");
    if (this.capabilities.kiro && !this.capabilities.kiroCompact) return { supported: false };
    return requestSessionCompact({
      ...(this.capabilities.kiroCompact ? { method: "_kiro/session/compact" as const } : {}),
      peer: this.peer,
      sessionId,
      timeoutMs: SESSION_SETUP_TIMEOUT_MS,
      translateError: (error) => this.translateError(error, "session/compact"),
    });
  }
}
