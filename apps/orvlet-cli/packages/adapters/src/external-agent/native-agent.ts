import { externalAgentRoomEligibility } from "@orvlet/shared/ai-capability-limits";
import { externalAgentCapabilities, type AiCapabilities } from "@orvlet/shared/ai-participants";
import { isCursorReadOnlyMode } from "@orvlet/shared/cursor-local";
// ExternalAgentPort over an agent's own supported protocol (specs/external-agents.md, "Providers and
// protocols"). One driver per protocol (Codex app-server, Claude stream-json, Pi RPC, Muse MSP); this
// class owns everything the drivers share: binding, working directory, idle stop and error mapping.
// It never looks at an agent id: the driver is chosen from the resolved command's protocol.
import type {
  ExternalAgentBindingData,
  ExternalAgentCompactResult,
  ExternalAgentOptionDiscovery,
  ExternalAgentRollbackTarget,
  ExternalAgentSessionBranch,
  ExternalAgentSessionOptions,
  ExternalAgentPort,
  ExternalAgentPromptBlock,
  ExternalAgentTurnHandlers,
  ExternalAgentTurnResult,
  ExternalAgentWorkingDirectory,
  ExternalAgentWorktree,
} from "@orvlet/contracts";
import type { ExternalAgentLogger } from "./acp-connection.js";
import type { ExternalAgentLaunch } from "./acp-external-agent.js";
import { ProviderIdleDeadline } from "./provider-idle-deadline.js";
import { ExternalAgentError, isExternalAgentError } from "./errors.js";
import { prepareExternalAgentWorkingDirectory } from "./external-agent-workdir.js";
import type { NativeOptionSurface } from "./native-options.js";

/** One running native-protocol session of an agent. */
export interface NativeProtocolSession extends Partial<NativeOptionSurface> {
  /** The agent's own session id, saved in the binding so the task can resume. */
  readonly sessionId: string;
  /** Protocol has a native resume operation even when it has no capability handshake. */
  readonly supportsNativeResume?: boolean;
  readonly textOnly?: boolean;
  /** True when the session enforces the read-only executionRole boundary. */
  readonly readOnly?: boolean;
  /** True when the driver could not resume a stored session id and fell back to a fresh one. */
  readonly resumeFailed?: boolean;
  /** True while the process is usable. */
  readonly isAlive: boolean;
  /** Capabilities reported by this live session (used by drivers like Cursor local runtime). */
  reportedCapabilities?(): AiCapabilities;
  prompt(input: {
    prompt: ExternalAgentPromptBlock[];
    handlers: ExternalAgentTurnHandlers;
    signal: AbortSignal;
  }): Promise<ExternalAgentTurnResult>;
  compactContext?(): Promise<ExternalAgentCompactResult>;
  /** The agent's own session fork, when its protocol has one (row 3102). */
  forkSession?(): Promise<{ sessionId: string; parentSessionId?: string }>;
  /** The agent's native checkpoint/turn rewind, when supported (WS-2F). */
  rewindSession?(target?: ExternalAgentRollbackTarget): Promise<ExternalAgentSessionBranch>;
  /** Discard native context; kept conversation is handed off on the next turn. */
  resetSession?(): Promise<{ sessionId: string }>;
  close(): Promise<void>;
}

export interface NativeProtocolStartInput {
  executionRole?: "text-only" | "read-only";
  launch: ExternalAgentLaunch;
  cwd: string;
  /** The stored native session id to resume, when any. */
  resumeSessionId?: string;
  /** The user's earlier choices (option id → value), applied when the tool starts or on its first turn. */
  selectedOptions?: Record<string, string>;
  title: string;
  agentId: string;
  clientVersion: string;
  logger?: ExternalAgentLogger;
  signal: AbortSignal;
  /** Reports a user-visible note (for example a session that could not be resumed). */
  notice(message: string): void;
  /** The agent's own project files are (not) trusted for this folder (row 3115); shown outside the work group. */
  folderTrust?(state: { trusted: boolean }): void;
}

export type NativeProtocolDriver = (input: NativeProtocolStartInput) => Promise<NativeProtocolSession>;

export interface NativeExternalAgentOptions {
  binding: ExternalAgentBindingData;
  workspacePath: string;
  resolveLaunch(): Promise<ExternalAgentLaunch>;
  driver: NativeProtocolDriver;
  createWorktree?: (signal: AbortSignal) => Promise<ExternalAgentWorktree>;
  directoryExists(path: string): Promise<boolean>;
  clientVersion: string;
  logger?: ExternalAgentLogger;
  idleTimeoutMs?: number;
}

const IDLE_HANDLERS: ExternalAgentTurnHandlers = {
  onUpdate: () => undefined,
  onNotice: () => undefined,
  requestPermission: async () => "cancelled",
};

export class NativeExternalAgent implements ExternalAgentPort, ExternalAgentOptionDiscovery {
  private state: ExternalAgentBindingData;
  private session: NativeProtocolSession | undefined;
  private lastReportedCapabilities: AiCapabilities | undefined;
  private resumeFailed = false;
  private readonly idle: ProviderIdleDeadline;
  private running = false;
  private closed = false;
  private readonly optionListeners = new Set<(options: ExternalAgentSessionOptions) => void>();
  private unsubscribeOptions: (() => void) | undefined;

  constructor(private readonly options: NativeExternalAgentOptions) {
    this.state = { ...options.binding };
    this.idle = new ProviderIdleDeadline(options.idleTimeoutMs, () => this.scheduleIdleStop());
  }

  capabilities() {
    const reported = this.session?.isAlive ? this.session.reportedCapabilities?.() : this.lastReportedCapabilities;
    const base = reported ?? externalAgentCapabilities(this.session?.isAlive ? "reported" : "assumed", {
      resume: this.session?.isAlive && this.session.supportsNativeResume === true,
    });
    return this.state.executionRole === "text-only" && this.session?.textOnly === true
      ? { ...base, tools: { ...base.tools, calling: "off" as const, acceptsMcpServer: false } }
      : base;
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

  markCompactionHandledForPrompt(promptAt: number): boolean {
    if (this.running || this.state.lastPromptAt !== promptAt) return false;
    this.state.compactionHandledForPromptAt = promptAt;
    return true;
  }

  sessionOptions(): ExternalAgentSessionOptions | undefined {
    return this.session?.isAlive ? this.session.optionState?.snapshot() : undefined;
  }

  /** Opens the session without a prompt so options can be loaded before the first message. */
  async discoverSessionOptions(): Promise<ExternalAgentSessionOptions> {
    if (this.closed) throw new ExternalAgentError("crashed", `${this.title} was stopped for this task.`);
    if (this.running) throw new ExternalAgentError("protocol", "Stop the running turn before loading the agent's options.");
    const cwd = this.state.worktree?.path ?? (this.state.useWorktree ? undefined : this.options.workspacePath);
    if (!cwd) throw new ExternalAgentError("protocol", `${this.title} reports its models once its worktree exists; send a message first, or turn off "Use a separate worktree".`);
    this.idle.cancel();
    this.running = true;
    try {
      await this.ensureSession({ cwd, signal: new AbortController().signal, handlers: IDLE_HANDLERS });
      return this.sessionOptions() ?? Promise.reject(new ExternalAgentError("protocol", `${this.title} did not report its options.`));
    } catch (error) {
      this.clearDeadSession();
      throw isExternalAgentError(error) ? error : new ExternalAgentError("agent_error", `${this.title}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
      this.scheduleIdleStop();
    }
  }

  async setSessionOption(optionId: string, value: string): Promise<ExternalAgentSessionOptions> {
    if (this.state.executionRole === "text-only" && optionId === "trust") throw new ExternalAgentError("protocol", "Text-only participants cannot change folder trust.");
    const session = this.session;
    if (!session?.isAlive || !session.optionState || !session.setOption) {
      throw new ExternalAgentError("protocol", `${this.title} is not running; send a message first so its options are loaded.`);
    }
    if (this.running) throw new ExternalAgentError("protocol", "Stop the running turn before changing the agent's options.");
    const option = session.optionState.find(optionId);
    if (!option) throw new ExternalAgentError("protocol", `${this.title} offers no option named ${optionId}.`);
    if (this.state.executionRole === "read-only" && option.category === "mode" && !isCursorReadOnlyMode(value)) {
      throw new ExternalAgentError("protocol", "Read-only sessions cannot switch to a write-capable mode.");
    }
    if (!option.allowCustom && !option.values.some((candidate) => candidate.id === value)) {
      throw new ExternalAgentError("protocol", `${this.title} does not offer the value ${value} for ${option.name}.`);
    }
    const { restart } = await this.idle.during(session.setOption(optionId, value));
    this.state.selectedOptions = { ...this.state.selectedOptions, [optionId]: value };
    const snapshot = session.optionState.snapshot();
    if (session.reportedCapabilities) this.lastReportedCapabilities = session.reportedCapabilities();
    // A tool that reads this choice only at start restarts now and resumes the same native session.
    if (restart) {
      this.idle.cancel();
      this.session = undefined;
      await session.close();
    }
    return snapshot;
  }

  subscribeSessionOptions(listener: (options: ExternalAgentSessionOptions) => void): () => void {
    this.optionListeners.add(listener);
    return () => this.optionListeners.delete(listener);
  }

  /** Row 3102: forks the agent's own session when the running driver supports it. */
  async forkSession(_cwd: string): Promise<import("@orvlet/contracts").ExternalAgentSessionBranch> {
    if (this.running) throw new ExternalAgentError("protocol", "Stop the running turn before forking the agent's session.");
    const session = this.session;
    if (!session?.isAlive || !session.forkSession) {
      return { native: false, message: `${this.title} cannot fork its own session; a fork starts from a summary of the conversation instead.` };
    }
    const forked = await this.idle.during(session.forkSession());
    this.state.acpSessionId = forked.parentSessionId ?? forked.sessionId;
    return { native: true, acpSessionId: forked.sessionId, message: `${this.title} forked its session.` };
  }

  /** Row 3102 / WS-2F: attempts native rewind when supported, otherwise starts a fresh session. */
  async rollbackSession(target?: ExternalAgentRollbackTarget): Promise<ExternalAgentSessionBranch> {
    if (this.running) throw new ExternalAgentError("protocol", "Stop the running turn before rolling back.");
    const session = this.session;
    if (session?.isAlive && session.rewindSession) {
      const branch = await this.idle.during(session.rewindSession(target));
      if (branch.native) {
        this.state.acpSessionId = branch.acpSessionId ?? session.sessionId;
        return branch;
      }
      delete this.state.acpSessionId;
      this.idle.cancel();
      this.session = undefined;
      await session.close();
      return branch;
    }
    if (session?.isAlive && session.resetSession) {
      const reset = await this.idle.during(session.resetSession());
      this.state.acpSessionId = reset.sessionId;
      return { native: false, reasonCode: "rewind_unsupported", acpSessionId: reset.sessionId, message: `${this.title} started a fresh native session; the kept conversation will be handed off.` };
    }
    delete this.state.acpSessionId;
    this.idle.cancel();
    this.session = undefined;
    await session?.close();
    return { native: false, reasonCode: "rewind_unsupported", message: `${this.title} no longer remembers earlier turns; it starts a fresh session.` };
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

  /** Row 3109: cleanly terminates the child process and starts a fresh native session without losing task history. */
  async restartSession(cwd: string, signal?: AbortSignal): Promise<{ sessionId?: string; message: string }> {
    if (this.closed) throw new ExternalAgentError("crashed", `${this.title} was stopped for this task.`);
    if (this.running) throw new ExternalAgentError("protocol", "Stop the running turn before restarting the agent session.");
    this.idle.cancel();
    this.running = true;
    const previous = this.session;
    this.session = undefined;
    this.unsubscribeOptions?.();
    this.unsubscribeOptions = undefined;
    delete this.state.acpSessionId;
    this.resumeFailed = false;
    try {
      await previous?.close();
      if (signal?.aborted || this.closed) return { message: `${this.title} stopped its previous session.` };
      if (cwd && (await this.options.directoryExists(cwd))) {
        const started = await this.ensureSession({ cwd, signal: signal ?? new AbortController().signal, handlers: IDLE_HANDLERS });
        if (started) {
          const snapshot = started.optionState?.snapshot();
          if (snapshot) for (const listener of this.optionListeners) listener(snapshot);
          return { sessionId: started.sessionId, message: `${this.title} restarted with a fresh session.` };
        }
      }
      return { message: `${this.title} stopped its previous session; the next turn starts a fresh session.` };
    } catch (error) {
      this.clearDeadSession();
      throw isExternalAgentError(error) ? error : new ExternalAgentError("agent_error", `${this.title}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
      this.scheduleIdleStop();
    }
  }

  async runTurn(input: {
    prompt: ExternalAgentPromptBlock[];
    freshStartPrompt?: ExternalAgentPromptBlock[];
    cwd: string;
    signal: AbortSignal;
    handlers: ExternalAgentTurnHandlers;
    onSessionReady?(binding: ExternalAgentBindingData): Promise<void>;
  }): Promise<ExternalAgentTurnResult> {
    if (this.closed) throw new ExternalAgentError("crashed", `${this.title} was stopped for this task.`);
    if (this.running) throw new ExternalAgentError("protocol", `${this.title} already has an operation in progress.`);
    this.idle.cancel();
    this.running = true;
    try {
      if (input.signal.aborted) return { stopReason: "cancelled" };
      const session = await this.ensureSession(input);
      if (!session) return { stopReason: "cancelled" };
      this.state.lastPromptAt = Math.max(Date.now(), (this.state.lastPromptAt ?? 0) + 1);
      this.state.lastTurnEndedAt = undefined;
      this.state.compactionHandledForPromptAt = undefined;
      if (input.onSessionReady) {
        try {
          await input.onSessionReady(this.binding());
        } catch (cause) {
          throw Object.assign(
            new ExternalAgentError("agent_error", `${this.title}: No prompt was sent because its session identity was not saved.`),
            { cause },
          );
        }
      }
      if (input.signal.aborted || this.closed || this.session !== session || !session.isAlive) {
        return { stopReason: "cancelled" };
      }
      const prompt = this.resumeFailed && input.freshStartPrompt ? input.freshStartPrompt : input.prompt;
      this.resumeFailed = false;
      const result = await session.prompt({ prompt, handlers: input.handlers, signal: input.signal });
      if (!input.signal.aborted && result.stopReason !== "cancelled" && result.stopReason !== "refusal") {
        this.state.lastTurnEndedAt = Math.max(Date.now(), this.state.lastPromptAt);
      }
      return result;
    } catch (error) {
      this.clearDeadSession();
      throw isExternalAgentError(error)
        ? error
        : new ExternalAgentError("agent_error", `${this.title}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
      this.scheduleIdleStop();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribeOptions?.();
    this.idle.cancel();
    const session = this.session;
    this.session = undefined;
    await session?.close();
  }

  async compactContext(): Promise<ExternalAgentCompactResult> {
    if (this.closed) throw new ExternalAgentError("crashed", `${this.title} was stopped for this task.`);
    if (this.running) throw new ExternalAgentError("protocol", "Stop the running turn before compacting this agent's context.");
    if (!this.state.acpSessionId) {
      return { supported: false, message: `${this.title} has no loaded context to compact yet.` };
    }
    this.idle.cancel();
    this.running = true;
    try {
      const session = await this.ensureSession({
        cwd: this.state.cwd ?? this.options.workspacePath,
        signal: new AbortController().signal,
        handlers: {
          onUpdate: () => undefined,
          onNotice: () => undefined,
          requestPermission: async () => "reject",
        },
      });
      if (!session?.compactContext) {
        return {
          supported: false,
          message: `${this.title} does not support context compaction.`,
        };
      }
      return await session.compactContext();
    } finally {
      this.running = false;
      this.scheduleIdleStop();
    }
  }

  private async ensureSession(input: {
    cwd: string;
    signal: AbortSignal;
    handlers: ExternalAgentTurnHandlers;
  }): Promise<NativeProtocolSession | undefined> {
    if (this.session?.isAlive) return this.session;
    this.session = undefined;
    const launch = await this.options.resolveLaunch();
    const stored = this.state.acpSessionId;
    const started = await this.options.driver({
      launch,
      ...(this.state.executionRole ? { executionRole: this.state.executionRole } : {}),
      cwd: input.cwd,
      ...(stored ? { resumeSessionId: stored } : {}),
      ...(this.state.selectedOptions ? { selectedOptions: { ...this.state.selectedOptions } } : {}),
      title: this.title,
      agentId: this.agentId,
      clientVersion: this.options.clientVersion,
      ...(this.options.logger ? { logger: this.options.logger } : {}),
      signal: input.signal,
      notice: (message) => input.handlers.onNotice(message),
      folderTrust: (state) => input.handlers.onFolderTrust?.(state),
    });
    if (this.state.executionRole === "text-only" && started.textOnly !== true) {
      await started.close();
      throw new ExternalAgentError("protocol", "This agent did not enforce the text-only role.");
    }
    if (this.state.executionRole === "read-only" && started.readOnly !== true) {
      await started.close();
      throw new ExternalAgentError("protocol", "This agent did not enforce the read-only role.");
    }
    if (this.closed || input.signal.aborted) {
      await started.close();
      return undefined;
    }
    this.session = started;
    this.lastReportedCapabilities = this.capabilities();
    if (started.resumeFailed) {
      this.resumeFailed = true;
      input.handlers.onResumeFallback?.();
    } else {
      this.resumeFailed = false;
    }
    if (this.state.executionRole === "text-only") {
      const eligibility = externalAgentRoomEligibility(this.capabilities());
      if (!eligibility.eligible) {
        this.session = undefined;
        await started.close();
        throw new ExternalAgentError("protocol", eligibility.reason);
      }
    }
    this.unsubscribeOptions?.();
    this.unsubscribeOptions = started.optionState?.subscribe(() => {
      const snapshot = started.optionState!.snapshot();
      for (const listener of this.optionListeners) listener(snapshot);
    });
    this.state.acpSessionId = started.sessionId;
    this.state.cwd = input.cwd;
    return started;
  }

  private clearDeadSession(): void {
    if (this.session && !this.session.isAlive) this.session = undefined;
  }

  private scheduleIdleStop(): void {
    const session = this.session;
    if (this.closed || this.running || !session?.isAlive) return;
    this.idle.schedule(Boolean(this.state.acpSessionId && this.capabilities().session.resume), () => {
      if (this.running || this.closed || this.session !== session) return;
      this.lastReportedCapabilities = this.capabilities();
      this.session = undefined;
      this.unsubscribeOptions?.();
      return session.close();
    });
  }
}
