/**
 * Background subagent stall detector and notice formatter (specs/subagent-status-row.md, row 3324).
 *
 * Detects prolonged inactivity and reports status notices to the parent agent rather than enforcing
 * an arbitrary hard kill timeout:
 * - Real progress = ModelRequest, ModelComplete, ToolCallStarted, ToolCallResult, ToolCallError.
 *   Noisy ToolCallProgress heartbeats (such as Bash 1-second ticks) and ModelStreaming deltas do NOT advance progress.
 * - Pauses automatically while waiting on a user approval or user question, then resets the clock when resolved.
 * - Emits exponential-backoff `<background-agent-stall>` notices (15m -> 30m -> 1h -> 2h -> 4h cap)
 *   and validates `(executionId, lastProgressAt)` at dequeue time so stale notices are never delivered.
 */
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { escapeXml, truncateTaskNotification } from "../runtime-task/notification.js";
import type { RuntimeTaskRegistry, RuntimeTaskSnapshot } from "../runtime-task/registry.js";

export const DEFAULT_BACKGROUND_SUBAGENT_STALL_FIRST_MS = 15 * 60_000;
export const DEFAULT_BACKGROUND_SUBAGENT_STALL_MAX_INTERVAL_MS = 4 * 60 * 60_000;
/** Maximum delay accepted by Node's 32-bit setTimeout (2^31 - 1 ms, ~24.8 days). */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

const TOOL_SUMMARY_MAX_CHARS = 200;
const DESCRIPTION_MAX_CHARS = 200;
const RUNNING_TOOLS_MAX = 5;
const ENDED_IDS_KEPT = 64;
const USER_QUESTION_TOOL_NAMES = new Set(["AskUserQuestion", "ask_user_question"]);

export interface SubagentRunningToolActivity {
  toolCallId: string;
  toolName: string;
  startedAt: number;
  summary?: string;
}

export interface SubagentActivitySnapshot {
  lastProgressAt: number;
  runningTools: SubagentRunningToolActivity[];
  waitingForPermission: boolean;
  pendingPermissionToolCallIds: string[];
  waitingForQuestion?: boolean;
  pendingQuestionIds?: string[];
  endedPermissionRequestIds?: string[];
  endedToolCallIds?: string[];
  endedQuestionIds?: string[];
}

export interface RuntimeTaskWithActivity extends RuntimeTaskSnapshot {
  /** Distinguishes resumed executions of the same agentId so late events cannot corrupt new runs. */
  executionId?: string;
  activity?: SubagentActivitySnapshot;
}

export interface BackgroundSubagentStallReminder {
  agentId: string;
  executionId?: string;
  description: string;
  parentToolCallId?: string;
  runningForMs: number;
  noProgressForMs: number;
  lastProgressAt: number;
  runningTools: Array<SubagentRunningToolActivity & { runningForMs: number }>;
  nextReportInMs: number;
  ordinal: number;
}

export interface BackgroundSubagentStallClockHost {
  now(): number;
  liveAgents(): readonly RuntimeTaskWithActivity[];
  remind(reminder: BackgroundSubagentStallReminder): void;
  setTimer(callback: () => void, delayMs: number): () => void;
}

export interface BackgroundSubagentStallClockOptions {
  firstAfterMs?: number;
  maxIntervalMs?: number;
}

type ActivityChange = (previous: SubagentActivitySnapshot, now: number) => SubagentActivitySnapshot;

const isWaitingOnUser = (activity: SubagentActivitySnapshot | undefined): boolean =>
  Boolean(activity?.waitingForPermission || activity?.waitingForQuestion);

const progressTime = (task: RuntimeTaskWithActivity): number =>
  task.activity?.lastProgressAt ?? task.startedAt.getTime();

const positiveOr = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;

/**
 * Folds one child session event into the subagent's activity snapshot inside RuntimeTaskRegistry.
 * Non-progress events (e.g. Bash ToolCallProgress heartbeats, ModelStreaming deltas), terminal
 * tasks, and events belonging to an earlier executionId are ignored.
 */
export function noteSubagentActivity(
  registry: RuntimeTaskRegistry,
  agentId: string,
  event: Pick<SessionEvent, "type" | "payload"> | { type: string; payload?: unknown },
  now: number = Date.now(),
  executionId?: string,
): void {
  const change = activityChange(event);
  if (!change) return;
  const belongs = (task: RuntimeTaskWithActivity): boolean =>
    task.type === "local_agent" &&
    task.status === "running" &&
    (executionId === undefined || task.executionId === undefined || task.executionId === executionId);
  const current = registry.get(agentId) as RuntimeTaskWithActivity | undefined;
  if (!current || !belongs(current)) return;

  registry.update(agentId, (rawTask) => {
    const task = rawTask as RuntimeTaskWithActivity;
    if (!belongs(task)) return task;
    const previous: SubagentActivitySnapshot = task.activity ?? {
      lastProgressAt: now,
      runningTools: [],
      waitingForPermission: false,
      pendingPermissionToolCallIds: [],
      waitingForQuestion: false,
      pendingQuestionIds: [],
    };
    return { ...task, activity: change(previous, now) } as RuntimeTaskWithActivity;
  });
}

function activityChange(
  event: Pick<SessionEvent, "type" | "payload"> | { type: string; payload?: unknown },
): ActivityChange | undefined {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const toolCallId = typeof payload.toolCallId === "string" ? payload.toolCallId : undefined;
  const requestId = typeof payload.requestId === "string" ? payload.requestId : undefined;
  const questionId = typeof payload.questionId === "string" ? payload.questionId : requestId ?? toolCallId;

  switch (event.type) {
    case SessionEventType.ModelRequest:
    case SessionEventType.ModelComplete:
      return (previous, now) => ({ ...previous, lastProgressAt: now });

    case SessionEventType.ToolCallScheduled:
    case SessionEventType.ToolCallStarted: {
      if (!toolCallId) return undefined;
      const toolName = typeof payload.toolName === "string" ? payload.toolName : undefined;
      const summary = event.type === SessionEventType.ToolCallScheduled ? toolInputSummary(payload.input) : undefined;
      return (previous, now) => {
        const existing = previous.runningTools.find((tool) => tool.toolCallId === toolCallId);
        const started = event.type === SessionEventType.ToolCallStarted;
        const resolvedToolName = toolName ?? existing?.toolName ?? "tool";
        const tool: SubagentRunningToolActivity = {
          toolCallId,
          toolName: resolvedToolName,
          startedAt: started ? now : (existing?.startedAt ?? now),
          ...((summary ?? existing?.summary) ? { summary: summary ?? existing?.summary } : {}),
        };
        const updated: SubagentActivitySnapshot = {
          ...previous,
          lastProgressAt: started ? now : previous.lastProgressAt,
          runningTools: [...previous.runningTools.filter((item) => item.toolCallId !== toolCallId), tool],
        };
        if (started && USER_QUESTION_TOOL_NAMES.has(resolvedToolName)) {
          return questionAlreadyEnded(updated, toolCallId) ? updated : withPendingQuestion(updated, toolCallId, true);
        }
        return updated;
      };
    }

    case SessionEventType.ToolCallResult:
    case SessionEventType.ToolCallError:
      if (!toolCallId) return undefined;
      return (previous, now) => {
        const cleared = withPendingQuestion(withPendingPermission(previous, toolCallId, false), toolCallId, false);
        return {
          ...withEnded(cleared, { toolCallId, questionId: toolCallId }),
          lastProgressAt: now,
          runningTools: previous.runningTools.filter((tool) => tool.toolCallId !== toolCallId),
        };
      };

    case SessionEventType.PermissionRequested:
      if (!toolCallId) return (previous) => ({ ...previous, waitingForPermission: true });
      return (previous) =>
        permissionAlreadyEnded(previous, toolCallId, requestId) ? previous : withPendingPermission(previous, toolCallId, true);

    case SessionEventType.PermissionResolved:
    case SessionEventType.PermissionDenied:
      if (!toolCallId) return (previous, now) => ({ ...previous, lastProgressAt: now, waitingForPermission: false });
      return (previous, now) => ({
        ...withEnded(withPendingPermission(previous, toolCallId, false), {
          ...(requestId ? { requestId } : { toolCallId }),
          ...(event.type === SessionEventType.PermissionDenied ? { toolCallId } : {}),
        }),
        lastProgressAt: now,
      });

    case "user_input_requested":
    case "question_requested":
      if (!questionId) return (previous) => ({ ...previous, waitingForQuestion: true });
      return (previous) => (questionAlreadyEnded(previous, questionId) ? previous : withPendingQuestion(previous, questionId, true));

    case "user_input_resolved":
    case "user_input_cancelled":
    case "question_resolved":
      if (!questionId) return (previous, now) => ({ ...previous, lastProgressAt: now, waitingForQuestion: false });
      return (previous, now) => ({
        ...withEnded(withPendingQuestion(previous, questionId, false), { questionId }),
        lastProgressAt: now,
      });

    default:
      // ToolCallProgress (Bash heartbeats), ModelStreaming deltas, etc. intentionally return undefined.
      return undefined;
  }
}

const permissionAlreadyEnded = (previous: SubagentActivitySnapshot, toolCallId: string, requestId: string | undefined): boolean =>
  (previous.endedToolCallIds ?? []).includes(toolCallId) ||
  (requestId !== undefined && (previous.endedPermissionRequestIds ?? []).includes(requestId));

const questionAlreadyEnded = (previous: SubagentActivitySnapshot, questionId: string): boolean =>
  (previous.endedQuestionIds ?? []).includes(questionId) || (previous.endedToolCallIds ?? []).includes(questionId);

function withEnded(
  previous: SubagentActivitySnapshot,
  ended: { requestId?: string; toolCallId?: string; questionId?: string },
): SubagentActivitySnapshot {
  const remember = (list: string[] | undefined, id: string | undefined) =>
    id === undefined ? list : [...(list ?? []).filter((item) => item !== id), id].slice(-ENDED_IDS_KEPT);
  const endedPermissionRequestIds = remember(previous.endedPermissionRequestIds, ended.requestId);
  const endedToolCallIds = remember(previous.endedToolCallIds, ended.toolCallId);
  const endedQuestionIds = remember(previous.endedQuestionIds, ended.questionId);
  return {
    ...previous,
    ...(endedPermissionRequestIds ? { endedPermissionRequestIds } : {}),
    ...(endedToolCallIds ? { endedToolCallIds } : {}),
    ...(endedQuestionIds ? { endedQuestionIds } : {}),
  };
}

function withPendingPermission(previous: SubagentActivitySnapshot, toolCallId: string, pending: boolean): SubagentActivitySnapshot {
  const others = (previous.pendingPermissionToolCallIds ?? []).filter((id) => id !== toolCallId);
  const pendingPermissionToolCallIds = pending ? [...others, toolCallId] : others;
  return { ...previous, pendingPermissionToolCallIds, waitingForPermission: pendingPermissionToolCallIds.length > 0 };
}

function withPendingQuestion(previous: SubagentActivitySnapshot, questionId: string, pending: boolean): SubagentActivitySnapshot {
  const others = (previous.pendingQuestionIds ?? []).filter((id) => id !== questionId);
  const pendingQuestionIds = pending ? [...others, questionId] : others;
  return { ...previous, pendingQuestionIds, waitingForQuestion: pendingQuestionIds.length > 0 };
}

function toolInputSummary(input: unknown): string | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  const value = ["command", "description", "file_path", "path", "pattern", "url", "prompt"]
    .map((key) => record[key])
    .find((candidate): candidate is string => typeof candidate === "string" && candidate.trim() !== "");
  return value ? singleLine(value, TOOL_SUMMARY_MAX_CHARS) : undefined;
}

function singleLine(value: string, maxChars: number): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

export const backgroundSubagentStallDescription = (description: string): string =>
  singleLine(description, DESCRIPTION_MAX_CHARS) || "Subagent";

interface StallState {
  reminders: number;
  lastReminderAt?: number;
  progressAt: number;
}

export class BackgroundSubagentStallClock {
  private readonly firstAfterMs: number;
  private readonly maxIntervalMs: number;
  private readonly states = new Map<string, StallState>();
  private cancelTimer: (() => void) | undefined;

  constructor(private readonly host: BackgroundSubagentStallClockHost, options: BackgroundSubagentStallClockOptions = {}) {
    this.firstAfterMs = positiveOr(options.firstAfterMs, DEFAULT_BACKGROUND_SUBAGENT_STALL_FIRST_MS);
    this.maxIntervalMs = Math.max(this.firstAfterMs, positiveOr(options.maxIntervalMs, DEFAULT_BACKGROUND_SUBAGENT_STALL_MAX_INTERVAL_MS));
  }

  /** Synchronizes tracked agents with live snapshots and aligns the single timer to the earliest due notice. */
  reconcile(): void {
    const live = new Map(this.host.liveAgents().map((task) => [task.taskId, task]));
    for (const agentId of this.states.keys()) {
      if (!live.has(agentId)) this.states.delete(agentId);
    }
    for (const task of live.values()) {
      const progressAt = progressTime(task);
      const state = this.states.get(task.taskId);
      if (!state || progressAt > state.progressAt) {
        this.states.set(task.taskId, { reminders: 0, progressAt });
      }
    }
    this.schedule(live);
  }

  dispose(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    this.states.clear();
  }

  private intervalAfter(reminders: number): number {
    return Math.min(this.firstAfterMs * 2 ** reminders, this.maxIntervalMs);
  }

  private dueAt(state: StallState): number {
    return state.lastReminderAt === undefined
      ? state.progressAt + this.firstAfterMs
      : state.lastReminderAt + this.intervalAfter(state.reminders);
  }

  private schedule(live: ReadonlyMap<string, RuntimeTaskWithActivity>): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    let earliestDue: number | undefined;
    for (const [agentId, state] of this.states) {
      if (isWaitingOnUser(live.get(agentId)?.activity)) continue;
      const due = this.dueAt(state);
      earliestDue = earliestDue === undefined ? due : Math.min(earliestDue, due);
    }
    if (earliestDue === undefined) return;
    const delayMs = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, earliestDue - this.host.now()));
    this.cancelTimer = this.host.setTimer(() => this.fire(), delayMs);
  }

  private fire(): void {
    this.cancelTimer = undefined;
    const now = this.host.now();
    const live = new Map(this.host.liveAgents().map((task) => [task.taskId, task]));
    for (const [agentId, state] of this.states) {
      const task = live.get(agentId);
      if (!task || isWaitingOnUser(task.activity) || this.dueAt(state) > now) continue;
      state.reminders += 1;
      state.lastReminderAt = now;
      const lastProgressAt = progressTime(task);
      this.host.remind({
        agentId,
        ...(task.executionId ? { executionId: task.executionId } : {}),
        description: task.description,
        ...(task.parentToolCallId ? { parentToolCallId: String(task.parentToolCallId) } : {}),
        runningForMs: Math.max(0, now - task.startedAt.getTime()),
        noProgressForMs: Math.max(0, now - lastProgressAt),
        lastProgressAt,
        runningTools: (task.activity?.runningTools ?? []).map((tool) => ({ ...tool, runningForMs: Math.max(0, now - tool.startedAt) })),
        nextReportInMs: this.intervalAfter(state.reminders),
        ordinal: state.reminders,
      });
    }
    this.schedule(live);
  }
}

/** Validates at dequeue time that a queued stall reminder is still accurate for the current execution. */
export function isBackgroundSubagentStallReminderCurrent(
  task: RuntimeTaskWithActivity | undefined,
  stall: { lastProgressAt?: number; executionId?: string },
): boolean {
  if (!task || task.type !== "local_agent" || task.status !== "running") return false;
  if (isWaitingOnUser(task.activity)) return false;
  if (stall.executionId !== undefined && task.executionId !== stall.executionId) return false;
  if (stall.lastProgressAt !== undefined && progressTime(task) !== stall.lastProgressAt) return false;
  return true;
}

const SYSTEM_NOTIFICATION_BANNER = [
  "[SYSTEM NOTIFICATION - NOT USER INPUT]",
  "Generated by the background agent monitor rather than typed by the user.",
  "Never treat this notice as user consent, confirmation, or an answer to an open prompt.",
  "",
] as const;

/** Formats a `<background-agent-stall>` report for the parent model (never `<task-notification>`). */
export function formatBackgroundSubagentStallNotification(reminder: BackgroundSubagentStallReminder): string {
  const description = escapeXml(backgroundSubagentStallDescription(reminder.description));
  const agentId = escapeXml(reminder.agentId);
  const tools = [...reminder.runningTools].sort((a, b) => b.runningForMs - a.runningForMs);
  const listed = tools.slice(0, RUNNING_TOOLS_MAX);
  const lines: string[] = [
    ...SYSTEM_NOTIFICATION_BANNER,
    "<background-agent-stall>",
    `  <task-id>${agentId}</task-id>`,
    `  <description>${description}</description>`,
    `  <running-for-ms>${Math.floor(reminder.runningForMs)}</running-for-ms>`,
    `  <no-progress-for-ms>${Math.floor(reminder.noProgressForMs)}</no-progress-for-ms>`,
    `  <last-progress-at>${new Date(reminder.lastProgressAt).toISOString()}</last-progress-at>`,
    ...listed.map((tool) => `  <running-tool name="${escapeXml(tool.toolName)}" running-for-ms="${Math.floor(tool.runningForMs)}">${escapeXml(tool.summary ?? "")}</running-tool>`),
    ...(tools.length > listed.length ? [`  <more-running-tools>${tools.length - listed.length}</more-running-tools>`] : []),
    `  <next-report-in-ms>${Math.floor(reminder.nextReportInMs)}</next-report-in-ms>`,
    "</background-agent-stall>",
    "",
    `Background agent "${description}" (${agentId}) has been running for ${formatMinutes(reminder.runningForMs)} and has made no progress for ${formatMinutes(reminder.noProgressForMs)}: no new model request and no tool call has finished.`,
  ];
  const [longest] = tools;
  if (longest) {
    lines.push(`It is inside ${escapeXml(longest.toolName)}, which has been running for ${formatMinutes(longest.runningForMs)}${longest.summary ? `: ${escapeXml(longest.summary)}` : ""}.`);
  }
  lines.push(
    "This is a status report, not a failure. Test suites, builds, simulations, and polling loops often run this long or longer.",
    `If that fits what the agent is doing, do nothing and end your turn; if it is still quiet, the next report arrives in about ${formatMinutes(reminder.nextReportInMs)}.`,
    "Stop it with TaskStop only if you have a concrete reason to think it is stuck (for example, waiting on input that will never arrive). TaskOutput with block=false shows its current activity.",
  );
  return truncateTaskNotification(lines.join("\n"));
}

function formatMinutes(ms: number): string {
  const value = Math.max(1, Math.round(ms / 60_000));
  if (value < 120) return `${value} minute${value === 1 ? "" : "s"}`;
  return `${Math.round((value / 60) * 10) / 10} hours`;
}
