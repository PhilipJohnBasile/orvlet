// Runtime session events → ACP `session/update` notifications for one session (specs/acp.md).
// Updates leave through one ordered queue, so an announcement that needs a file read (Write diffs)
// is still sent before the permission request and the result that follow it.
import { readFile, stat } from "node:fs/promises";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { currentAcpModeId } from "./modes.js";
import {
  filesOfToolResult,
  outcomeOfPermission,
  outcomeOfToolError,
  toolDisplayOf,
  toolMeta,
  type ToolOutcome,
} from "./tool-display.js";
import type { AcpSessionUpdate, AcpToolCallContent, AcpPlanEntry } from "./protocol.js";
import {
  absolutePathOf,
  announcementContent,
  asRecord,
  describeToolCall,
  editDiffContent,
  fence,
  PLAN_TOOL_NAMES,
  textContent,
  truncateText,
} from "./tool-presentation.js";
import {
  buildAcpV135PlanUpdateNotification,
  buildAcpV135SubagentRecordFromEvent,
} from "./v135.js";

const MAX_WRITE_DIFF_BYTES = 1_000_000;

interface KnownToolCall {
  toolName: string;
  input: unknown;
  diff: AcpToolCallContent[];
  announcement: AcpToolCallContent[];
  /** The first outcome reported for the call (a permission refusal is followed by a tool error). */
  outcome?: ToolOutcome;
}

export class AcpSessionUpdates {
  private queue: Promise<void> = Promise.resolve();
  private readonly toolCalls = new Map<string, KnownToolCall>();
  private streamedText = false;
  /** Set when the host interrupted the running turn; tool errors after it are `interrupted`. */
  private interrupted = false;
  /** The running turn; every update carries it as `_meta.orvlet.turnId` so hosts route events by turn. */
  private turnId: string | undefined;
  /** Monotonic per-session revision counter for ACP v1.35 `session/plan_update` notifications. */
  private planRevision = 0;

  constructor(
    private readonly sessionId: string,
    private readonly workingDirectory: string,
    private readonly send: (update: AcpSessionUpdate) => void,
    private readonly sendNotification?: (method: string, params: unknown) => void,
    private readonly workspaceIdentity?: string,
  ) {}

  setTurnId(turnId: string | undefined): void {
    this.turnId = turnId;
  }

  private stamp(update: AcpSessionUpdate, turnId: string | undefined): AcpSessionUpdate {
    if (!turnId) return update;
    const existing = (update as { _meta?: Record<string, unknown> })._meta;
    const orvlet = asRecord(existing?.orvlet);
    return { ...update, _meta: { ...existing, orvlet: { ...orvlet, turnId } } } as AcpSessionUpdate;
  }

  /** The host interrupted the running turn (`session/cancel`); cleared when the next turn starts. */
  setInterrupted(value: boolean): void {
    this.interrupted = value;
  }

  /** Resolves once every update enqueued so far has been written. */
  drain(): Promise<void> {
    return this.queue;
  }

  push(update: AcpSessionUpdate): void {
    this.enqueue(async () => [update]);
  }

  private enqueue(job: () => Promise<AcpSessionUpdate[]>): Promise<void> {
    // The turn is read when the update is queued: a turn that ends before the queue drains still
    // owns its late updates.
    const turnId = this.turnId;
    this.queue = this.queue.then(async () => {
      try {
        for (const update of await job()) this.send(this.stamp(update, turnId));
      } catch {
        // A presentation failure must never break the turn; the runtime state is unaffected.
      }
    });
    return this.queue;
  }

  /** Announces a tool call the client has not seen yet (for example a subagent's). */
  ensureAnnounced(toolCallId: string, toolName: string, input: unknown): Promise<void> {
    if (this.toolCalls.has(toolCallId)) return this.queue;
    return this.announce(toolCallId, toolName, input);
  }

  announcedContent(toolCallId: string): AcpToolCallContent[] {
    const known = this.toolCalls.get(toolCallId);
    return known ? [...known.announcement, ...known.diff] : [];
  }

  private announce(toolCallId: string, toolName: string, input: unknown): Promise<void> {
    const known: KnownToolCall = { toolName, input, diff: [], announcement: [] };
    this.toolCalls.set(toolCallId, known);
    return this.enqueue(async () => {
      if (PLAN_TOOL_NAMES.has(toolName)) {
        const legacy = planUpdate(input);
        if (toolName === "TodoWrite" && this.sendNotification) {
          const v135Plan = buildAcpV135PlanUpdateNotification(this.sessionId, this.planRevision, input);
          if (v135Plan) {
            this.planRevision += 1;
            this.sendNotification(v135Plan.method, v135Plan.params);
          }
        }
        return legacy;
      }
      known.announcement = announcementContent(toolName, input);
      const current =
        toolName === "Write" ? await readCurrentText(input, this.workingDirectory) : null;
      // A file that exists but cannot be shown (too large, not text) gets no diff rather than a
      // diff that pretends the file is new.
      known.diff =
        current === undefined ? [] : editDiffContent(toolName, input, this.workingDirectory, current);
      const presentation = describeToolCall(toolName, input, this.workingDirectory);
      return [
        {
          sessionUpdate: "tool_call",
          toolCallId,
          name: toolName,
          title: presentation.title,
          kind: presentation.kind,
          status: "pending",
          content: [...known.announcement, ...known.diff],
          locations: presentation.locations,
          rawInput: input,
          _meta: toolMeta(toolDisplayOf(toolName)),
        },
      ];
    });
  }

  private toolUpdate(
    toolCallId: string,
    build: (known: KnownToolCall) => AcpSessionUpdate | undefined,
  ): void {
    const known = this.toolCalls.get(toolCallId);
    if (!known || PLAN_TOOL_NAMES.has(known.toolName)) return;
    this.enqueue(async () => {
      const update = build(known);
      return update ? [update] : [];
    });
  }

  onEvent(event: SessionEvent): void {
    if (String(event.sessionId) !== this.sessionId) return;
    const payload = asRecord(event.payload);
    switch (event.type) {
      // Only the main turn's model calls are the agent's reply. Title, summary and review requests
      // are sidecars: their text must never reach the client as message chunks, and their request
      // must not reset the main turn's streaming state.
      case SessionEventType.ModelRequest:
        if (isMainTurnModelEvent(payload)) this.streamedText = false;
        return;
      case SessionEventType.ModelStreaming:
        return isMainTurnModelEvent(payload) ? this.onStreaming(payload) : undefined;
      case SessionEventType.ModelComplete:
        return isMainTurnModelEvent(payload) ? this.onModelComplete(payload) : undefined;
      case SessionEventType.ToolCallScheduled: {
        const toolCallId = String(payload.toolCallId ?? "");
        if (toolCallId && !this.toolCalls.has(toolCallId))
          void this.announce(toolCallId, String(payload.toolName ?? "tool"), payload.input);
        return;
      }
      case SessionEventType.ToolCallStarted:
        return this.toolUpdate(String(payload.toolCallId), (known) => ({
          sessionUpdate: "tool_call_update",
          toolCallId: String(payload.toolCallId),
          status: "in_progress",
          _meta: toolMeta(toolDisplayOf(known.toolName)),
        }));
      case SessionEventType.ToolCallProgress:
        return this.onProgress(payload);
      case SessionEventType.ToolCallResult:
        return this.onResult(payload);
      case SessionEventType.ToolCallError:
        return this.fail(
          String(payload.toolCallId),
          errorMessage(payload.error),
          outcomeOfToolError(payload.error, this.interrupted),
        );
      case SessionEventType.PermissionResolved:
        if (payload.decision === "deny")
          this.fail(
            String(payload.toolCallId),
            stringOr(payload.reason, "Permission denied"),
            outcomeOfPermission(payload.decision, payload.reason, payload.deniedByUser),
          );
        return;
      case SessionEventType.PermissionDenied:
        return this.fail(String(payload.toolCallId), stringOr(payload.reason, "Permission denied"), "denied");
      case SessionEventType.SessionModeChanged:
        this.push({
          sessionUpdate: "current_mode_update",
          currentModeId: currentAcpModeId({
            mode: String(payload.mode ?? "build"),
            planEnabled: payload.planEnabled === true,
          }),
        });
        return;
      case SessionEventType.DecisionReported:
        // The reply of `/decide` (specs/typed-decisions.md).
        if (typeof payload.summary === "string" && payload.summary)
          this.push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: payload.summary } });
        return;
      case SessionEventType.WorkingFolderReported:
        // The reply of `/cd` or `/pwd` (specs/core-slash-commands.md, "Working folder").
        if (typeof payload.summary === "string" && payload.summary)
          this.push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: payload.summary } });
        return;
      case SessionEventType.SessionTitleUpdated:
        if (typeof payload.title === "string" && payload.title.trim())
          this.push({
            sessionUpdate: "session_info_update",
            title: payload.title,
            updatedAt: event.timestamp.toISOString(),
          });
        return;
      case SessionEventType.SubagentSpawned:
      case SessionEventType.SubagentStopped:
        if (this.sendNotification) {
          const record = buildAcpV135SubagentRecordFromEvent(event, {
            parentSessionId: this.sessionId,
            workingDirectory: this.workingDirectory,
            ...(this.workspaceIdentity ? { workspaceIdentity: this.workspaceIdentity } : {}),
          });
          if (record) {
            void this.enqueue(async () => {
              this.sendNotification?.("session/subagent_update", record);
              return [];
            });
          }
        }
        return;
      default:
        return;
    }
  }

  private onStreaming(payload: Record<string, unknown>): void {
    const delta = typeof payload.delta === "string" ? payload.delta : "";
    if (!delta) return;
    const messageId = typeof payload.assistantMessageId === "string" ? payload.assistantMessageId : undefined;
    const content = { type: "text" as const, text: delta };
    if (payload.kind === "text_delta") {
      this.streamedText = true;
      this.push({ sessionUpdate: "agent_message_chunk", content, ...(messageId ? { messageId } : {}) });
    } else if (payload.kind === "reasoning_delta") {
      this.push({ sessionUpdate: "agent_thought_chunk", content, ...(messageId ? { messageId } : {}) });
    }
  }

  private onModelComplete(payload: Record<string, unknown>): void {
    if (!this.streamedText && typeof payload.content === "string" && payload.content.trim())
      this.push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: payload.content } });
    this.streamedText = false;
    const usage = asRecord(payload.usage);
    // Only the session's own main turns move its usage (a subagent session's turns carry a window too).
    const querySource = payload.querySource;
    const size = querySource === undefined || querySource === "main_turn" ? payload.contextWindow : undefined;
    const used = numberOr(usage.inputTokens) + numberOr(usage.outputTokens);
    if (typeof size === "number" && size > 0 && used > 0)
      this.push({ sessionUpdate: "usage_update", used, size });
  }

  private onProgress(payload: Record<string, unknown>): void {
    const tail = [payload.stdoutTail, payload.stderrTail]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .join("\n");
    if (!tail) return;
    const toolCallId = String(payload.toolCallId);
    this.toolUpdate(toolCallId, (known) => ({
      sessionUpdate: "tool_call_update",
      toolCallId,
      content: [...known.announcement, ...textContent(fence(truncateText(tail, 8_000)))],
      _meta: toolMeta(toolDisplayOf(known.toolName)),
    }));
  }

  private onResult(payload: Record<string, unknown>): void {
    const toolCallId = String(payload.toolCallId);
    const result = asRecord(payload.result);
    const success = result.success !== false;
    this.toolUpdate(toolCallId, (known) => {
      const files = filesOfToolResult(result, this.workingDirectory, { toolName: known.toolName, input: known.input });
      return {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: success ? "completed" : "failed",
        content: resultContent(known, result, success),
        _meta: toolMeta({
          ...toolDisplayOf(known.toolName),
          ...(files.length > 0 ? { files } : {}),
        }),
      };
    });
  }

  private fail(toolCallId: string, message: string, outcome?: ToolOutcome): void {
    this.toolUpdate(toolCallId, (known) => {
      known.outcome ??= outcome;
      return {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "failed",
        content: [...known.announcement, ...textContent(message)],
        _meta: toolMeta({ ...toolDisplayOf(known.toolName), ...(known.outcome ? { outcome: known.outcome } : {}) }),
      };
    });
  }
}

function resultContent(
  known: KnownToolCall,
  result: Record<string, unknown>,
  success: boolean,
): AcpToolCallContent[] {
  const text = typeof result.content === "string" ? result.content : "";
  if (!success) return [...known.announcement, ...textContent(text || errorMessage(result.error))];
  if (known.diff.length > 0) return known.diff;
  if (known.toolName === "Bash") {
    const display = asRecord(result.display);
    const output = display.kind === "bash_output" && typeof display.output === "string" ? display.output : text;
    return [...known.announcement, ...(output.trim() ? textContent(fence(truncateText(output))) : [])];
  }
  return textContent(text);
}

function planUpdate(input: unknown): AcpSessionUpdate[] {
  const todos = asRecord(input).todos;
  if (!Array.isArray(todos)) return [];
  const entries: AcpPlanEntry[] = todos.flatMap((todo) => {
    const item = asRecord(todo);
    if (typeof item.content !== "string") return [];
    const status = item.status === "in_progress" || item.status === "completed" ? item.status : "pending";
    const priority = item.priority === "high" || item.priority === "low" ? item.priority : "medium";
    return [{ content: item.content, status, priority }];
  });
  return [{ sessionUpdate: "plan", entries }];
}

/** The current text of a Write target: null when it does not exist, undefined when not showable. */
async function readCurrentText(
  input: unknown,
  workingDirectory: string,
): Promise<string | null | undefined> {
  const path = absolutePathOf(asRecord(input).file_path, workingDirectory);
  if (!path) return undefined;
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_WRITE_DIFF_BYTES) return undefined;
    return await readFile(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

function errorMessage(error: unknown): string {
  const record = asRecord(error);
  return stringOr(record.message, "The tool failed.");
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function numberOr(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Same rule as the desktop projection: a model event without a query source is the main turn's unless it is a tool-internal call. */
export function isMainTurnModelEvent(payload: Record<string, unknown>): boolean {
  return payload.querySource !== undefined ? payload.querySource === "main_turn" : payload.stopReason !== "tool_internal";
}
