/**
 * AG-UI 1.0 event → `ExternalAgentUpdate` translation for one run of one task
 * (specs/ag-ui-agents.md, "Event → timeline mapping"). Pure state machine: the caller feeds
 * validated events; this module decides what is this run's work (vs. replayed history), checks the
 * event sequence, applies state deltas to the task's mirror, and produces the updates, notices and
 * the turn result. Malformed input is reported through `report` and never rendered.
 */
import type {
  ExternalAgentInterrupt,
  ExternalAgentToolCallState,
  ExternalAgentTurnResult,
  ExternalAgentUpdate,
} from "@orvlet/contracts";
import { ExternalAgentError } from "./errors.js";
import type { AguiEvent, AguiEventOfType } from "@orvlet/shared/ag-ui";
import { applyAguiJsonPatch } from "@orvlet/shared/ag-ui";

/** Serialized state mirror larger than this is not kept (specs/ag-ui-agents.md, "State"). */
export const AGUI_MAX_STATE_CHARS = 1024 * 1024;

export interface AguiWireSink {
  update(update: ExternalAgentUpdate): void;
  notice(message: string): void;
  /** Sequence violations and schema rejections from the stream; bounded by the caller. */
  report(problem: string): void;
}

/** The task's state mirror, shared across runs of the port instance. */
export interface AguiStateMirror {
  state: unknown;
}

interface OpenTool {
  name: string;
  args: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses accumulated tool-call arguments: an object when they are valid JSON, else the raw text. */
function parsedArgs(args: string): unknown {
  if (!args.trim()) return {};
  try {
    return JSON.parse(args) as unknown;
  } catch {
    return args;
  }
}

/** Tool result content → the text shown in the timeline row (media becomes a placeholder). */
function resultText(content: string | unknown[]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!isRecord(part)) return "";
      switch (part.type) {
        case "text":
          return typeof part.text === "string" ? part.text : "";
        case "image":
          return "[image]";
        case "audio":
          return "[audio]";
        case "video":
          return "[video]";
        case "document":
          return "[document]";
        default:
          return "";
      }
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

function usageOf(entries: readonly { inputTokens?: number; outputTokens?: number; totalTokens?: number }[]): ExternalAgentTurnResult["usage"] {
  if (entries.length === 0) return undefined;
  let input = 0;
  let output = 0;
  let total = 0;
  let seen = false;
  for (const entry of entries) {
    if (entry.inputTokens !== undefined) { input += entry.inputTokens; seen = true; }
    if (entry.outputTokens !== undefined) { output += entry.outputTokens; seen = true; }
    if (entry.totalTokens !== undefined) { total += entry.totalTokens; seen = true; }
  }
  if (!seen) return undefined;
  if (total === 0) total = input + output;
  return { inputTokens: input, outputTokens: output, totalTokens: total };
}

/**
 * Translates the events of exactly one requested run. Events of other runs (thread-history
 * replay ahead of the requested run) and events before the requested `RUN_STARTED` are validated by
 * the caller and dropped here without rendering. The translator is created per run; the state
 * mirror it applies deltas to belongs to the port and outlives it.
 */
export class AguiRunTranslator {
  private phase: "awaiting" | "in_run" | "done" = "awaiting";
  private sawReplayRun = false;
  private readonly openMessages = new Set<string>();
  private readonly openReasoning = new Set<string>();
  private readonly tools = new Map<string, OpenTool>();

  constructor(
    private readonly runId: string,
    private readonly title: string,
    private readonly mirror: AguiStateMirror,
    private readonly sink: AguiWireSink,
  ) {}

  get awaitingStart(): boolean {
    return this.phase === "awaiting";
  }

  /** True when a RUN_ERROR arrives with no run id to scope it and no replayed run seen yet. */
  get ambiguousRunErrorIsOurs(): boolean {
    return this.phase === "awaiting" && !this.sawReplayRun;
  }

  /** Feeds one validated event; returns a turn result when the run reaches its terminal event. */
  accept(event: AguiEvent): ExternalAgentTurnResult | undefined {
    switch (event.type) {
      case "RUN_STARTED": {
        if (event.runId === this.runId) {
          this.phase = "in_run";
          this.openMessages.clear();
          this.openReasoning.clear();
          this.tools.clear();
        } else if (this.phase === "awaiting") {
          this.sawReplayRun = true; // thread history replayed ahead of the requested run
        }
        return undefined;
      }
      case "RUN_FINISHED": {
        if (event.runId !== this.runId || this.phase !== "in_run") return undefined;
        this.phase = "done";
        return this.finishRun(event);
      }
      case "RUN_ERROR": {
        // RUN_ERROR carries no run id: scoped to our run once it started, or before any run when
        // nothing else has opened (the "stream opens with RUN_ERROR" rejection path).
        if (this.phase === "in_run" || this.ambiguousRunErrorIsOurs) {
          this.phase = "done";
          throw this.runError(event);
        }
        return undefined;
      }
      default:
        break;
    }
    if (this.phase !== "in_run") return undefined; // replayed history: validated, never rendered
    this.acceptContent(event);
    return undefined;
  }

  private runError(event: AguiEventOfType<"RUN_ERROR">): ExternalAgentError {
    const authShaped = /auth/iu.test(event.code ?? "") || /auth/iu.test(event.message);
    if (authShaped) {
      return new ExternalAgentError(
        "auth_required",
        `${this.title} requires authorization. Orvlet does not sign in for other agents.`,
      );
    }
    return new ExternalAgentError("agent_error", `${this.title}: ${event.message}`);
  }

  private finishRun(event: AguiEventOfType<"RUN_FINISHED">): ExternalAgentTurnResult {
    const usage = usageOf(event.usage ?? []);
    const outcome = event.outcome;
    if (outcome?.type === "interrupt") {
      for (const interrupt of outcome.interrupts) {
        this.sink.update({ type: "interrupt", interrupts: [toWireInterrupt(interrupt)] });
      }
      return { stopReason: "end_turn", ...(usage ? { usage } : {}) };
    }
    if (outcome?.type === "cancelled") {
      this.sink.notice(`${this.title} ended the run without a result (cancelled).`);
      return { stopReason: "cancelled" };
    }
    if (outcome?.type === "success" && outcome.pendingToolCallIds && outcome.pendingToolCallIds.length > 0) {
      this.sink.notice(
        `${this.title} left ${outcome.pendingToolCallIds.length} tool call(s) for the application to answer; Orvlet does not run AG-UI tool calls.`,
      );
    }
    return { stopReason: "end_turn", ...(usage ? { usage } : {}) };
  }

  private acceptContent(event: Exclude<AguiEvent, AguiEventOfType<"RUN_STARTED" | "RUN_FINISHED" | "RUN_ERROR">>): void {
    switch (event.type) {
      case "TEXT_MESSAGE_START":
        this.openMessages.add(event.messageId);
        return;
      case "TEXT_MESSAGE_CONTENT": {
        if (!this.openMessages.has(event.messageId)) {
          this.sink.report(`text content for a message that was never opened (${event.type})`);
          return;
        }
        if (event.delta) this.sink.update({ type: "text", text: event.delta });
        return;
      }
      case "TEXT_MESSAGE_END": {
        if (!this.openMessages.has(event.messageId)) {
          this.sink.report(`text end for a message that was never opened (${event.type})`);
          return;
        }
        this.openMessages.delete(event.messageId);
        return;
      }
      case "TEXT_MESSAGE_CHUNK": {
        if (event.messageId !== undefined) this.openMessages.add(event.messageId);
        if (this.openMessages.size === 0) {
          this.sink.report("a text chunk with no message to continue");
          return;
        }
        if (event.delta) this.sink.update({ type: "text", text: event.delta });
        return;
      }
      case "REASONING_MESSAGE_START":
        this.openReasoning.add(event.messageId);
        return;
      case "REASONING_MESSAGE_CONTENT": {
        if (!this.openReasoning.has(event.messageId)) {
          this.sink.report(`reasoning content for a message that was never opened (${event.type})`);
          return;
        }
        if (event.delta) this.sink.update({ type: "reasoning", text: event.delta });
        return;
      }
      case "REASONING_MESSAGE_END": {
        if (!this.openReasoning.has(event.messageId)) {
          this.sink.report(`reasoning end for a message that was never opened (${event.type})`);
          return;
        }
        this.openReasoning.delete(event.messageId);
        return;
      }
      case "REASONING_MESSAGE_CHUNK": {
        if (event.messageId !== undefined) this.openReasoning.add(event.messageId);
        if (this.openReasoning.size === 0) {
          this.sink.report("a reasoning chunk with no message to continue");
          return;
        }
        if (event.delta) this.sink.update({ type: "reasoning", text: event.delta });
        return;
      }
      case "REASONING_START":
      case "REASONING_END":
      case "STEP_STARTED":
      case "STEP_FINISHED":
      case "MESSAGES_SNAPSHOT":
      case "ACTIVITY_SNAPSHOT":
      case "ACTIVITY_DELTA":
      case "RAW":
      case "CUSTOM":
      case "REASONING_ENCRYPTED_VALUE":
      case "SUBAGENT_STARTED":
      case "SUBAGENT_FINISHED":
      case "SUBAGENT_ERROR":
        return; // validated, deliberately not rendered (specs/ag-ui-agents.md)
      case "TOOL_CALL_START":
        if (this.tools.has(event.toolCallId)) {
          this.sink.report(`a tool call opened twice (${event.toolCallId})`);
          return;
        }
        this.tools.set(event.toolCallId, { name: event.toolCallName, args: "" });
        return;
      case "TOOL_CALL_ARGS": {
        const tool = this.tools.get(event.toolCallId);
        if (!tool) {
          this.sink.report(`tool arguments for a call that was never started (${event.toolCallId})`);
          return;
        }
        tool.args += event.delta;
        return;
      }
      case "TOOL_CALL_END": {
        const tool = this.tools.get(event.toolCallId);
        if (!tool) {
          this.sink.report(`tool end for a call that was never started (${event.toolCallId})`);
          return;
        }
        this.emitTool(event.toolCallId, tool, { status: "in_progress" });
        return;
      }
      case "TOOL_CALL_CHUNK": {
        if (event.toolCallId === undefined) {
          const open = [...this.tools.entries()].pop();
          if (!open) {
            this.sink.report("a tool chunk with no call to continue");
            return;
          }
          if (event.delta) open[1].args += event.delta;
          this.emitTool(open[0], open[1], { status: "in_progress" });
          return;
        }
        let tool = this.tools.get(event.toolCallId);
        if (!tool) {
          if (event.toolCallName === undefined) {
            this.sink.report(`a tool chunk for a call that was never started (${event.toolCallId})`);
            return;
          }
          tool = { name: event.toolCallName, args: "" };
          this.tools.set(event.toolCallId, tool);
        }
        if (event.delta) tool.args += event.delta;
        this.emitTool(event.toolCallId, tool, { status: "in_progress" });
        return;
      }
      case "TOOL_CALL_RESULT": {
        const tool = this.tools.get(event.toolCallId);
        if (!tool) {
          this.sink.report(`a result for a tool call that was never started (${event.toolCallId})`);
          return;
        }
        const text = resultText(event.content);
        this.emitTool(event.toolCallId, tool, {
          status: "completed",
          content: text,
          rawOutput: typeof event.content === "string" ? event.content : text,
        });
        this.tools.delete(event.toolCallId);
        return;
      }
      case "STATE_SNAPSHOT": {
        this.mirror.state = serializedWithin(event.snapshot) ? event.snapshot : undefined;
        this.sink.update({ type: "state", mode: "snapshot", state: event.snapshot });
        return;
      }
      case "STATE_DELTA": {
        if (this.mirror.state === undefined) {
          this.sink.notice(`State update from ${this.title} could not be applied; waiting for a new state snapshot.`);
          return;
        }
        const applied = applyAguiJsonPatch(this.mirror.state, event.delta);
        if (!applied.ok) {
          this.mirror.state = undefined; // drop the mirror: the next run sends no state for a resync
          this.sink.notice(`State update from ${this.title} could not be applied (${applied.problem}); waiting for a new state snapshot.`);
          return;
        }
        this.mirror.state = serializedWithin(applied.state) ? applied.state : undefined;
        this.sink.update({ type: "state", mode: "delta", state: applied.state, ops: event.delta });
        return;
      }
      default:
        return;
    }
  }

  private emitTool(
    toolCallId: string,
    tool: OpenTool,
    change: { status: ExternalAgentToolCallState["status"]; content?: string; rawOutput?: unknown },
  ): void {
    const toolCall: ExternalAgentToolCallState = {
      id: toolCallId,
      title: tool.name,
      kind: "other", // AG-UI carries no kind; Orvlet never guesses one
      status: change.status,
      content: change.content !== undefined ? [{ type: "text", text: change.content }] : [],
      locations: [],
      rawInput: parsedArgs(tool.args),
      ...(change.rawOutput !== undefined ? { rawOutput: change.rawOutput } : {}),
    };
    this.sink.update({ type: "tool_call", toolCall });
  }
}

function toWireInterrupt(interrupt: { id: string; reason: string; message?: string; toolCallId?: string }): ExternalAgentInterrupt {
  return {
    id: interrupt.id,
    reason: interrupt.reason,
    ...(interrupt.message !== undefined ? { message: interrupt.message } : {}),
    ...(interrupt.toolCallId !== undefined ? { toolCallId: interrupt.toolCallId } : {}),
  };
}

function serializedWithin(value: unknown): boolean {
  try {
    return (JSON.stringify(value) ?? "").length <= AGUI_MAX_STATE_CHARS;
  } catch {
    return false;
  }
}
