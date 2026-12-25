// ExternalAgentPort over ACP (specs/external-agents.md): one agent process per task, started at the
// first turn, resumed with session/load after an idle stop or a restart, ended when the task closes.
import { acpAgentCapabilities, type AcpAgentFacts, type AiCapabilities } from "@orvlet/shared/ai-participants";
import type {
  ExternalAgentBindingData, ExternalAgentCompactResult, ExternalAgentPort, ExternalAgentPromptBlock,
  ExternalAgentRollbackTarget, ExternalAgentSessionBranch, ExternalAgentSessionOptions,
  ExternalAgentTurnHandlers, ExternalAgentTurnResult, ExternalAgentWorkingDirectory,
} from "@orvlet/contracts";
import { ProviderIdleDeadline } from "./provider-idle-deadline.js";
import { buildSessionMetaForOptions } from "./antigravity-acp-helpers.js";
import { removeHandoffSnapshot, writeHandoffSnapshot } from "./handoff-transcript-snapshot.js";
import { AcpMcpAppSession } from "./acp-mcp-app-owner.js";
import { AcpAgentConnection, type AcpMcpServer } from "./acp-connection.js";
import { createOnePasswordResolver, resolveEnvSecretReferences } from "@orvlet/shared/onepassword-resolver-node";
import { ExternalAgentError, isExternalAgentError } from "./errors.js";
import { prepareExternalAgentWorkingDirectory } from "./external-agent-workdir.js";
import { raceAbort, type AcpExternalAgentOptions, type ExternalAgentLaunch } from "./acp-external-agent-options.js";

export type { AcpExternalAgentOptions, ExternalAgentLaunch } from "./acp-external-agent-options.js";

/** One resolver for the process, so a batch of agent launches shares one unlock and one cache. */
const sharedSecretResolver = createOnePasswordResolver({});

// Compatibility default for agents without an established resume capability.
export { NON_RESUME_IDLE_EVICT_MS as EXTERNAL_AGENT_IDLE_TIMEOUT_MS } from "@orvlet/shared/external-agents-node";

export class AcpExternalAgent implements ExternalAgentPort {
  /** What `initialize` answered; kept after the process stops, since the agent is the same. */
  private reportedFacts: AcpAgentFacts | undefined;
  followsPermissionMode?: () => Promise<boolean>;
  private state: ExternalAgentBindingData;
  private connection: AcpAgentConnection | undefined;
  private readonly appSession = new AcpMcpAppSession((connection, sessionId) => !this.closed && this.connection === connection && this.openSessionId === sessionId, operation => this.idle.during(operation));
  get mcpApps(): ExternalAgentPort["mcpApps"] { return this.appSession.owner; }
  /** The ACP session that is open on the current connection. */
  private openSessionId: string | undefined;
  /** The last ensureSession found a stored session it could not load (row 3227). */
  private resumeFailed = false;
  private readonly idle: ProviderIdleDeadline;
  private running = false;
  private closed = false;
  private readonly optionListeners = new Set<(options: ExternalAgentSessionOptions) => void>();
  private unsubscribeConnectionOptions: (() => void) | undefined;

  constructor(private readonly options: AcpExternalAgentOptions) {
    this.state = { ...options.binding };
    this.idle = new ProviderIdleDeadline(options.idleTimeoutMs, () => this.scheduleIdleStop());
  }

  get agentId(): string {
    return this.state.agentId;
  }

  get title(): string {
    return this.state.title;
  }

  binding(): ExternalAgentBindingData {
    return { ...this.state, ...(this.state.worktree ? { worktree: { ...this.state.worktree } } : {}) };
  }

  sessionOptions(): ExternalAgentSessionOptions | undefined {
    if (!this.connection?.isAlive || !this.openSessionId) return undefined;
    return this.connection.sessionOptions;
  }

  /** Opens the session without a prompt so the menu can be used before the first message (row 3095); the first turn reuses it. Needs the task's folder to exist. */
  async discoverSessionOptions(): Promise<ExternalAgentSessionOptions> {
    if (this.closed) throw new ExternalAgentError("crashed", `${this.title} was stopped for this task.`);
    if (this.running) throw new ExternalAgentError("protocol", "Stop the running turn before loading the agent's options.");
    const cwd = this.state.worktree?.path ?? (this.state.useWorktree ? undefined : this.options.workspacePath);
    if (!cwd) throw new ExternalAgentError("protocol", `${this.title} reports its models once its worktree exists; send a message first, or turn off "Use a separate worktree".`);
    this.clearIdleTimer();
    this.running = true;
    const controller = new AbortController();
    try {
      await this.ensureSession(await this.ensureConnection(cwd, controller.signal, true), cwd, { onUpdate: () => undefined, onNotice: () => undefined, requestPermission: async () => "cancelled" }, controller.signal);
      return this.sessionOptions() ?? Promise.reject(new ExternalAgentError("protocol", `${this.title} did not report its options.`));
    } catch (error) {
      if (this.connection && !this.connection.isAlive) this.dropConnection();
      throw isExternalAgentError(error) ? error : new ExternalAgentError("agent_error", `${this.title}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
      this.scheduleIdleStop();
    }
  }

  async setSessionOption(optionId: string, value: string): Promise<ExternalAgentSessionOptions> {
    const connection = this.connection;
    const sessionId = this.openSessionId;
    if (!connection?.isAlive || !sessionId) {
      throw new ExternalAgentError("protocol", `${this.title} is not running; send a message first so its options are loaded.`);
    }
    if (this.running) throw new ExternalAgentError("protocol", "Stop the running turn before changing the agent's options.");
    await this.idle.during(connection.setOption(sessionId, optionId, value));
    this.state.selectedOptions = { ...this.state.selectedOptions, [optionId]: value };
    return connection.sessionOptions;
  }

  subscribeSessionOptions(listener: (options: ExternalAgentSessionOptions) => void): () => void {
    this.optionListeners.add(listener);
    return () => this.optionListeners.delete(listener);
  }

  async steerTurn(message: string): Promise<boolean> {
    const connection = this.connection;
    if (this.closed || !this.running || !connection?.isAlive || !this.openSessionId) return false;
    return connection.steer(this.openSessionId, message);
  }

  capabilities(): AiCapabilities {
    return acpAgentCapabilities(this.reportedFacts);
  }

  prepareWorkingDirectory(signal: AbortSignal): Promise<ExternalAgentWorkingDirectory> {
    return prepareExternalAgentWorkingDirectory({
      state: this.state,
      workspacePath: this.options.workspacePath,
      directoryExists: this.options.directoryExists,
      ...(this.options.createWorktree ? { createWorktree: this.options.createWorktree } : {}),
      signal,
    });
  }

  async runTurn(input: {
    mode?: string;
    prompt: ExternalAgentPromptBlock[];
    freshStartPrompt?: ExternalAgentPromptBlock[];
    cwd: string;
    signal: AbortSignal;
    handlers: ExternalAgentTurnHandlers;
    onSessionReady?(binding: ExternalAgentBindingData): Promise<void>;
  }): Promise<ExternalAgentTurnResult> {
    if (this.closed) throw new ExternalAgentError("crashed", `${this.title} was stopped for this task.`);
    this.clearIdleTimer();
    this.running = true;
    try {
      // Stop must not wait for a starting agent (specs/stop.md): an agent that is still starting or
      // opening its session when Stop comes is stopped, and the turn ends as cancelled.
      if (input.signal.aborted) return { stopReason: "cancelled" };
      const setup = (async () => {
        const started = await this.ensureConnection(input.cwd, input.signal, Boolean(input.handlers.requestElicitation));
        return { connection: started, sessionId: await this.ensureSession(started, input.cwd, input.handlers, input.signal) };
      })();
      const ready = await raceAbort(setup, input.signal);
      if (!ready || input.signal.aborted) {
        setup.catch(() => undefined);
        const connection = this.connection;
        this.dropConnection();
        await connection?.close();
        return { stopReason: "cancelled" };
      }
      const { connection, sessionId } = ready;
      this.assertCurrentSession(connection, input.signal, sessionId);
      const followsMode = connection.capabilities.kiro && await this.followsPermissionMode?.();
      this.assertCurrentSession(connection, input.signal, sessionId);
      if (followsMode) {
        const full = input.mode === "yolo";
        if (input.mode !== "build" && !full) throw new ExternalAgentError("protocol", "Kiro supports Supervised or Full access. Choose one before sending.");
        const autopilot = connection.sessionOptions.options.find(option => option.id === "autopilot");
        const value = full ? "on" : "off";
        if (autopilot && autopilot.values.some(candidate => candidate.id === value)) await connection.setOption(sessionId, autopilot.id, value);
        else if (autopilot) throw new ExternalAgentError("protocol", "Kiro did not advertise the requested Autopilot value.");
      }
      if (input.onSessionReady) {
        try {
          await input.onSessionReady(this.binding());
        } catch (cause) {
          // Preserve the persistence cause; the core turn reports it without logging private data.
          throw Object.assign(new ExternalAgentError("agent_error", `${this.title}: No prompt was sent because its session identity was not saved.`), { cause });
        }
      }
      if (input.signal.aborted) return { stopReason: "cancelled" };
      this.assertCurrentSession(connection, input.signal, sessionId);
      // A stored session that could not be resumed starts fresh: it needs the bounded selection, not the delta.
      const prompt = this.resumeFailed && input.freshStartPrompt ? input.freshStartPrompt : input.prompt;
      this.resumeFailed = false;
      return await connection.prompt({
        sessionId,
        prompt,
        handlers: this.appSession.handlers(input.handlers, connection, sessionId, this.options.workspacePath, this.agentId, this.options.workspaceIdentity),
        signal: input.signal,
      });
    } catch (error) {
      // A connection that failed is not reused; the next turn starts the agent again.
      if (this.connection && !this.connection.isAlive) this.dropConnection();
      throw isExternalAgentError(error)
        ? error
        : new ExternalAgentError("agent_error", `${this.title}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
      this.scheduleIdleStop();
    }
  }

  async forkSession(cwd: string): Promise<ExternalAgentSessionBranch> {
    const connection = this.connection;
    const sessionId = this.openSessionId ?? this.state.acpSessionId;
    if (this.running) throw new ExternalAgentError("protocol", "Stop the running turn before forking the agent's session.");
    if (!connection?.isAlive || !sessionId || !connection.capabilities.canForkSession) {
      return { native: false, message: `${this.title} cannot fork its own session; a fork starts from a summary of the conversation instead.` };
    }
    const result = await this.idle.during(connection.request("session/fork", {
      sessionId,
      cwd,
      mcpServers: this.options.mcpServers ?? [],
    }));
    const forked = (result as { sessionId?: unknown } | null)?.sessionId;
    if (typeof forked !== "string" || !forked) throw new ExternalAgentError("protocol", `${this.title} did not return a forked session id.`);
    return { native: true, acpSessionId: forked, message: `${this.title} forked its session.` };
  }

  async rollbackSession(target?: ExternalAgentRollbackTarget): Promise<ExternalAgentSessionBranch> {
    if (this.running) throw new ExternalAgentError("protocol", "Stop the running turn before rolling back.");
    const connection = this.connection;
    const sessionId = this.openSessionId ?? this.state.acpSessionId;
    if (connection?.isAlive && sessionId) {
      const branch = await this.idle.during(connection.rewind(sessionId, target));
      this.appSession.reset();
      if (branch.native) {
        this.state.acpSessionId = branch.acpSessionId ?? sessionId;
        this.openSessionId = this.state.acpSessionId;
        return branch;
      }
      delete this.state.acpSessionId;
      this.openSessionId = undefined;
      this.scheduleIdleStop();
      return branch;
    }
    this.appSession.reset();
    delete this.state.acpSessionId; this.openSessionId = undefined;
    return { native: false, reasonCode: "rewind_unsupported", message: `${this.title} no longer remembers earlier turns; it starts a fresh session.` };
  }

  /** Row 3109: cleanly terminates the agent process and starts a fresh ACP session without losing task history. */
  async restartSession(cwd: string, signal?: AbortSignal): Promise<{ sessionId?: string; message: string }> {
    if (this.closed) throw new ExternalAgentError("crashed", `${this.title} was stopped for this task.`);
    if (this.running) throw new ExternalAgentError("protocol", "Stop the running turn before restarting the agent session.");
    this.clearIdleTimer();
    this.running = true;
    const previous = this.connection;
    this.unsubscribeConnectionOptions?.();
    this.unsubscribeConnectionOptions = undefined;
    this.dropConnection();
    delete this.state.acpSessionId;
    this.resumeFailed = false;
    try {
      await previous?.close();
      if (signal?.aborted || this.closed) return { message: `${this.title} stopped its previous session.` };
      if (cwd && (await this.options.directoryExists(cwd))) {
        const activeSignal = signal ?? new AbortController().signal;
        const connection = await this.ensureConnection(cwd, activeSignal, true);
        const sessionId = await this.ensureSession(connection, cwd, { onUpdate: () => undefined, onNotice: () => undefined, requestPermission: async () => "cancelled" }, activeSignal);
        const snapshot = connection.sessionOptions;
        for (const listener of this.optionListeners) listener(snapshot);
        return { sessionId, message: `${this.title} restarted with a fresh session.` };
      }
      return { message: `${this.title} stopped its previous session; the next turn starts a fresh session.` };
    } catch (error) {
      if (this.connection && !this.connection.isAlive) this.dropConnection();
      throw isExternalAgentError(error) ? error : new ExternalAgentError("agent_error", `${this.title}: ${error instanceof Error ? error.message : String(error)}`);
    } finally { this.running = false; this.scheduleIdleStop(); }
  }

  async compactContext(): Promise<ExternalAgentCompactResult> {
    if (this.closed) throw new ExternalAgentError("crashed", `${this.title} was stopped for this task.`);
    if (this.running) throw new ExternalAgentError("protocol", "Stop the running turn before compacting this agent's context.");
    const connection = this.connection;
    const sessionId = this.openSessionId;
    if (!connection?.isAlive || !sessionId) return { supported: false, message: `${this.title} is not running; send a message first so its context is loaded, then compact.` };
    const result = await this.idle.during(connection.compact(sessionId));
    if (!result.supported) return { supported: false, message: `${this.title} does not support context compaction over ACP. Its own client may offer it.` };
    return { supported: true, message: result.summary ? `${this.title} compacted its context: ${result.summary}` : `${this.title} compacted its context.` };
  }

  /**
   * Row 3178: offers this agent a read-only `read_transcript` tool for the messages a handoff left out, for this
   * task only. The messages (already redacted by the caller) go to a private snapshot file that a stdio server
   * serves; no other Orvlet tool and no other task is reachable. Returns false when it cannot be offered (the
   * agent is already running, or the app gave no server to launch), so the hint is not worded.
   */
  async offerHandoffTranscript(input: { taskId: string; title: string; messages: readonly string[] }): Promise<boolean> {
    if (!this.options.handoffReaderServer || this.connection?.isAlive || this.closed) return false;
    const { dir, file } = await writeHandoffSnapshot(input);
    const server = this.options.handoffReaderServer(file, this.title);
    if (!server) {
      await removeHandoffSnapshot(dir);
      return false;
    }
    await this.discardHandoffReader();
    this.handoffReader = { dir, server };
    return true;
  }

  private handoffReader: { dir: string; server: AcpMcpServer } | undefined;

  private async discardHandoffReader(): Promise<void> {
    const reader = this.handoffReader;
    this.handoffReader = undefined;
    if (reader) await removeHandoffSnapshot(reader.dir);
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.discardHandoffReader();
    this.unsubscribeConnectionOptions?.();
    this.clearIdleTimer();
    const connection = this.connection;
    this.dropConnection();
    await connection?.close();
  }

  private async ensureConnection(cwd: string, signal?: AbortSignal, elicitation = false): Promise<AcpAgentConnection> {
    if (this.connection?.isAlive) return this.connection;
    this.dropConnection();
    const launch = await this.options.resolveLaunch();
    const start = this.options.startConnection ?? AcpAgentConnection.start;
    // The agent may exit while `start` is still running (a failed initialize), before `connection` exists.
    let started: AcpAgentConnection | undefined;
    const connection = await start({
      agentId: this.state.agentId,
      title: this.state.title,
      command: launch.command,
      args: launch.args,
      cwd,
      // `op://` references in the agent's environment are resolved through the user's own 1Password CLI
      // for this launch only; one that cannot be resolved leaves its variable unset (row 3128).
      env: await resolveEnvSecretReferences(launch.env, sharedSecretResolver),
      installHint: launch.installHint,
      ...(launch.transport ? { transport: launch.transport } : {}),
      ...(this.options.terminal ? { terminal: this.options.terminal } : {}),
      ...(this.options.approvalPolicy ? { approvalPolicy: this.options.approvalPolicy } : {}),
      ...(this.options.mcpServers || this.handoffReader ? { mcpServers: [...(this.options.mcpServers ?? []), ...(this.handoffReader ? [this.handoffReader.server] : [])] } : {}),
      ...(this.options.additionalDirectories?.length ? { additionalDirectories: this.options.additionalDirectories } : {}),
      clientVersion: this.options.clientVersion,
      elicitation,
      ...(this.options.logger ? { logger: this.options.logger } : {}),
      ...(this.options.initializeTimeoutMs ? { initializeTimeoutMs: this.options.initializeTimeoutMs } : {}),
      ...(this.options.cancelGraceMs ? { cancelGraceMs: this.options.cancelGraceMs } : {}),
      ...(signal ? { signal } : {}),
      onExit: () => {
        if (started && this.connection === started) this.dropConnection();
      },
    });
    started = connection;
    if (this.closed) {
      await connection.close();
      throw new ExternalAgentError("crashed", `${this.title} was stopped for this task.`);
    }
    this.connection = connection;
    this.openSessionId = undefined;
    this.unsubscribeConnectionOptions?.();
    this.unsubscribeConnectionOptions = connection.onOptionsChanged?.(() => {
      if (this.connection !== connection) return;
      const snapshot = connection.sessionOptions;
      for (const listener of this.optionListeners) listener(snapshot);
    });
    this.reportedFacts = { loadSession: connection.capabilities.loadSession, image: connection.capabilities.image, steer: connection.capabilities.steer, compaction: connection.capabilities.kiroCompact, ...(connection.capabilities.kiro ? { taskPermissionModes: ["build", "yolo"] } : {}) };
    return connection;
  }

  private async ensureSession(
    connection: AcpAgentConnection,
    cwd: string,
    handlers: ExternalAgentTurnHandlers,
    signal: AbortSignal,
  ): Promise<string> {
    this.assertCurrentSession(connection, signal);
    if (this.openSessionId) return this.openSessionId;
    this.resumeFailed = false;
    const stored = this.state.acpSessionId;
    if (stored) {
      if (connection.capabilities.loadSession) {
        try {
          await connection.loadSession(stored, cwd, handlers, signal);
          this.assertCurrentSession(connection, signal);
          this.openSessionId = stored;
          await this.restoreSelectedOptions(connection, stored, handlers);
          return stored;
        } catch (error) {
          if (signal.aborted || this.closed || this.connection !== connection || !connection.isAlive) throw error;
          this.options.logger?.warn("External agent could not load its session", {
            agentId: this.state.agentId,
          });
        }
      }
      this.resumeFailed = true;
      handlers.onResumeFallback?.();
      handlers.onNotice(
        `${this.title} could not resume its previous session; it starts a new one with a bounded selection of the conversation.`,
      );
    }
    const sessionId = await connection.newSession(cwd, buildSessionMetaForOptions(connection.capabilities, this.state.selectedOptions));
    // A late session/new response after Stop must not attach to a dropped/newer connection.
    this.assertCurrentSession(connection, signal);
    this.state.acpSessionId = sessionId;
    this.state.cwd = cwd;
    this.openSessionId = sessionId;
    await this.restoreSelectedOptions(connection, sessionId, handlers);
    return sessionId;
  }

  /** Re-applies the user's earlier choices; one the live session no longer offers is skipped, not an error. */
  private async restoreSelectedOptions(
    connection: AcpAgentConnection,
    sessionId: string,
    handlers: ExternalAgentTurnHandlers,
  ): Promise<void> {
    const selected = this.state.selectedOptions;
    if (!selected) return;
    for (const [optionId, value] of Object.entries(selected)) {
      const offered = connection.sessionOptions.options.find((option) => option.id === optionId);
      if (!offered) {
        handlers.onNotice(`${this.title} no longer offers the option ${optionId}; your earlier choice (${value}) was skipped.`);
        continue;
      }
      if (offered.currentValue === value) continue;
      try {
        await connection.setOption(sessionId, optionId, value);
      } catch (error) {
        handlers.onNotice(`${this.title} no longer accepts ${offered.name} = ${value}; it keeps ${offered.currentValue}.`);
        this.options.logger?.warn("External agent rejected a stored option", { agentId: this.state.agentId });
        void error;
      }
    }
  }

  private assertCurrentSession(connection: AcpAgentConnection, signal: AbortSignal, sessionId?: string): void {
    if (signal.aborted || this.closed || this.connection !== connection || !connection.isAlive ||
      (sessionId !== undefined && this.openSessionId !== sessionId)) {
      throw new ExternalAgentError("crashed", `${this.title} no longer owns this session.`);
    }
  }

  private dropConnection(): void {
    this.appSession.reset();
    this.connection = undefined;
    this.openSessionId = undefined;
  }

  private scheduleIdleStop(): void {
    const connection = this.connection;
    if (this.closed || this.running || !connection?.isAlive) return;
    this.idle.schedule(Boolean(this.openSessionId && connection.capabilities.loadSession), () => {
      if (this.running || this.closed || this.connection !== connection) return;
      this.dropConnection();
      this.unsubscribeConnectionOptions?.();
      return connection.close();
    });
  }

  private clearIdleTimer(): void {
    this.idle.cancel();
  }
}
