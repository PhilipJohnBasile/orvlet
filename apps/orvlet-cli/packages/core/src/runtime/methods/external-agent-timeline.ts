import { externalTasteAttribution } from "./taste-reply-attribution.js";
import { requestExternalAgentForm } from "./external-agent-form.js";
import { SessionEventType, createMessageId, createPartId } from "../deps.js";
import type {
  ExternalAgentChildState, ExternalAgentInterrupt, ExternalAgentElicitationAnswer,
  ExternalAgentElicitationRequest, ExternalAgentPermissionAnswer, ExternalAgentPermissionRequest,
  ExternalAgentSessionNotice, ExternalAgentToolCallState, ExternalAgentUpdate,
  ExternalAgentUsageLimitsSnapshot,
} from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import { applyExternalAgentChildUpdate, settleOpenExternalAgentChildren, type TrackedExternalChildRow } from "./external-agent-child-rows.js";
import {
  AGUI_INTERRUPT_LINES, boundedExternalAgentInterruptLine, completeExternalAgentToolRow,
  externalAgentStreamingPayload, scheduleExternalAgentToolRow, startExternalAgentToolRow,
} from "./external-agent-state-rows.js";
import {
  applyExternalAgentBackgroundJobUpdate, applyExternalAgentGoalUpdate,
  applyExternalAgentPlanUpdate, applyExternalAgentStateUpdate,
} from "./external-agent-telemetry-rows.js";
import {
  describeExternalAgentToolRow,
  externalAgentToolOutcome,
  type ExternalAgentToolOutcome,
} from "./external-agent-tool-mapping.js";
import type {
  Lane, AssistantStep, ToolRow, ExternalAgentTimelineContext,
} from "./external-agent-timeline-types.js";
import { requestExternalAgentPermission, requestExternalAgentElicitation } from "./external-agent-permission.js";
import { persistExternalAgentToolRow } from "./external-agent-tool-row.js";

// Maps one external agent turn onto Orvlet's timeline (specs/external-agents.md, "Updates →
// timeline", "Provider-reported child tasks (row 3103)", and "Approvals"): the same session events
// the model loop emits (so the live v4 projection renders them) and the same persisted message parts
// (so a cold resume renders them). Every step goes through one ordered queue.
export class ExternalAgentTimeline {
  private queue: Promise<void> = Promise.resolve();
  private failure: unknown;
  private finished = false;
  private step: AssistantStep | undefined;
  private lane: Lane | undefined;
  private readonly tools = new Map<string, ToolRow>();
  private readonly children = new Map<string, TrackedExternalChildRow>();
  private planCount = 0;
  private stateCount = 0;
  private responseText = "";
  toolCallCount = 0;
  historyRoundCount = 0;
  lastUsage: { used: number; size: number } | undefined;
  lastUsageLimits: ExternalAgentUsageLimitsSnapshot | undefined;

  constructor(
    private readonly runtime: AgentRuntimeInternal,
    private readonly context: ExternalAgentTimelineContext,
  ) {}

  get response(): string {
    return this.responseText;
  }

  /** Resolves when everything enqueued so far is written. */
  async drain(): Promise<void> {
    await this.queue;
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(async () => {
      try {
        await job();
      } catch (error) {
        this.failure ??= error;
        this.runtime.logger?.warn("External agent timeline update could not be saved", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "external_agent.timeline.save_failed",
          module: "core.runtime",
          status: "failed",
        });
      }
    });
    return this.queue;
  }

  onUpdate(update: ExternalAgentUpdate): void {
    if (this.finished) return;
    switch (update.type) {
      case "text":
      case "reasoning":
        void this.enqueue(() => this.appendText(update.type, update.text));
        return;
      case "tool_call":
        void this.enqueue(() => this.applyToolCall(update.toolCall));
        return;
      case "child":
        void this.enqueue(() => this.applyChild(update.child));
        return;
      case "plan":
        void this.enqueue(() => applyExternalAgentPlanUpdate(this.telemetryHost(), ++this.planCount, update.entries));
        return;
      case "goal":
        void this.enqueue(() => applyExternalAgentGoalUpdate(this.telemetryHost(), update.goal));
        return;
      case "background_job":
        void this.enqueue(() => applyExternalAgentBackgroundJobUpdate(this.telemetryHost(), update.job));
        return;
      case "usage":
        this.lastUsage = { used: update.used, size: update.size };
        return;
      case "usage_limits":
        this.lastUsageLimits = update.limits;
        return;
      case "state":
        void this.enqueue(() => applyExternalAgentStateUpdate(this.telemetryHost(), ++this.stateCount, update.mode, update.state));
        return;
      case "interrupt":
        void this.enqueue(() => this.applyInterrupt(update.interrupts));
        return;
    }
  }

  /** A note from Orvlet about the connection, shown as its own attributed text. */
  notice(message: string): void {
    void this.enqueue(async () => {
      await this.closeLane();
      if (this.step && (this.step.text || this.step.hasTools)) await this.finishStep();
      await this.appendText("text", `_Orvlet: ${message}_`);
      await this.closeLane();
      await this.finishStep();
    });
  }

  /** Live turn-level notices beside the persisted text: a stored session that could not be resumed (row 3227), the agent's project files (not) trusted (row 3115). */
  resumeFallback(): void { this.liveNotice(SessionEventType.ExternalAgentResumeFallback, {}); }
  folderTrust(trusted: boolean): void { this.liveNotice(SessionEventType.ExternalAgentFolderTrust, { trusted }); }

  private liveNotice(type: SessionEventType, extra: Record<string, unknown>): void { void this.enqueue(() => this.emit(type, { agentTitle: this.context.agentTitle, ...extra })); }

  /** A session notice the agent itself sent (specs/external-agents.md, "Session notices"). */
  agentNotice(notice: ExternalAgentSessionNotice): void {
    const label = notice.level === "info" ? "notice" : notice.level;
    void this.enqueue(async () => {
      await this.closeLane();
      if (this.step && (this.step.text || this.step.hasTools)) await this.finishStep();
      await this.appendText("text", `_${this.context.agentTitle} ${label}: ${notice.text}_`);
      await this.closeLane();
      await this.finishStep();
    });
  }

  async requestForm(request: { message: string; schema: unknown }, signal: AbortSignal) {
    return requestExternalAgentForm(this.runtime, this.context, request, signal, this.emit.bind(this));
  }

  async requestPermission(
    request: ExternalAgentPermissionRequest,
    signal: AbortSignal,
  ): Promise<ExternalAgentPermissionAnswer> {
    await this.enqueue(() => this.applyToolCall(request.toolCall));
    await this.drain();
    const row = this.tools.get(request.toolCall.id);
    return requestExternalAgentPermission(
      this.runtime,
      this.context,
      row,
      request,
      signal,
      this.emit.bind(this),
      this.notice.bind(this),
    );
  }

  async requestElicitation(
    request: ExternalAgentElicitationRequest,
    signal: AbortSignal,
  ): Promise<ExternalAgentElicitationAnswer> {
    await this.drain();
    return requestExternalAgentElicitation(
      this.runtime,
      this.context,
      request,
      signal,
      this.emit.bind(this),
      this.notice.bind(this),
    );
  }

  /** A tool row for work Orvlet did for the agent (the worktree). */
  async recordOrvletStep(
    toolName: string,
    input: Record<string, unknown>,
    outcome: ExternalAgentToolOutcome,
  ): Promise<void> {
    await this.enqueue(async () => {
      const step = await this.ensureStep();
      const row = await this.scheduleRow(step, `orvlet-${toolName}`, toolName, input);
      await this.completeRow(row, outcome);
    });
    await this.drain();
  }

  /** Closes streamed text and the assistant step; open tool and child rows end explicitly. */
  async finish(outcome: "success" | "cancelled" | "error"): Promise<void> {
    this.finished = true;
    await this.enqueue(async () => {
      await this.closeLane();
      await settleOpenExternalAgentChildren(
        this.context,
        this.children,
        outcome,
        this.childCallbacks(),
      );
      for (const row of this.tools.values()) {
        if (row.done) continue;
        if (outcome === "cancelled") {
          row.done = true;
          await this.emit(SessionEventType.ToolCallError, {
            toolCallId: row.id,
            error: { type: "tool_cancelled", code: "TOOL_CANCELLED", message: "Stopped." },
          });
          await persistExternalAgentToolRow(this.runtime, this.context, row, {
            success: false,
            output: "Stopped.",
          });
        } else {
          await this.completeRow(row, {
            success: false,
            output: `${this.context.agentTitle} did not report a result for this step.`,
          });
        }
      }
      await this.finishStep();
    });
    await this.drain();
    if (this.failure) {
      const failure = this.failure;
      this.failure = undefined;
      throw failure;
    }
  }

  private childCallbacks() {
    return {
      ensureStep: () => this.ensureStep(),
      closeLane: () => this.closeLane(),
      startRow: (row: ToolRow) => this.startRow(row),
      completeRow: (row: ToolRow, outcome: ExternalAgentToolOutcome) => this.completeRow(row, outcome),
      persistRow: (row: ToolRow, outcome: ExternalAgentToolOutcome) =>
        persistExternalAgentToolRow(this.runtime, this.context, row, outcome),
      emit: (type: SessionEventType, payload: unknown) => this.emit(type, payload),
      incrementToolCallCount: () => {
        this.toolCallCount += 1;
      },
    };
  }

  private applyChild(child: ExternalAgentChildState): Promise<void> {
    return applyExternalAgentChildUpdate(
      this.runtime,
      this.context,
      this.children,
      child,
      this.childCallbacks(),
    );
  }

  private async emit(type: SessionEventType, payload: unknown): Promise<void> {
    const event = this.runtime.createEvent(type, payload, this.context.traceContext);
    await this.runtime.appendEvent(event, this.context.traceContext);
    this.context.events.push(event);
  }

  private async ensureStep(): Promise<AssistantStep> {
    if (this.step) return this.step;
    const step: AssistantStep = {
      messageId: createMessageId(),
      created: Date.now(),
      hasTools: false,
      declarationIndex: 0,
    };
    await this.runtime.persistAssistantMessage(
      step.messageId,
      this.context.userMessageId,
      step.created,
      { ai: this.context.ai },
      this.context.traceContext,
    );
    this.historyRoundCount++;
    await this.runtime.persistPart({ id: createPartId(), sessionID: this.runtime.sessionId, messageID: step.messageId, type: "step-start", tasteAttribution: externalTasteAttribution() }, this.context.traceContext);
    this.step = step;
    return step;
  }

  private async appendText(lane: Lane, text: string): Promise<void> {
    if (!text) return;
    if (this.step?.hasTools && this.lane === undefined) await this.finishStep();
    if (this.lane !== lane) await this.closeLane();
    const step = await this.ensureStep();
    if (this.lane !== lane) {
      this.lane = lane;
      if (lane === "text") step.text ??= { id: createPartId(), text: "", start: Date.now() };
      else step.reasoning ??= { id: createPartId(), text: "", start: Date.now() };
      await this.streaming(`${lane}_start`, "");
    }
    const part = lane === "text" ? step.text : step.reasoning;
    if (part) part.text += text;
    if (lane === "text") this.responseText += text;
    await this.streaming(`${lane}_delta`, text);
  }

  private async streaming(kind: string, delta: string): Promise<void> {
    await this.emit(SessionEventType.ModelStreaming, externalAgentStreamingPayload(this.step?.messageId, kind, delta));
  }

  private async closeLane(): Promise<void> {
    if (!this.lane) return;
    const lane = this.lane;
    this.lane = undefined;
    await this.streaming(`${lane}_end`, "");
  }

  private async finishStep(): Promise<void> {
    const step = this.step;
    if (!step) return;
    this.step = undefined;
    const end = Date.now();
    if (step.reasoning?.text) {
      await this.runtime.persistPart(
        {
          id: step.reasoning.id,
          sessionID: this.runtime.sessionId,
          messageID: step.messageId,
          type: "reasoning",
          text: step.reasoning.text,
          time: { start: step.reasoning.start, end },
        },
        this.context.traceContext,
      );
    }
    if (step.text?.text) {
      await this.runtime.persistPart(
        {
          id: step.text.id,
          sessionID: this.runtime.sessionId,
          messageID: step.messageId,
          type: "text",
          text: step.text.text,
          time: { start: step.text.start, end },
        },
        this.context.traceContext,
      );
    }
    await this.runtime.persistAssistantMessage(
      step.messageId,
      this.context.userMessageId,
      step.created,
      { completed: end, finish: step.hasTools ? "tool-calls" : "stop", ai: this.context.ai },
      this.context.traceContext,
    );
  }

  private async scheduleRow(
    step: AssistantStep,
    agentToolCallId: string,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<ToolRow> {
    await this.closeLane();
    const row = await scheduleExternalAgentToolRow(
      this.runtime,
      this.context,
      step,
      agentToolCallId,
      toolName,
      input,
      (type, payload) => this.emit(type, payload),
    );
    this.tools.set(agentToolCallId, row);
    this.toolCallCount += 1;
    return row;
  }

  private startRow(row: ToolRow): Promise<void> {
    return startExternalAgentToolRow(this.runtime, this.context, row, this.emit.bind(this));
  }

  private completeRow(row: ToolRow, outcome: ExternalAgentToolOutcome): Promise<void> {
    return completeExternalAgentToolRow(this.runtime, this.context, row, outcome, (type, payload) =>
      this.emit(type, payload),
    );
  }

  private async applyToolCall(toolCall: ExternalAgentToolCallState): Promise<void> {
    let row = this.tools.get(toolCall.id);
    if (!row) {
      const step = await this.ensureStep();
      const described = describeExternalAgentToolRow(toolCall);
      row = await this.scheduleRow(step, toolCall.id, described.toolName, described.input);
    }
    if (row.done) return;
    if (toolCall.status === "in_progress") await this.startRow(row);
    if (toolCall.status === "completed" || toolCall.status === "failed") {
      await this.completeRow(row, externalAgentToolOutcome(toolCall, this.context.agentTitle));
    }
  }

  private telemetryHost() {
    return {
      ensureStep: () => this.ensureStep(),
      getRow: (key: string) => this.tools.get(key),
      scheduleRow: (step: AssistantStep, id: string, name: string, input: Record<string, unknown>) =>
        this.scheduleRow(step, id, name, input),
      startRow: (row: ToolRow) => this.startRow(row),
      completeRow: (row: ToolRow, outcome: ExternalAgentToolOutcome) => this.completeRow(row, outcome),
    };
  }

  private async applyInterrupt(interrupts: readonly ExternalAgentInterrupt[]): Promise<void> {
    await this.closeLane();
    if (this.step && (this.step.text || this.step.hasTools)) await this.finishStep();
    for (const interrupt of interrupts.slice(0, AGUI_INTERRUPT_LINES)) {
      const detail = interrupt.message ? `${interrupt.reason} — ${interrupt.message}` : interrupt.reason;
      await this.appendText("text", `_${this.context.agentTitle} is waiting for input: ${boundedExternalAgentInterruptLine(detail)}_`);
    }
    await this.closeLane();
    await this.finishStep();
  }
}

export type { ExternalAgentTimelineContext } from "./external-agent-timeline-types.js";
