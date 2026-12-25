// Monitor tool (specs/monitor-tool.md): watch a running background command line by line. The call
// returns at once; new lines that match `filter` arrive later as task notifications (at most one
// every two seconds), and a line matching `until` is sent at once and stops the monitor. It starts
// nothing and changes nothing, so it needs no approval; the command itself was already approved.
import {
  MONITOR_DEFAULT_MAX_LINES,
  MONITOR_DEFAULT_TIMEOUT_MS,
  MONITOR_TOOL_NAME,
  MonitorInputJsonSchema,
  MonitorInputSchema,
  MonitorOutputJsonSchema,
  MonitorOutputSchema,
  SessionEventType,
  createRootTraceContext,
  type MonitorOutput,
} from "@orvlet/contracts";
import { isTerminalRuntimeTask } from "../../runtime-task/registry.js";
import type { ToolEntry, ToolExecutionContext, ToolHandlerFailure } from "../types.js";
import {
  MONITOR_MAX_ACTIVE,
  checkMonitorPattern,
  currentFileSize,
  findExistingMatch,
  startMonitorWatch,
  type MonitorHandle,
  type MonitorTaskState,
} from "./monitor-watch.js";

const MONITOR_ERROR = {
  NOT_FOUND: 1,
  NOT_A_COMMAND: 2,
  BAD_PATTERN: 3,
  UNAVAILABLE: 4,
  TOO_MANY: 5,
} as const;

/** Active monitors per session; each stops on its own (match, limit, timeout, command end). */
const activeMonitors = new Map<string, Set<MonitorHandle>>();

export function activeMonitorCount(sessionId: string): number {
  return activeMonitors.get(sessionId)?.size ?? 0;
}

/** Stops every monitor of a session (runtime shutdown, tests). */
export function stopSessionMonitors(sessionId: string): void {
  for (const handle of activeMonitors.get(sessionId) ?? []) handle.stop();
  activeMonitors.delete(sessionId);
}

function truncateTitle(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= 100 ? line : `${line.slice(0, 99)}…`;
}

function failure(errorCode: number, message: string): ToolHandlerFailure {
  return { result: false, errorCode, message };
}

function compile(pattern: string | undefined, ignoreCase: boolean, name: string): RegExp | ToolHandlerFailure | undefined {
  if (pattern === undefined) return undefined;
  const risk = checkMonitorPattern(pattern);
  if (risk) return failure(MONITOR_ERROR.BAD_PATTERN, `${name} is refused: ${risk}.`);
  try {
    return new RegExp(pattern, ignoreCase ? "iu" : "u");
  } catch (error) {
    return failure(
      MONITOR_ERROR.BAD_PATTERN,
      `${name} is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function outputFiles(context: ToolExecutionContext, taskId: string, fallback?: string): Promise<string[]> {
  const snapshot = await context.executionPort?.getBackgroundTask?.(taskId);
  const files = [
    snapshot?.outputPath ?? snapshot?.stdoutPersistedOutputPath ?? fallback,
    snapshot?.stderrPersistedOutputPath,
  ].filter((file): file is string => typeof file === "string" && file.length > 0);
  return [...new Set(files)];
}

async function readTaskState(context: ToolExecutionContext, taskId: string, files: string[]): Promise<MonitorTaskState> {
  const registered = context.runtimeTaskRegistry?.get(taskId);
  if (!registered || isTerminalRuntimeTask(registered)) return { status: "finished", files };
  const snapshot = await context.executionPort?.getBackgroundTask?.(taskId);
  if (snapshot && snapshot.status !== "running") return { status: "finished", files };
  // Paths can appear after the command starts writing (persisted output).
  const current = await outputFiles(context, taskId, registered.outputFile);
  return { status: "running", files: current.length > 0 ? current : files };
}

const monitorHandler = async (input: unknown, context: ToolExecutionContext) => {
  const parsed = MonitorInputSchema.parse(input);
  const registry = context.runtimeTaskRegistry;
  const task = registry?.get(parsed.task_id);
  if (!task) return failure(MONITOR_ERROR.NOT_FOUND, `No background command found with ID: ${parsed.task_id}`);
  if (task.type !== "local_bash") {
    return failure(
      MONITOR_ERROR.NOT_A_COMMAND,
      `${parsed.task_id} is not a background command. Monitor watches commands started with Bash run_in_background or TerminalStart; use TaskOutput for agents and workflows.`,
    );
  }
  const ignoreCase = parsed.ignore_case === true;
  const filter = compile(parsed.filter, ignoreCase, "filter");
  if (filter && !(filter instanceof RegExp)) return filter;
  const until = compile(parsed.until, ignoreCase, "until");
  if (until && !(until instanceof RegExp)) return until;
  if (!context.enqueueTaskNotification) {
    return failure(MONITOR_ERROR.UNAVAILABLE, "Monitor is not available in this session: it cannot send notifications here. Use TaskOutput.");
  }
  const monitorId = `monitor_${context.toolCallId}`;
  const files = await outputFiles(context, parsed.task_id, task.outputFile);

  if (isTerminalRuntimeTask(task)) {
    return {
      monitor_id: monitorId,
      task_id: parsed.task_id,
      status: "task_finished",
      message: `The command has already finished (${task.status}). Read its output with TaskOutput.`,
    } satisfies MonitorOutput;
  }
  if (until) {
    const existing = await findExistingMatch(files, until);
    if (existing === "slow") {
      return failure(
        MONITOR_ERROR.BAD_PATTERN,
        "until took too long to test on the output so far (it was stopped after a time limit). Use a simpler pattern.",
      );
    }
    if (existing !== undefined) {
      return {
        monitor_id: monitorId,
        task_id: parsed.task_id,
        status: "already_matched",
        message: "A line of the output so far already matches until; nothing is being monitored.",
        matched_line: existing.slice(0, 500),
      } satisfies MonitorOutput;
    }
  }

  const sessionKey = String(context.sessionId);
  const active = activeMonitors.get(sessionKey) ?? new Set<MonitorHandle>();
  if (active.size >= MONITOR_MAX_ACTIVE) {
    return failure(MONITOR_ERROR.TOO_MANY, `At most ${MONITOR_MAX_ACTIVE} monitors can run at once in a task.`);
  }
  const startOffsets = new Map<string, number>();
  for (const file of files) startOffsets.set(file, await currentFileSize(file));

  const enqueue = context.enqueueTaskNotification;
  const traceContext =
    context.traceContext ?? createRootTraceContext({ sessionId: context.sessionId, turnId: context.turnId });
  const handle = startMonitorWatch({
    monitorId,
    taskId: parsed.task_id,
    ...(filter ? { filter } : {}),
    ...(until ? { until } : {}),
    maxLines: parsed.max_lines ?? MONITOR_DEFAULT_MAX_LINES,
    timeoutMs: parsed.timeout_ms ?? MONITOR_DEFAULT_TIMEOUT_MS,
    startOffsets,
    readTask: () => readTaskState(context, parsed.task_id, files),
    notify: (text) => enqueue({ taskId: parsed.task_id, text, toolName: MONITOR_TOOL_NAME, traceContext }),
  });
  active.add(handle);
  activeMonitors.set(sessionKey, active);
  // Background tasks pane (specs/background-tasks.md): a monitor is listed as its own task from
  // here until it stops. The events only describe the watcher; it owns no process.
  const monitorTitle = `Monitor ${truncateTitle(task.description || parsed.task_id)}`;
  const monitorStartedAt = new Date();
  const emitMonitorEvent = async (
    type: SessionEventType,
    status: "running" | "completed" | "failed" | "cancelled",
  ): Promise<void> => {
    if (!context.emitEvent) return;
    try {
      await context.emitEvent({
        id: crypto.randomUUID() as never,
        sessionId: context.sessionId,
        turnId: context.turnId,
        type,
        timestamp: new Date(),
        traceId: context.traceId,
        sequenceNumber: 0,
        payload: {
          taskId: monitorId,
          toolCallId: context.toolCallId,
          toolName: MONITOR_TOOL_NAME,
          taskKind: "monitor",
          description: monitorTitle,
          status,
          cancellable: false,
          startedAt: monitorStartedAt,
          ...(status === "running" ? {} : { completedAt: new Date() }),
        },
      } as never);
    } catch {
      // Listing a monitor is a display aid; a failed event must not stop the watcher.
    }
  };
  await emitMonitorEvent(SessionEventType.BackgroundTaskStarted, "running");
  void handle.done.then(async (reason) => {
    active.delete(handle);
    if (active.size === 0) activeMonitors.delete(sessionKey);
    await emitMonitorEvent(
      SessionEventType.BackgroundTaskCompleted,
      reason === "cancelled" ? "cancelled" : reason === "slow_pattern" ? "failed" : "completed",
    );
  });

  const parts = [
    `Monitoring ${parsed.task_id}.`,
    filter ? `New lines matching ${parsed.filter} arrive as notifications.` : "New output lines arrive as notifications.",
    until ? `You are notified at once when a line matches ${parsed.until}, and the monitor stops.` : "",
    "Continue with other work or end your turn; a notification wakes you.",
  ].filter(Boolean);
  return {
    monitor_id: monitorId,
    task_id: parsed.task_id,
    status: "monitoring",
    message: parts.join(" "),
  } satisfies MonitorOutput;
};

function formatMonitorModelContent(output: unknown): string {
  const parsed = MonitorOutputSchema.parse(output);
  const lines = [`<monitor-id>${parsed.monitor_id}</monitor-id>`, `<status>${parsed.status}</status>`, parsed.message];
  if (parsed.matched_line !== undefined) lines.push(`<matched-line>${parsed.matched_line}</matched-line>`);
  return lines.join("\n");
}

export const monitorToolEntry: ToolEntry = {
  capability: "Watch a background command's output line by line and get notified",
  metadata: {
    name: MONITOR_TOOL_NAME,
    description:
      "Watch a running background command (Bash run_in_background or TerminalStart) line by line. Returns at once. New output lines (only those matching filter, when given) arrive later as notifications, at most one every 2 seconds. When a line matches until, you are notified at once and the monitor stops. It also stops at max_lines, after timeout_ms, or when the command ends. Use it to wait for a server to be ready or to react to errors in a long build.",
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    maxOutputBytes: 4096,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  inputSchema: MonitorInputJsonSchema,
  outputSchema: MonitorOutputJsonSchema,
  runtimeInputSchema: MonitorInputSchema,
  runtimeOutputSchema: MonitorOutputSchema,
  handler: monitorHandler,
  formatModelContent: formatMonitorModelContent,
  permission: {
    permission: "taskOutput",
    reason: "Monitor reads the output of a background command of this task",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 4096, maxModelBytes: 4096, strategy: "inline" },
  timeout: { kind: "none" },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "Monitor was cancelled." },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
