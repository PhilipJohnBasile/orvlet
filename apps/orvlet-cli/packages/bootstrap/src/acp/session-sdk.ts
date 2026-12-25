// The SDK host-control side of one ACP session (specs/sdk-host-control.md): the hook-run stream,
// the background-task tree, runtime MCP control, deferred tool decisions, context usage, capabilities,
// the effective configuration, appended context and forks. The session owns the turn; this class
// reads the app and the session's events and never starts a turn.
import { randomUUID } from "node:crypto";
import { SessionEventType, type SessionEvent, type SessionId } from "@orvlet/contracts";
import {
  buildContextUsageReport,
  type AcpIsolation,
  type ContextUsageReport,
  type EffectiveConfiguration,
  type MeasuredContext,
} from "./introspection.js";
import { AcpError, AcpErrorCode } from "./protocol.js";
import type { AcpApp } from "./session-app.js";
import { internalSessionError } from "./session-errors.js";
import { isMainTurnModelEvent } from "./session-updates.js";
import { TaskTracker, type TaskTrackerOptions, type TaskTreeSource } from "./task-tree.js";
import { asRecord } from "./tool-presentation.js";

const TASK_RELEVANT_EVENTS: ReadonlySet<string> = new Set([
  SessionEventType.SubagentSpawned,
  SessionEventType.SubagentStopped,
  SessionEventType.SubagentMessage,
  SessionEventType.BackgroundTaskStarted,
  SessionEventType.BackgroundTaskUpdated,
  SessionEventType.BackgroundTaskCompleted,
  SessionEventType.TurnStarted,
  SessionEventType.TurnComplete,
  SessionEventType.TurnError,
]);

/** What the SDK controls need of their session. */
export interface SdkControlsHost {
  readonly id: string;
  readonly app: AcpApp;
  isClosed(): boolean;
  isRunning(): boolean;
  notify(method: string, params: unknown): void;
}

export interface SessionReader {
  session(sessionId: string): Promise<import("@orvlet/contracts").SessionInfo | null>;
  messages(sessionId: string): Promise<import("@orvlet/contracts").MessageWithParts[]>;
}

export class SessionSdkControls {
  /** Sends task-tree snapshots and events to the client when it asked (row 1778). */
  private taskTracker: TaskTracker | undefined;
  /** Stream the lifecycle of every hook run to the client (`_meta.orvlet.hookEvents`, row 1758). */
  hookEvents = false;
  /** The context report of the last main model request of this process (row 1910). */
  private lastContext: MeasuredContext | undefined;

  constructor(
    private readonly host: SdkControlsHost,
    private readonly reader?: SessionReader,
  ) {}

  private open(): void {
    if (this.host.isClosed()) throw new AcpError(AcpErrorCode.ResourceNotFound, "The session is closed.");
  }

  /** Fed by every runtime event of the session. */
  observe(event: SessionEvent): void {
    if (event.type === SessionEventType.ModelComplete) this.noteContext(event);
    if (this.hookEvents) this.forwardHookEvent(event);
    if (this.taskTracker && TASK_RELEVANT_EVENTS.has(event.type)) this.taskTracker.kick();
  }

  close(): void {
    this.taskTracker?.stop();
  }

  /** A hook run's lifecycle for the client (row 1758): started, progress, completed, failed or blocked. */
  private forwardHookEvent(event: SessionEvent): void {
    const state =
      event.type === SessionEventType.HookRunStarted
        ? "started"
        : event.type === SessionEventType.HookRunProgress
          ? "progress"
          : event.type === SessionEventType.HookRunCompleted
            ? "completed"
            : event.type === SessionEventType.HookRunFailed
              ? "failed"
              : event.type === SessionEventType.HookRunBlocked
                ? "blocked"
                : undefined;
    if (!state) return;
    const payload = asRecord(event.payload);
    this.host.notify("_orvlet/hook/event", {
      sessionId: this.host.id,
      state,
      hookEvent: payload.hookEventName,
      hookRunId: payload.hookRunId,
      hookSource: payload.hookSource,
      ...(typeof payload.toolName === "string" ? { toolName: payload.toolName } : {}),
      ...(typeof payload.toolCallId === "string" ? { toolCallId: payload.toolCallId } : {}),
      ...(typeof payload.outcome === "string" ? { outcome: payload.outcome } : {}),
      ...(typeof payload.durationMs === "number" ? { durationMs: payload.durationMs } : {}),
      ...(typeof payload.blockReason === "string" ? { blockReason: payload.blockReason } : {}),
      ...(typeof payload.errorMessage === "string" ? { errorMessage: payload.errorMessage } : {}),
    });
  }

  private taskSource(): TaskTreeSource {
    return {
      session: async (id) => (await this.reader?.session(id)) ?? null,
      messages: async (id) => (await this.reader?.messages(id)) ?? [],
      events: async (id) => (await this.host.app.runtime.getSessionEventStore?.()?.getEvents(id as SessionId)) ?? [],
      rootProjection: async () => (await this.host.app.runtime.getProjection?.()) ?? undefined,
    };
  }

  /** Starts sending the background-task tree to the client (`_orvlet/tasks/*`, row 1778). */
  enableTaskEvents(options: TaskTrackerOptions): void {
    this.taskTracker?.stop();
    this.taskTracker = new TaskTracker(
      this.host.id,
      this.taskSource(),
      {
        snapshot: (tasks, revision) => this.host.notify("_orvlet/tasks/snapshot", { sessionId: this.host.id, revision, tasks }),
        event: (event) => this.host.notify("_orvlet/tasks/event", { sessionId: this.host.id, ...event }),
        text: (taskId, childSessionId, text) => this.host.notify("_orvlet/tasks/text", { sessionId: this.host.id, taskId, childSessionId, text }),
      },
      options,
    );
    this.taskTracker.kick();
  }

  /** The current task tree, rebuilt from the stored transcripts and the live projection. */
  async taskTree() {
    this.open();
    return await (this.taskTracker ?? new TaskTracker(this.host.id, this.taskSource(), { snapshot() {}, event() {}, text() {} }, { subagentText: false })).current();
  }

  /** Runtime MCP server control (row 1810); a failure becomes a protocol error with its reason. */
  async mcpControl(operation: string, args: unknown[]): Promise<unknown> {
    this.open();
    const control = this.host.app.runtime.mcpControl?.();
    if (!control) throw new AcpError(AcpErrorCode.InternalError, "This session cannot control MCP servers.");
    try {
      return await (control as unknown as Record<string, (...input: unknown[]) => Promise<unknown>>)[operation]!(...args);
    } catch (error) {
      if (error instanceof Error && error.name === "McpControlError") {
        const code = (error as Error & { code?: string }).code;
        throw new AcpError(
          code === "not_found" ? AcpErrorCode.ResourceNotFound : code === "invalid" ? AcpErrorCode.InvalidParams : code === "refused" ? AcpErrorCode.InvalidRequest : AcpErrorCode.InternalError,
          error.message,
          { reason: code ?? "failed" },
        );
      }
      throw internalSessionError(error);
    }
  }

  /** Deferred tool calls of this session (pending and decided), row 1828. */
  async deferredToolCalls() {
    this.open();
    await this.host.app.runtime.loadDeferredToolCalls?.();
    return this.host.app.runtime.listDeferredToolCalls?.() ?? [];
  }

  /** A person's decision for a pending deferred call; it applies once when the call is repeated. */
  async decideDeferred(toolCallId: string, decision: { decision: "allow" | "deny"; message?: string }) {
    this.open();
    await this.host.app.runtime.loadDeferredToolCalls?.();
    const decide = this.host.app.runtime.decideDeferredToolCall;
    if (!decide) throw new AcpError(AcpErrorCode.InternalError, "This session cannot hold deferred tool calls.");
    try {
      return decide.call(this.host.app.runtime, toolCallId, decision);
    } catch (error) {
      if (error instanceof Error && error.name === "DeferredToolError")
        throw new AcpError(
          (error as Error & { code?: string }).code === "not_found" ? AcpErrorCode.ResourceNotFound : AcpErrorCode.InvalidRequest,
          error.message,
        );
      throw internalSessionError(error);
    }
  }

  private noteContext(event: SessionEvent): void {
    const payload = asRecord(event.payload);
    if (!isMainTurnModelEvent(payload)) return;
    const usage = asRecord(payload.usage);
    const used = typeof usage.inputTokens === "number" ? usage.inputTokens : 0;
    const window = typeof payload.contextWindow === "number" ? payload.contextWindow : 0;
    if (used <= 0 || window <= 0) return;
    const detail = asRecord(payload.contextUsageDetail);
    this.lastContext = {
      usedTokens: used,
      windowTokens: window,
      ...(Array.isArray(payload.contextUsageBreakdown)
        ? { breakdown: payload.contextUsageBreakdown as Array<{ source: string; chars: number }> }
        : {}),
      ...(typeof payload.autoCompactThresholdTokens === "number"
        ? { autoCompactThresholdTokens: payload.autoCompactThresholdTokens }
        : "autoCompactThresholdTokens" in detail
          ? { autoCompactThresholdTokens: detail.autoCompactThresholdTokens as number | null }
          : {}),
      detail: {
        mcpTools: Array.isArray(detail.mcpTools) ? (detail.mcpTools as never) : [],
        deferredTools: Array.isArray(detail.deferredTools) ? (detail.deferredTools as never) : [],
        memoryFiles: Array.isArray(detail.memoryFiles) ? (detail.memoryFiles as never) : [],
      },
    };
  }

  /** Context-usage rows with stable ids (row 1910): a summary or the full report with its item lists. */
  async contextUsage(mode: "summary" | "full"): Promise<ContextUsageReport> {
    this.open();
    let measured = this.lastContext;
    if (!measured) {
      // A session opened from storage has made no request in this process: use its stored report.
      const stored = await this.host.app.readContextReportInput?.().catch(() => undefined);
      if (stored && stored.usedTokens > 0 && stored.windowTokens > 0)
        measured = {
          usedTokens: stored.usedTokens,
          windowTokens: stored.windowTokens,
          ...(stored.breakdown ? { breakdown: stored.breakdown as Array<{ source: string; chars: number }> } : {}),
        };
    }
    return buildContextUsageReport(measured, mode);
  }

  /** Models and plugins of the session; commands and subagents come from the folder (row 1910). */
  async capabilities(): Promise<{
    models: Array<{ provider: string; model: string; label: string; contextWindow?: number; current: boolean; disabledReason?: string }>;
    currentModel: string | undefined;
    plugins: Array<{ id: string; name: string; enabled: boolean }>;
    pluginLoadErrors: Array<{ code: string; message: string; pluginId?: string; path?: string }>;
  }> {
    this.open();
    const current = this.host.app.getModel?.();
    const models = (this.host.app.listModels?.() ?? []).map((option) => {
      const ref = option.ref as { providerId?: unknown; modelId?: unknown };
      const provider = String(ref.providerId ?? "");
      const model = String(ref.modelId ?? "");
      return {
        provider,
        model,
        label: option.label,
        ...(option.contextWindow ? { contextWindow: option.contextWindow } : {}),
        current: current === `${provider}/${model}` || current === model,
        ...(option.disabledReason ? { disabledReason: option.disabledReason } : {}),
      };
    });
    const outcome = await this.host.app.listPlugins?.().catch(() => undefined);
    return {
      models,
      currentModel: current,
      plugins: (outcome?.plugins ?? []).map((plugin) => ({
        id: String((plugin as { id?: unknown }).id ?? (plugin as { name?: unknown }).name ?? ""),
        name: String((plugin as { name?: unknown }).name ?? ""),
        enabled: (plugin as { enabled?: unknown }).enabled === true,
      })),
      pluginLoadErrors: (outcome?.diagnostics ?? [])
        .filter((diagnostic) => diagnostic.severity === "error")
        .map((diagnostic) => ({
          code: String(diagnostic.code),
          message: diagnostic.message,
          ...(diagnostic.pluginId ? { pluginId: diagnostic.pluginId } : {}),
          ...(diagnostic.path ? { path: diagnostic.path } : {}),
        })),
    };
  }

  /** What the session actually has (row 1902): tools, skills, MCP servers and the setting layers applied. */
  async effectiveConfiguration(isolation: AcpIsolation | undefined): Promise<EffectiveConfiguration> {
    this.open();
    const skills = await this.host.app.getSkillCatalog?.().catch(() => undefined);
    const servers = await this.host.app.listMcpServers?.().catch(() => ({}) as Record<string, { status: string }>);
    return {
      isolated: isolation !== undefined,
      settingSources: isolation?.settingSources ?? ["user", "project"],
      tools: [...(this.host.app.runtime.listToolNames?.() ?? [])].sort(),
      skills: (skills?.skills ?? []).map((skill) => skill.name).sort(),
      mcpServers: Object.entries(servers ?? {})
        .map(([name, status]) => ({ name, status: status.status }))
        .sort((left, right) => left.name.localeCompare(right.name)),
      mcpOnlyPassed: isolation?.mcp === "only-passed",
      subagents: this.inlineSubagents,
    };
  }

  /** In-code subagents of the session with their skills and instruction setting (set by the agent). */
  inlineSubagents: EffectiveConfiguration["subagents"] = [];

  /** Items join the transcript and the model's history; no turn, reply, title, suggestion or prompt hook (row 1856). */
  async appendContext(
    items: readonly import("@orvlet/core").AppendContextItem[],
  ): Promise<{ messageIds: string[] }> {
    this.open();
    if (this.host.isRunning())
      throw new AcpError(AcpErrorCode.InvalidRequest, "A prompt is running in this session; append context between prompts.");
    const append = this.host.app.runtime.appendContextItems;
    if (!append) throw new AcpError(AcpErrorCode.InternalError, "This session cannot take appended context.");
    try {
      return await append.call(this.host.app.runtime, items);
    } catch (error) {
      if (error instanceof Error && error.name === "AppendContextRefusedError")
        throw new AcpError(AcpErrorCode.InvalidParams, error.message);
      throw internalSessionError(error);
    }
  }

  async listTurns() {
    this.open();
    return (await this.host.app.runtime.listSessionTurns?.()) ?? [];
  }

  /**
   * Forks this session at an earlier message (row 1880). The new session is a copy of the kept
   * messages; this session keeps every message. Refused, with the reason, when the cut would drop
   * a turn that `expectDrop` does not name.
   */
  async forkAtMessage(input: {
    atMessageId?: string;
    throughTurn?: string;
    expectDrop: { turnIds: readonly string[] };
  }): Promise<{ sessionId: string; copiedMessageCount: number; droppedMessageIds: string[]; droppedTurnIds: string[] }> {
    this.open();
    if (this.host.isRunning())
      throw new AcpError(AcpErrorCode.InvalidRequest, "A prompt is running in this session; fork between prompts.");
    const fork = this.host.app.runtime.forkSessionAtMessageGuarded;
    if (!fork) throw new AcpError(AcpErrorCode.InternalError, "This session cannot be forked.");
    try {
      const result = await fork.call(this.host.app.runtime, { ...input, sourceCommandId: `acp-fork-${randomUUID()}` });
      return {
        sessionId: String(result.forkedSessionId),
        copiedMessageCount: result.copiedMessageCount,
        droppedMessageIds: result.droppedMessageIds,
        droppedTurnIds: result.droppedTurnIds,
      };
    } catch (error) {
      if (error instanceof Error && error.name === "ForkDropGuardError") {
        const refusal = (error as Error & { refusal?: { code: string; undeclaredTurnIds?: string[]; untouchedTurnIds?: string[] } }).refusal;
        throw new AcpError(AcpErrorCode.InvalidParams, error.message, {
          reason: refusal?.code ?? "refused",
          ...(refusal?.undeclaredTurnIds ? { undeclaredTurnIds: refusal.undeclaredTurnIds } : {}),
          ...(refusal?.untouchedTurnIds ? { untouchedTurnIds: refusal.untouchedTurnIds } : {}),
        });
      }
      throw internalSessionError(error);
    }
  }
}
