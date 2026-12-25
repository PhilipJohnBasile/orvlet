// Drives the installed Claude Code command line tool through its own supported streaming protocol
// (`claude -p --input-format stream-json --output-format stream-json`, permission prompts answered
// over the control channel) when no ACP adapter is present (specs/external-agents.md, "Providers and
// protocols"). Orvlet never reads Claude's credentials: the tool uses its own login.
import { randomUUID } from "node:crypto";
import type { ExternalAgentCompactResult, ExternalAgentPromptBlock, ExternalAgentToolCallState, ExternalAgentTurnHandlers, ExternalAgentTurnResult } from "@orvlet/contracts";
import { asRecord } from "./acp-wire.js";
import { ExternalAgentProcess, type ExternalAgentExit, type ExternalAgentTransport } from "./agent-process.js";
import { handleClaudeControlPermission } from "./claude-control-permission.js";
import { claudeEffectiveModel, claudeOptionsFrom, claudeSettingsFor, EFFORT_LEVELS, validAutoCompactThreshold } from "./claude-options.js";
import { classifyClaudeCompactOutcome, classifyClaudeResultError, extractClaudeApiError, isClaudeApiErrorAssistantFrame } from "./claude-stream-errors.js";
import { claudeResultText, ClaudeSubagentTracker } from "./claude-subagent.js";
import { claudeTodoWritePlan, claudeToolUseToToolCall, claudeTurnUsage } from "./claude-tools.js";
import { ExternalAgentError } from "./errors.js";
import type { NativeProtocolDriver, NativeProtocolSession } from "./native-agent.js";
import { NativeOptionsState } from "./native-options.js";

const CANCEL_GRACE_MS = 10_000;
const START_TIMEOUT_MS = 30_000;

type ClaudePromptOutcome = {
  turn: ExternalAgentTurnResult;
  resultText?: string;
  sawCompactBoundary: boolean;
};

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

class ClaudeSession implements NativeProtocolSession {
  readonly optionState = new NativeOptionsState();
  readonly supportsNativeResume = true;
  sessionId = "";
  private process!: ExternalAgentTransport;
  private buffer = "";
  private closed = false;
  private title = "Claude Code";
  private readonly toolCalls = new Map<string, ExternalAgentToolCallState>();
  private readonly subagents = new ClaudeSubagentTracker();
  private readonly streamedMessages = new Set<string>();
  private currentStreamMessage: string | undefined;
  private readonly waiters = new Map<string, (response: Record<string, unknown>) => void>();
  private active:
    | {
        handlers: ExternalAgentTurnHandlers;
        controller: AbortController;
        done: (result: ClaudePromptOutcome | Error) => void;
        apiErrorCode?: string;
        apiErrorDetail?: string;
        sawCompactBoundary: boolean;
      }
    | undefined;

  get isAlive(): boolean {
    return !this.closed && !this.process.hasExited;
  }

  async open(input: Parameters<NativeProtocolDriver>[0]): Promise<void> {
    this.title = input.title;
    const autoCompactAfter = input.selectedOptions?.autoCompactAfter;
    if (autoCompactAfter !== undefined && !validAutoCompactThreshold(autoCompactAfter)) {
      throw new ExternalAgentError("protocol", "Claude's auto-compact threshold must be an integer from 100,000 to 1,000,000.");
    }
    // A new session gets an id chosen here, so it is known (and saved) before the first prompt.
    this.sessionId = input.resumeSessionId ?? randomUUID();
    const sessionArgs = input.resumeSessionId ? ["--resume", input.resumeSessionId] : ["--session-id", this.sessionId];
    const effectiveModel = claudeEffectiveModel(input.selectedOptions);
    const settings = claudeSettingsFor(input.selectedOptions);
    this.process = new ExternalAgentProcess({
      command: input.launch.command,
      args: [
        ...input.launch.args,
        "-p", "--input-format", "stream-json", "--output-format", "stream-json",
        "--verbose", "--include-partial-messages", "--permission-prompt-tool", "stdio",
        ...sessionArgs,
        // Earlier choices apply when the tool starts. Only a known effort level is ever passed.
        ...(effectiveModel && effectiveModel !== "default" ? ["--model", effectiveModel] : []),
        ...(settings ? ["--settings", settings] : []),
        ...(input.selectedOptions?.effort && EFFORT_LEVELS.has(input.selectedOptions.effort) ? ["--effort", input.selectedOptions.effort] : []),
        ...(autoCompactAfter !== undefined ? ["--autocompact", autoCompactAfter] : []),
      ],
      cwd: input.cwd,
      env: input.launch.env,
      onStdout: (chunk) => this.receive(chunk),
      onExit: (exit) => this.onExit(exit),
    });
    const onAbort = () => void this.close();
    input.signal.addEventListener("abort", onAbort, { once: true });
    try {
      // The control channel answers without a model call: this proves the CLI started and speaks the protocol.
      const initialized = await this.control({ subtype: "initialize" }, START_TIMEOUT_MS);
      const catalog = claudeOptionsFrom(asRecord(asRecord(initialized).response), input.selectedOptions);
      this.optionState.replace(catalog.options, catalog.commands);
    } catch (error) {
      const exit = this.process.exit;
      await this.close();
      if (exit && this.process.isCommandNotFound(exit)) {
        throw new ExternalAgentError("not_installed", `${input.title} is not installed on this computer. ${input.launch.installHint}`);
      }
      if (error instanceof ExternalAgentError) throw error;
      throw new ExternalAgentError("protocol", `${input.title} did not answer. ${error instanceof Error ? error.message : ""}`.trim());
    } finally {
      input.signal.removeEventListener("abort", onAbort);
    }
  }

  /** Claude reads model and effort when it starts, so a change restarts it and resumes the same session. */
  async setOption(optionId: string, value: string): Promise<{ restart: boolean }> {
    if (optionId === "effort" && !EFFORT_LEVELS.has(value)) throw new ExternalAgentError("protocol", `${this.title} does not offer the effort ${value}.`);
    if (optionId === "fast" && value !== "on" && value !== "off") throw new ExternalAgentError("protocol", `${this.title} does not offer the fast mode ${value}.`);
    if (optionId === "thinking" && value !== "adaptive" && value !== "off") throw new ExternalAgentError("protocol", `${this.title} does not offer the thinking setting ${value}.`);
    return { restart: true };
  }

  async compactContext(): Promise<ExternalAgentCompactResult> {
    if (!this.isAlive) {
      return { supported: false, message: `${this.title} is not running; send a message first so its context is loaded, then compact.` };
    }
    if (!this.optionState.snapshot().commands.some((command) => command.name.replace(/^\//u, "") === "compact")) {
      return { supported: false, message: `${this.title} does not advertise a context compaction command.` };
    }
    const assistantChunks: string[] = [];
    const outcome = await this.runPrompt({
      prompt: [{ type: "text", text: "/compact" }],
      handlers: {
        onUpdate: (update) => { if (update.type === "text") assistantChunks.push(update.text); },
        onNotice: () => undefined,
        requestPermission: async () => "reject",
      },
      signal: new AbortController().signal,
    });
    if (outcome.turn.stopReason !== "end_turn") {
      throw new ExternalAgentError("agent_error", `${this.title} did not finish its context compaction command.`);
    }
    return classifyClaudeCompactOutcome({
      title: this.title,
      ...(outcome.resultText !== undefined ? { resultText: outcome.resultText } : {}),
      ...(assistantChunks.length > 0 ? { assistantText: assistantChunks.join("") } : {}),
      sawCompactBoundary: outcome.sawCompactBoundary,
    });
  }

  private write(message: Record<string, unknown>): void {
    this.process.write(`${JSON.stringify(message)}\n`);
  }

  private control(request: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(requestId);
        reject(new ExternalAgentError("timeout", `${this.title} did not answer.`));
      }, timeoutMs);
      timer.unref?.();
      this.waiters.set(requestId, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      this.write({ type: "control_request", request_id: requestId, request });
    });
  }

  async prompt(input: { prompt: ExternalAgentPromptBlock[]; handlers: ExternalAgentTurnHandlers; signal: AbortSignal }): Promise<ExternalAgentTurnResult> {
    return (await this.runPrompt(input)).turn;
  }

  private async runPrompt(input: {
    prompt: ExternalAgentPromptBlock[];
    handlers: ExternalAgentTurnHandlers;
    signal: AbortSignal;
  }): Promise<ClaudePromptOutcome> {
    if (this.active) throw new ExternalAgentError("protocol", "A prompt is already running for this task.");
    this.subagents.beginPrompt();
    const finished = new Promise<ClaudePromptOutcome | Error>((resolve) => {
      this.active = { handlers: input.handlers, controller: new AbortController(), done: resolve, sawCompactBoundary: false };
    });
    const active = this.active!;
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      active.controller.abort();
      try {
        this.write({ type: "control_request", request_id: randomUUID(), request: { subtype: "interrupt" } });
      } catch {
        // The input is closed already.
      }
      const grace = setTimeout(() => {
        active.done({ turn: { stopReason: "cancelled" }, sawCompactBoundary: active.sawCompactBoundary });
        void this.close();
      }, CANCEL_GRACE_MS);
      grace.unref?.();
      void finished.finally(() => clearTimeout(grace));
    };
    if (input.signal.aborted) {
      this.active = undefined;
      return { turn: { stopReason: "cancelled" }, sawCompactBoundary: false };
    }
    input.signal.addEventListener("abort", cancel, { once: true });
    try {
      this.write({
        type: "user",
        session_id: this.sessionId,
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: input.prompt.map((block) =>
            block.type === "text"
              ? { type: "text", text: block.text }
              : { type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } },
          ),
        },
      });
      const outcome = await finished;
      if (outcome instanceof Error) {
        if (cancelled) return { turn: { stopReason: "cancelled" }, sawCompactBoundary: active.sawCompactBoundary };
        throw outcome;
      }
      return cancelled ? { turn: { stopReason: "cancelled" }, sawCompactBoundary: active.sawCompactBoundary } : outcome;
    } finally {
      input.signal.removeEventListener("abort", cancel);
      active.controller.abort();
      if (this.active === active) this.active = undefined;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.active?.controller.abort();
    this.active?.done({ turn: { stopReason: "cancelled" }, sawCompactBoundary: this.active.sawCompactBoundary });
    await this.process.stop();
  }

  private onExit(exit: ExternalAgentExit): void {
    for (const resolve of this.waiters.values()) resolve({ subtype: "error", error: "exited" });
    this.waiters.clear();
    if (this.active && !this.closed) {
      const tail = this.process.stderrTail(800);
      this.active.done(
        new ExternalAgentError("crashed", `${this.title} stopped unexpectedly (exit code ${exit.code ?? "unknown"}).${tail ? ` Its last output: ${tail}` : ""}`),
      );
    }
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      try {
        this.onMessage(asRecord(message));
      } catch {
        // One malformed message must not end the session.
      }
    }
  }

  private onMessage(message: Record<string, unknown>): void {
    const parentToolUseId = text(message.parent_tool_use_id);
    switch (message.type) {
      case "control_response": {
        const response = asRecord(message.response);
        const waiter = this.waiters.get(String(response.request_id));
        if (waiter) {
          this.waiters.delete(String(response.request_id));
          waiter(response);
        }
        return;
      }
      case "control_request":
        void handleClaudeControlPermission({ message, toolCalls: this.toolCalls, active: this.active, write: (payload) => this.write(payload) });
        return;
      case "stream_event":
        // Nested subagent deltas stay inside the child view and never leak into parent text.
        if (!parentToolUseId) this.onStreamEvent(asRecord(message.event));
        return;
      case "system":
        if (!parentToolUseId && message.subtype === "compact_boundary" && this.active) {
          this.active.sawCompactBoundary = true;
        }
        return;
      case "assistant":
        if (parentToolUseId) {
          if (isClaudeApiErrorAssistantFrame(message)) return;
          const nestedSession = text(message.session_id);
          const child = this.subagents.onNestedAssistant(
            parentToolUseId,
            asRecord(message.message),
            nestedSession && nestedSession !== this.sessionId ? nestedSession : undefined,
          );
          if (child) this.active?.handlers.onUpdate({ type: "child", child });
          return;
        }
        if (isClaudeApiErrorAssistantFrame(message)) {
          this.rememberApiError(message);
          return;
        }
        this.onAssistant(asRecord(message.message));
        return;
      case "user":
        if (parentToolUseId) {
          const child = this.subagents.onNestedToolResults(parentToolUseId, asRecord(message.message));
          if (child) this.active?.handlers.onUpdate({ type: "child", child });
          return;
        }
        this.onToolResults(asRecord(message.message));
        return;
      case "result":
        if (!parentToolUseId) this.onResult(message);
        return;
      default:
        return;
    }
  }

  private onStreamEvent(event: Record<string, unknown>): void {
    const active = this.active;
    if (!active) return;
    if (event.type === "message_start") {
      this.currentStreamMessage = text(asRecord(event.message).id);
      return;
    }
    if (event.type !== "content_block_delta") return;
    const delta = asRecord(event.delta);
    if (delta.type === "text_delta" && text(delta.text)) {
      if (this.currentStreamMessage) this.streamedMessages.add(this.currentStreamMessage);
      active.handlers.onUpdate({ type: "text", text: delta.text as string });
    } else if (delta.type === "thinking_delta" && text(delta.thinking)) {
      active.handlers.onUpdate({ type: "reasoning", text: delta.thinking as string });
    }
  }

  private onAssistant(message: Record<string, unknown>): void {
    const active = this.active;
    if (!active) return;
    const streamed = this.streamedMessages.has(String(message.id));
    const content = Array.isArray(message.content) ? message.content : [];
    for (const raw of content) {
      const block = asRecord(raw);
      if (block.type === "text" && !streamed && text(block.text)) {
        active.handlers.onUpdate({ type: "text", text: block.text as string });
      } else if (block.type === "tool_use") {
        const subagentChildren = this.subagents.onParentToolUse(block);
        if (subagentChildren) {
          for (const child of subagentChildren) active.handlers.onUpdate({ type: "child", child });
          continue;
        }
        const toolCall = claudeToolUseToToolCall(block);
        if (!toolCall) continue;
        const planEntries = claudeTodoWritePlan(block);
        if (planEntries) {
          if (planEntries.length > 0 || Array.isArray(asRecord(block.input).todos)) {
            active.handlers.onUpdate({ type: "plan", entries: planEntries });
          }
          continue;
        }
        this.toolCalls.set(toolCall.id, toolCall);
        active.handlers.onUpdate({ type: "tool_call", toolCall });
      }
    }
  }

  private onToolResults(message: Record<string, unknown>): void {
    const active = this.active;
    if (!active || !Array.isArray(message.content)) return;
    for (const raw of message.content) {
      const block = asRecord(raw);
      if (block.type !== "tool_result") continue;
      const settledChild = this.subagents.onParentToolResult(block);
      if (settledChild) {
        active.handlers.onUpdate({ type: "child", child: settledChild });
        continue;
      }
      const known = this.toolCalls.get(String(block.tool_use_id));
      if (!known) continue;
      const output = claudeResultText(block.content);
      const next: ExternalAgentToolCallState = {
        ...known,
        status: block.is_error === true ? "failed" : "completed",
        content: output ? [...known.content, { type: "text", text: output }] : known.content,
      };
      this.toolCalls.set(next.id, next);
      active.handlers.onUpdate({ type: "tool_call", toolCall: next });
    }
  }

  private rememberApiError(message: Record<string, unknown>): void {
    const active = this.active;
    if (!active) return;
    const { code, detail } = extractClaudeApiError(message);
    if (code) active.apiErrorCode = code;
    if (detail) active.apiErrorDetail = detail;
  }

  private onResult(message: Record<string, unknown>): void {
    const active = this.active;
    if (!active) return;
    if (message.is_error === true) {
      return active.done(classifyClaudeResultError({
        title: this.title, message,
        ...(active.apiErrorCode ? { fallbackCode: active.apiErrorCode } : {}),
        ...(active.apiErrorDetail ? { fallbackDetail: active.apiErrorDetail } : {}),
      }));
    }
    const usage = claudeTurnUsage(message);
    const resultText = text(message.result);
    active.done({
      turn: { stopReason: message.subtype === "error_max_turns" ? "max_turn_requests" : "end_turn", ...(usage ? { usage } : {}) },
      ...(resultText !== undefined ? { resultText } : {}),
      sawCompactBoundary: active.sawCompactBoundary,
    });
  }
}

export const claudeStreamDriver: NativeProtocolDriver = async (input) => {
  const session = new ClaudeSession();
  await session.open(input);
  return session;
};
