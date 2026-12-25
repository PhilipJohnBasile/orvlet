// The background-task tree of a session for SDK hosts (specs/sdk-host-control.md, row 1778): a full
// snapshot of the live tasks on every change, started/progress/finished events with the task's
// place in the tree, and optional progress summaries and subagent text. The tree is rebuilt from
// the stored transcripts (the Agent tool calls of each session, level by level) plus the live
// projection, so it is the same after a subagent was resumed or the agent process restarted.
import {
  EventReducer,
  SessionEventType,
  type MessageWithParts,
  type SessionEvent,
  type SessionId,
  type SessionInfo,
  type SessionProjection,
} from "@orvlet/contracts";
import { collectCandidates } from "../orvlet-protocol/subagent-query-candidates.js";
import { projectSessionSubagents } from "../orvlet-protocol/subagent-session-query.js";
import { z } from "zod";
import { invalidParams } from "./protocol.js";
import { asRecord } from "./tool-presentation.js";

export const TASK_TREE_MAX_DEPTH = 8;
export const TASK_TREE_MAX_TASKS = 200;

export type TaskStatus = "running" | "waiting" | "blocked" | "completed" | "failed" | "cancelled" | "lost";

export interface TaskNode {
  /** The agent id of a subagent, the background task id of a command, workflow or monitor. */
  taskId: string;
  /** The task that started this one; absent for tasks of the session's own agent. */
  parentTaskId?: string;
  /** 1 for tasks of the session's own agent, 2 for what its subagents started, and so on. */
  depth: number;
  kind: "subagent" | "bash" | "workflow" | "monitor";
  /** The subagent type (`Explore`, `general-purpose`, a custom agent); absent for other kinds. */
  subagentType?: string;
  /** The turn that started the task (the id of its user message, as in `_orvlet/session/list_turns`). */
  runId?: string;
  /** Started to run in the background rather than waited for. */
  background: boolean;
  /** Started by the runtime for upkeep (watchers), not by a person's request. */
  housekeeping: boolean;
  status: TaskStatus;
  title: string;
  childSessionId?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface TaskTreeSource {
  session(sessionId: string): Promise<SessionInfo | null>;
  messages(sessionId: string): Promise<MessageWithParts[]>;
  events(sessionId: string): Promise<SessionEvent[]>;
  rootProjection(): Promise<SessionProjection | undefined>;
}

/** The message that began the turn a part belongs to (its user message id). */
function runIdOf(messages: readonly MessageWithParts[], messageId: string): string | undefined {
  const message = messages.find((candidate) => String(candidate.info.id) === messageId);
  if (!message) return undefined;
  return message.info.role === "assistant" ? String(message.info.parentID) : String(message.info.id);
}

function endedTaskStatus(status: string): TaskStatus {
  if (status === "success") return "completed";
  if (status === "cancelled") return "cancelled";
  if (status === "lost") return "lost";
  return "failed";
}

export async function buildTaskTree(rootSessionId: string, source: TaskTreeSource): Promise<TaskNode[]> {
  const tasks: TaskNode[] = [];
  const seen = new Set<string>();

  const visit = async (sessionId: string, depth: number, parentTaskId: string | undefined): Promise<void> => {
    if (depth > TASK_TREE_MAX_DEPTH || tasks.length >= TASK_TREE_MAX_TASKS || seen.has(sessionId)) return;
    seen.add(sessionId);
    const session = await source.session(sessionId);
    if (!session) return;
    const messages = await source.messages(sessionId);
    const events = await source.events(sessionId);
    const candidates = collectCandidates(session, messages, events);
    const childSessionsById = new Map<string, SessionInfo>();
    const childMessagesById = new Map<string, MessageWithParts[]>();
    const childProjectionsById = new Map<string, SessionProjection>();
    for (const candidate of candidates) {
      const child = await source.session(candidate.childSessionId);
      if (!child) continue;
      childSessionsById.set(candidate.childSessionId, child);
      childMessagesById.set(candidate.childSessionId, await source.messages(candidate.childSessionId));
      const childEvents = await source.events(candidate.childSessionId);
      if (childEvents.length > 0) childProjectionsById.set(candidate.childSessionId, new EventReducer().reduce(childEvents));
    }
    const parentProjection =
      depth === 1 ? await source.rootProjection() : events.length > 0 ? new EventReducer().reduce(events) : undefined;
    const projection = projectSessionSubagents({
      revision: 0,
      parentSession: session,
      messages,
      parentEvents: events,
      ...(parentProjection ? { parentProjection } : {}),
      childSessionsById,
      childMessagesById,
      childProjectionsById,
    });
    const rows = [
      ...projection.running.map((row) => ({ row, ended: false })),
      ...projection.ended.map((row) => ({ row, ended: true })),
    ];
    for (const { row, ended } of rows) {
      if (tasks.length >= TASK_TREE_MAX_TASKS) break;
      const candidate = candidates.find((entry) => entry.childSessionId === row.childSessionId);
      const taskId = row.agentId ?? candidate?.agentId ?? row.childSessionId;
      const runId = candidate ? runIdOf(messages, String(candidate.part.messageID)) : undefined;
      tasks.push({
        taskId,
        ...(parentTaskId ? { parentTaskId } : {}),
        depth,
        kind: "subagent",
        subagentType: row.subagentType,
        ...(runId ? { runId } : {}),
        background: candidate?.runInBackground === true,
        housekeeping: false,
        status: ended ? endedTaskStatus((row as { status: string }).status) : (row.status as TaskStatus),
        title: row.title,
        childSessionId: row.childSessionId,
        ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}),
        ...(ended && (row as { endedAt?: number }).endedAt !== undefined ? { endedAt: (row as { endedAt?: number }).endedAt } : {}),
      });
      await visit(row.childSessionId, depth + 1, taskId);
    }
  };

  await visit(rootSessionId, 1, undefined);

  // Commands, workflows and watchers the session's own agent runs in the background.
  const projection = await source.rootProjection();
  for (const task of projection?.backgroundTasks ?? []) {
    if (task.taskKind === "subagent" || tasks.length >= TASK_TREE_MAX_TASKS) continue;
    const kind = task.taskKind ?? "bash";
    tasks.push({
      taskId: task.taskId,
      depth: 1,
      kind,
      background: true,
      housekeeping: kind === "monitor",
      status:
        task.status === "running"
          ? task.blocked
            ? "blocked"
            : "running"
          : task.status === "completed"
            ? "completed"
            : task.status === "cancelled"
              ? "cancelled"
              : task.status === "lost"
                ? "lost"
                : "failed",
      title: task.description ?? task.command ?? task.toolName ?? kind,
      ...(task.childSessionId ? { childSessionId: task.childSessionId } : {}),
      ...(task.startedAt ? { startedAt: task.startedAt.getTime() } : {}),
      ...(task.completedAt ? { endedAt: task.completedAt.getTime() } : {}),
    });
  }
  return tasks;
}

export type TaskEvent =
  | { event: "started"; task: TaskNode }
  | { event: "progress"; task: TaskNode; summary: string }
  | { event: "finished"; task: TaskNode };

export interface TaskTrackerOptions {
  /** Periodic one-line summaries of running tasks (milliseconds, at least 1000); absent sends none. */
  progressIntervalMs?: number;
  /** Stream the text running subagents produce. */
  subagentText: boolean;
}

export interface TaskTrackerSink {
  snapshot(tasks: TaskNode[], revision: number): void;
  event(event: TaskEvent): void;
  text(taskId: string, childSessionId: string, text: string): void;
}

const TERMINAL: ReadonlySet<TaskStatus> = new Set(["completed", "failed", "cancelled", "lost"]);

/**
 * Sends a snapshot whenever the tree changed, and started/finished events for the difference. It is
 * kicked by the session's runtime events and ticks while a task runs (a nested task's change shows
 * up in a session the host's session does not see events of).
 */
export class TaskTracker {
  private known = new Map<string, TaskNode>();
  private signature = "";
  private revision = 0;
  private running = false;
  private pending = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private progressTimer: ReturnType<typeof setInterval> | undefined;
  private lastSummary = new Map<string, string>();
  private textSeq = new Map<string, number>();
  private stopped = false;

  constructor(
    private readonly rootSessionId: string,
    private readonly source: TaskTreeSource,
    private readonly sink: TaskTrackerSink,
    private readonly options: TaskTrackerOptions,
    private readonly tickMs = 400,
  ) {
    if (options.progressIntervalMs !== undefined) {
      this.progressTimer = setInterval(() => void this.progress(), Math.max(1_000, options.progressIntervalMs));
      this.progressTimer.unref?.();
    }
  }

  /** A relevant session event happened. */
  kick(): void {
    if (this.stopped) return;
    void this.refresh();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.progressTimer) clearInterval(this.progressTimer);
    this.timer = undefined;
    this.progressTimer = undefined;
  }

  /** The current tree, rebuilt now. */
  async current(): Promise<TaskNode[]> {
    return await buildTaskTree(this.rootSessionId, this.source);
  }

  async refresh(): Promise<void> {
    if (this.running) {
      this.pending = true;
      return;
    }
    this.running = true;
    try {
      do {
        this.pending = false;
        const tasks = await buildTaskTree(this.rootSessionId, this.source).catch(() => undefined);
        if (!tasks || this.stopped) continue;
        this.apply(tasks);
        await this.streamText(tasks);
      } while (this.pending && !this.stopped);
    } finally {
      this.running = false;
    }
  }

  private apply(tasks: TaskNode[]): void {
    const signature = JSON.stringify(tasks);
    const live = tasks.some((task) => !TERMINAL.has(task.status));
    if (live && !this.timer && !this.stopped) {
      this.timer = setInterval(() => void this.refresh(), this.tickMs);
      this.timer.unref?.();
    } else if (!live && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (signature === this.signature) return;
    this.signature = signature;
    this.revision += 1;
    const next = new Map(tasks.map((task) => [task.taskId, task]));
    for (const task of tasks) {
      const before = this.known.get(task.taskId);
      if (!before) {
        this.sink.event({ event: "started", task });
        if (TERMINAL.has(task.status)) this.sink.event({ event: "finished", task });
      } else if (!TERMINAL.has(before.status) && TERMINAL.has(task.status)) {
        this.sink.event({ event: "finished", task });
      } else if (TERMINAL.has(before.status) && !TERMINAL.has(task.status)) {
        // A resumed subagent starts again under the same task id.
        this.sink.event({ event: "started", task });
      }
    }
    this.known = next;
    this.sink.snapshot(tasks, this.revision);
  }

  /** One-line summaries of what each running subagent is doing (opt-in). */
  private async progress(): Promise<void> {
    if (this.stopped) return;
    for (const task of this.known.values()) {
      if (task.kind !== "subagent" || TERMINAL.has(task.status) || !task.childSessionId) continue;
      const summary = await this.summaryOf(task.childSessionId).catch(() => undefined);
      if (!summary || this.lastSummary.get(task.taskId) === summary) continue;
      this.lastSummary.set(task.taskId, summary);
      this.sink.event({ event: "progress", task, summary });
    }
  }

  private async summaryOf(childSessionId: string): Promise<string | undefined> {
    const events = await this.source.events(childSessionId);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]!;
      const payload = asRecord(event.payload);
      if (event.type === SessionEventType.ToolCallStarted || event.type === SessionEventType.ToolCallScheduled)
        return `Using ${String(payload.toolName ?? "a tool")}`;
      if (event.type === SessionEventType.ModelStreaming && payload.kind === "text_delta" && typeof payload.delta === "string")
        return `Writing: ${payload.delta.trim().slice(0, 120)}`;
    }
    return undefined;
  }

  /** The text running subagents produced since the last look (opt-in). */
  private async streamText(tasks: readonly TaskNode[]): Promise<void> {
    if (!this.options.subagentText) return;
    for (const task of tasks) {
      if (task.kind !== "subagent" || !task.childSessionId) continue;
      const after = this.textSeq.get(task.childSessionId) ?? 0;
      const events = (await this.source.events(task.childSessionId)).filter((event) => event.sequenceNumber > after);
      let delta = "";
      for (const event of events) {
        const payload = asRecord(event.payload);
        if (event.type === SessionEventType.ModelStreaming && payload.kind === "text_delta" && typeof payload.delta === "string")
          delta += payload.delta;
      }
      const last = events.at(-1);
      if (last) this.textSeq.set(task.childSessionId, last.sequenceNumber);
      if (delta) this.sink.text(task.taskId, task.childSessionId, delta);
    }
  }
}

/** `_meta.orvlet.taskEvents` of `session/new`, `session/load` and `session/resume`; absent means off. */
export function parseTaskEventsMeta(meta: Record<string, unknown> | null | undefined): TaskTrackerOptions | undefined {
  const orvlet = meta?.orvlet;
  if (orvlet === undefined || orvlet === null || typeof orvlet !== "object" || Array.isArray(orvlet)) return undefined;
  const raw = (orvlet as Record<string, unknown>).taskEvents;
  if (raw === undefined || raw === null || raw === false) return undefined;
  const parsed = taskEventsSchema.safeParse(raw === true ? {} : raw);
  if (!parsed.success) throw invalidParams(parsed.error);
  return {
    subagentText: parsed.data.subagentText === true,
    ...(parsed.data.progressIntervalMs !== undefined ? { progressIntervalMs: parsed.data.progressIntervalMs } : {}),
  };
}

const taskEventsSchema = z
  .object({
    progressIntervalMs: z.number().int().min(1_000).max(600_000).optional(),
    subagentText: z.boolean().optional(),
  })
  .strict();

export type { SessionId };
