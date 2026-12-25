// Cursor local runtime driver (`cursor-local` protocol, row 3109; specs/cursor-local-agent-row3109.md).
// Drives the user's installed `cursor-agent acp` (or `cursor agent acp`) over stdio JSON-RPC with
// Cursor-specific model/parameter negotiation, read-only on-disk MCP/plugin diagnostics, clean
// interrupt & session restart, provider-reported read-only task children, and fail-closed read-only
// executionRole enforcement. Never reads Cursor's own auth store and never logs credentials.
import type {
  ExternalAgentCompactResult, ExternalAgentPromptBlock, ExternalAgentRollbackTarget,
  ExternalAgentSessionBranch, ExternalAgentToolCallState, ExternalAgentTurnHandlers, ExternalAgentTurnResult,
} from "@orvlet/contracts";
import { externalAgentCapabilities, type AiCapabilities } from "@orvlet/shared/ai-participants";
import { isCursorReadOnlyMode } from "@orvlet/shared/cursor-local";
import { discoverCursorDiskConfig } from "@orvlet/shared/cursor-local-node";
import { createOnePasswordResolver, resolveEnvSecretReferences } from "@orvlet/shared/onepassword-resolver-node";
import { ASK_USER_QUESTION_METHODS, askUserQuestionAsElicitation, askUserQuestionResponse, parseAskUserQuestion } from "./acp-ask-user-question.js";
import { requestSessionCompact } from "./acp-compact.js";
import { translateAgentError } from "./acp-connection-errors.js";
import { answerAgentElicitation } from "./acp-elicitation.js";
import { ACP_PROTOCOL_VERSION, ACP_SUPPORTED_VERSIONS, agentCapabilitiesOf, asRecord, promptUsageOf, stopReasonOf, type AcpAgentCapabilities } from "./acp-wire.js";
import { ExternalAgentProcess, type ExternalAgentExit, type ExternalAgentTransport } from "./agent-process.js";
import { applyCursorStartupOptions, handleCursorPermissionRequest, mapCursorSessionUpdate, type CursorActivePrompt } from "./cursor-local-protocol.js";
import { CursorOptionController } from "./cursor-options.js";
import { CursorTurnCheckpointTracker, executeCursorRewind } from "./cursor-rewind.js";
import { CursorSubagentTracker } from "./cursor-subagent.js";
import { ExternalAgentError } from "./errors.js";
import { type JsonRpcId, JsonRpcClosedError, JsonRpcPeer, JsonRpcResponseError } from "./json-rpc-peer.js";
import type { NativeProtocolDriver, NativeProtocolSession, NativeProtocolStartInput } from "./native-agent.js";
import { raceCancel, waitForCancelledPrompt } from "./race-cancel.js";

const INITIALIZE_TIMEOUT_MS = 30_000;
const SESSION_SETUP_TIMEOUT_MS = 120_000;
const CANCEL_GRACE_MS = 10_000;
const MAX_SESSION_SETUP_UPDATES = 256;
const SESSION_STATE_UPDATE_KINDS = new Set([
  "available_commands_update",
  "config_option_update",
  "current_mode_update",
]);

const sharedSecretResolver = createOnePasswordResolver({});

class CursorLocalSession implements NativeProtocolSession {
  readonly optionState;
  readonly readOnly: boolean;
  private readonly process: ExternalAgentTransport;
  private readonly peer: JsonRpcPeer;
  private readonly optionsController: CursorOptionController;
  private readonly checkpoints = new CursorTurnCheckpointTracker();
  private readonly subagents = new CursorSubagentTracker();
  private readonly toolCalls = new Map<string, ExternalAgentToolCallState>();
  private readonly connectionId = crypto.randomUUID();
  private readonly openElicitations = new Set<string>();
  private readonly elicitationRequestIds = new Set<JsonRpcId>();

  private capabilitiesValue: AcpAgentCapabilities | undefined;
  private activeSessionId = "";
  private active: CursorActivePrompt | undefined;
  private replayingSessionId: string | undefined;
  private setupUpdates: Array<{ sessionId: string; update: Record<string, unknown> }> | undefined;
  private closed = false;
  private resumeFailedFlag = false;

  private constructor(
    private readonly input: NativeProtocolStartInput,
    resolvedEnv: Record<string, string>,
  ) {
    this.readOnly = input.executionRole === "read-only";
    this.optionsController = new CursorOptionController(input.title, input.executionRole);
    this.optionState = this.optionsController.optionState;
    this.peer = new JsonRpcPeer((line) => this.process.write(line), {
      onRequest: (method, params, id) => this.onAgentRequest(method, params, id),
      onNotification: (method, params) => this.onAgentNotification(method, params),
      onInvalidLine: (length) =>
        input.logger?.warn("Cursor local runtime sent an invalid line", { agentId: input.agentId, length }),
    });
    this.process = (input.launch.transport ?? ((processOptions) => new ExternalAgentProcess(processOptions)))({
      command: input.launch.command,
      args: input.launch.args,
      cwd: input.cwd,
      env: resolvedEnv,
      onStdout: (chunk) => this.peer.receive(chunk),
      onExit: (exit) => this.onProcessExit(exit),
    });
  }

  static async start(input: NativeProtocolStartInput): Promise<CursorLocalSession> {
    const resolvedEnv = await resolveEnvSecretReferences(input.launch.env, sharedSecretResolver);
    const session = new CursorLocalSession(input, resolvedEnv);
    input.logger?.info("Cursor local runtime started", { agentId: input.agentId, pid: session.process.pid });
    const onAbort = () => void session.close();
    input.signal.addEventListener("abort", onAbort, { once: true });
    if (input.signal.aborted) onAbort();
    try {
      await session.initialize();
      await session.openOrResumeSession();
      await session.reportDiskConfigDiagnostics(resolvedEnv);
      return session;
    } catch (error) {
      await session.close();
      throw error;
    } finally {
      input.signal.removeEventListener("abort", onAbort);
    }
  }

  get sessionId(): string { return this.activeSessionId; }
  get isAlive(): boolean { return !this.closed && !this.process.hasExited && !this.peer.isClosed; }
  get resumeFailed(): boolean { return this.resumeFailedFlag; }

  reportedCapabilities(): AiCapabilities {
    const caps = this.capabilitiesValue;
    const options = this.optionState.snapshot().options;
    const modeOption = options.find((option) => option.category === "mode");
    const permissionModes = modeOption
      ? modeOption.values.map((value) => value.id).filter((id) => (this.readOnly ? isCursorReadOnlyMode(id) : true))
      : [];
    return externalAgentCapabilities(caps ? "reported" : "assumed", {
      resume: caps?.loadSession ?? false,
      fork: caps?.canForkSession ?? false,
      images: caps?.image ?? false,
      interrupt: true,
      modelSwitch: options.some((option) => option.category === "model"),
      ...(permissionModes.length > 0 ? { permissionModes } : {}),
      reasoning: true,
      toolProgress: true,
      approvals: "relayed",
      structuredPlan: true,
      questions: true,
      reportsOwnChildren: true,
    });
  }

  async setOption(optionId: string, value: string): Promise<{ restart?: boolean }> {
    if (!this.isAlive || !this.activeSessionId) {
      throw new ExternalAgentError("crashed", `${this.input.title} is no longer running.`);
    }
    try {
      await this.optionsController.setOption(this.peer, this.activeSessionId, optionId, value);
      return {};
    } catch (error) {
      throw await this.translateError(error, "session/set_config_option");
    }
  }

  async prompt(input: {
    prompt: ExternalAgentPromptBlock[];
    handlers: ExternalAgentTurnHandlers;
    signal: AbortSignal;
  }): Promise<ExternalAgentTurnResult> {
    if (input.prompt.some((block) => block.type === "image") && !this.capabilitiesValue?.image) {
      throw new ExternalAgentError("unsupported_input", `${this.input.title} does not accept images.`);
    }
    if (this.active) throw new ExternalAgentError("protocol", "A prompt is already running for this task.");
    const active: CursorActivePrompt = {
      sessionId: this.activeSessionId,
      handlers: input.handlers,
      controller: new AbortController(),
    };
    this.active = active;
    const request = this.peer.request("session/prompt", { sessionId: this.activeSessionId, prompt: input.prompt });
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      active.controller.abort();
      try { this.peer.notify("session/cancel", { sessionId: this.activeSessionId }); } catch { /* closed */ }
    };
    if (input.signal.aborted) onAbort();
    else input.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const result = cancelled
        ? await this.awaitAfterCancel(request)
        : await raceCancel(request, input.signal, () => this.awaitAfterCancel(request));
      if (cancelled) return { stopReason: "cancelled" };
      this.checkpoints.recordTurnComplete(result);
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

  async compactContext(): Promise<ExternalAgentCompactResult> {
    if (!this.isAlive || !this.activeSessionId) return { supported: false, message: `${this.input.title} is not running.` };
    const result = await requestSessionCompact({
      peer: this.peer,
      sessionId: this.activeSessionId,
      timeoutMs: SESSION_SETUP_TIMEOUT_MS,
      translateError: (error) => this.translateError(error, "session/compact"),
    });
    if (!result.supported) {
      return { supported: false, message: `${this.input.title} does not support context compaction in this local runtime version.` };
    }
    return {
      supported: true,
      message: result.summary ? `${this.input.title} compacted its context: ${result.summary}` : `${this.input.title} compacted its context.`,
    };
  }

  async rewindSession(target?: ExternalAgentRollbackTarget): Promise<ExternalAgentSessionBranch> {
    const result = await executeCursorRewind({
      peer: this.peer,
      sessionId: this.activeSessionId,
      capabilities: this.capabilitiesValue,
      tracker: this.checkpoints,
      ...(target ? { target } : {}),
      title: this.input.title,
      hasActivePrompt: Boolean(this.active),
      timeoutMs: SESSION_SETUP_TIMEOUT_MS,
    });
    if (result.native && result.acpSessionId) this.activeSessionId = result.acpSessionId;
    return result;
  }

  async forkSession(): Promise<{ sessionId: string; parentSessionId?: string }> {
    if (!this.isAlive || !this.activeSessionId || !this.capabilitiesValue?.canForkSession) {
      throw new ExternalAgentError("protocol", `${this.input.title} cannot fork its own session.`);
    }
    try {
      const result = await this.peer.request(
        "session/fork",
        { sessionId: this.activeSessionId, cwd: this.input.cwd, mcpServers: [] },
        { timeoutMs: SESSION_SETUP_TIMEOUT_MS },
      );
      const forked = asRecord(result).sessionId;
      if (typeof forked !== "string" || !forked) {
        throw new ExternalAgentError("protocol", `${this.input.title} did not return a forked session id.`);
      }
      return { sessionId: forked, parentSessionId: this.activeSessionId };
    } catch (error) {
      throw await this.translateError(error, "session/fork");
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.setupUpdates = undefined;
    if (this.active) {
      try { this.peer.notify("session/cancel", { sessionId: this.active.sessionId }); } catch { /* closed */ }
    }
    this.active?.controller.abort();
    this.peer.close(new JsonRpcClosedError("The agent was stopped."));
    await this.process.stop();
  }

  private async initialize(): Promise<void> {
    try {
      const result = await this.peer.request(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {}, url: {} } },
          clientInfo: { name: "orvlet", title: "Orvlet", version: this.input.clientVersion },
        },
        { timeoutMs: INITIALIZE_TIMEOUT_MS },
      );
      const capabilities = agentCapabilitiesOf(result);
      if (!(ACP_SUPPORTED_VERSIONS as readonly number[]).includes(capabilities.protocolVersion)) {
        throw new ExternalAgentError(
          "protocol",
          `${this.input.title} speaks local protocol version ${capabilities.protocolVersion}; Orvlet supports versions ${ACP_SUPPORTED_VERSIONS.join(" and ")}.`,
        );
      }
      this.capabilitiesValue = capabilities;
    } catch (error) {
      throw await this.translateError(error, "initialize");
    }
  }

  private async openOrResumeSession(): Promise<void> {
    const stored = this.input.resumeSessionId;
    if (stored && this.capabilitiesValue?.loadSession) {
      this.beginSessionSetup();
      this.replayingSessionId = stored;
      try {
        const result = await this.peer.request("session/load", { sessionId: stored, cwd: this.input.cwd, mcpServers: [] }, { timeoutMs: SESSION_SETUP_TIMEOUT_MS });
        this.optionsController.replaceFromSessionResult(result);
        this.finishSessionSetup(stored);
        await this.applyStartupOptions();
        return;
      } catch (error) {
        this.activeSessionId = "";
        if (this.input.signal.aborted || !this.isAlive) throw await this.translateError(error, "session/load");
        this.input.logger?.warn("Cursor local runtime could not resume session; starting fresh", { agentId: this.input.agentId });
        this.resumeFailedFlag = true;
        this.input.notice(`${this.input.title} could not resume its previous session; it starts a new one with a bounded selection of the conversation.`);
      } finally {
        this.replayingSessionId = undefined;
        this.setupUpdates = undefined;
      }
    } else if (stored) {
      this.resumeFailedFlag = true;
      this.input.notice(`${this.input.title} could not resume its previous session; it starts a new one with a bounded selection of the conversation.`);
    }

    this.beginSessionSetup();
    try {
      const result = await this.peer.request("session/new", { cwd: this.input.cwd, mcpServers: [] }, { timeoutMs: SESSION_SETUP_TIMEOUT_MS });
      const sessionId = asRecord(result).sessionId;
      if (typeof sessionId !== "string" || !sessionId) throw new ExternalAgentError("protocol", `${this.input.title} did not return a session id.`);
      this.optionsController.replaceFromSessionResult(result);
      this.finishSessionSetup(sessionId);
      await this.applyStartupOptions();
    } catch (error) {
      this.activeSessionId = "";
      throw await this.translateError(error, "session/new");
    } finally {
      this.setupUpdates = undefined;
    }
  }

  private applyStartupOptions(): Promise<void> {
    return applyCursorStartupOptions({
      title: this.input.title,
      readOnly: this.readOnly,
      peer: this.peer,
      sessionId: this.activeSessionId,
      optionsController: this.optionsController,
      ...(this.input.selectedOptions ? { selectedOptions: this.input.selectedOptions } : {}),
      notice: (message) => this.input.notice(message),
    });
  }

  private async reportDiskConfigDiagnostics(resolvedEnv: Record<string, string>): Promise<void> {
    try {
      const summary = await discoverCursorDiskConfig({ workspacePath: this.input.cwd, env: resolvedEnv });
      for (const diagnostic of summary.diagnostics.slice(0, 3)) this.input.notice(`Cursor config: ${diagnostic}`);
    } catch { /* best-effort read-only config inspection */ }
  }

  private beginSessionSetup(): void {
    this.activeSessionId = "";
    this.checkpoints.reset();
    this.optionsController.reset();
    this.setupUpdates = [];
  }

  private finishSessionSetup(sessionId: string): void {
    this.activeSessionId = sessionId;
    const buffered = this.setupUpdates ?? [];
    this.setupUpdates = undefined;
    for (const entry of buffered) if (entry.sessionId === sessionId) this.optionsController.onUpdate(entry.update);
  }

  private awaitAfterCancel(request: Promise<unknown>): Promise<unknown> {
    return waitForCancelledPrompt(request, CANCEL_GRACE_MS, async () => {
      this.input.logger?.warn("Cursor local runtime did not end a cancelled prompt; stopping it", { agentId: this.input.agentId });
      await this.close();
    });
  }

  private onProcessExit(exit: ExternalAgentExit): void {
    this.input.logger?.info("Cursor local runtime exited", { agentId: this.input.agentId, code: exit.code, signal: exit.signal, spawnErrorCode: exit.spawnErrorCode });
    this.active?.controller.abort();
    this.peer.close(new JsonRpcClosedError("The agent exited."));
  }

  private async translateError(error: unknown, method: string): Promise<ExternalAgentError> {
    return translateAgentError({ error, method, title: this.input.title, installHint: this.input.launch.installHint, process: this.process, closed: this.closed });
  }

  private async onAgentRequest(method: string, params: unknown, id: JsonRpcId): Promise<unknown> {
    if (method === "elicitation/create") {
      if (this.elicitationRequestIds.has(id) || this.elicitationRequestIds.size >= 2048) {
        throw new JsonRpcResponseError(-32602, "Duplicate or excessive elicitation request ID.");
      }
      this.elicitationRequestIds.add(id);
      return this.onElicitationRequest(params, id);
    }
    if (ASK_USER_QUESTION_METHODS.has(method)) {
      if (this.elicitationRequestIds.has(id) || this.elicitationRequestIds.size >= 2048) {
        throw new JsonRpcResponseError(-32602, "Duplicate or excessive question request ID.");
      }
      const question = parseAskUserQuestion(params);
      this.elicitationRequestIds.add(id);
      return askUserQuestionResponse(question, await this.onElicitationRequest(askUserQuestionAsElicitation(question), id, "askUserQuestion"));
    }
    if (method !== "session/request_permission") throw new JsonRpcResponseError(-32601, `Method not found: ${method}`);
    return handleCursorPermissionRequest({
      params,
      active: this.active,
      toolCalls: this.toolCalls,
      subagents: this.subagents,
      ...(this.input.executionRole ? { executionRole: this.input.executionRole } : {}),
    });
  }

  private onElicitationRequest(params: unknown, rpcId: JsonRpcId, presentation?: "askUserQuestion"): Promise<Record<string, unknown>> {
    const active = this.active;
    const resumeDeadline = this.replayingSessionId ? this.peer.pauseRequestTimeout("session/load") : () => undefined;
    return answerAgentElicitation({
      params,
      ...(presentation ? { presentation } : {}),
      correlation: { connectionId: this.connectionId, rpcId },
      open: this.openElicitations,
      active: active ? { sessionId: active.sessionId, signal: active.controller.signal, requestElicitation: active.handlers.requestElicitation } : undefined,
    }).finally(resumeDeadline);
  }

  private onAgentNotification(method: string, params: unknown): void {
    if (method !== "session/update") return;
    const record = asRecord(params);
    const update = asRecord(record.update);
    const sessionId = typeof record.sessionId === "string" ? record.sessionId : undefined;
    if (this.setupUpdates) {
      if (sessionId && SESSION_STATE_UPDATE_KINDS.has(String(update.sessionUpdate)) && this.setupUpdates.length < MAX_SESSION_SETUP_UPDATES) {
        this.setupUpdates.push({ sessionId, update });
      }
      return;
    }
    if (!sessionId || sessionId !== this.activeSessionId || this.replayingSessionId) return;
    if (this.optionsController.onUpdate(update)) return;
    if (!this.active || sessionId !== this.active.sessionId) return;
    this.checkpoints.recordUpdate(update);
    mapCursorSessionUpdate({ update, title: this.input.title, toolCalls: this.toolCalls, subagents: this.subagents, handlers: this.active.handlers });
  }
}

export const cursorLocalDriver: NativeProtocolDriver = (input) => CursorLocalSession.start(input);
