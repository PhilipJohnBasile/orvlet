// Task lifecycle facts for the local task event archive (specs/local-task-event-archive.md).
// A task turn (a regular or external-agent turn, not compaction, reload, rewind, decision or a
// local notice) reports one `started` fact when its TurnStarted event is stored and one outcome
// fact (`completed`, `failed` or `cancelled`) when its TurnComplete/TurnError event is stored.
// Facts carry identifiers, times, counts and categories only: never the prompt, a response, a
// tool argument, an error message or a path. The process sink is installed by the CLI entry; with
// no sink nothing is kept. Temporary chats report nothing.

import { SessionEventType, type SessionEvent, type TraceContext } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";

export type TaskLifecycleOutcome = "completed" | "failed" | "cancelled";

export interface TaskLifecycleFact {
  kind: "started" | TaskLifecycleOutcome;
  /** When the lifecycle event was stored (epoch milliseconds). */
  at: number;
  sessionId: string;
  turnId: string;
  turnNumber: number;
  runner: "agent" | "external";
  /** Collaboration mode and task type of the runtime (fixed vocabularies, no user text). */
  mode?: string;
  taskType?: string;
  /** Outcome facts only. */
  durationMs?: number;
  toolCallCount?: number;
  /** Distinct tool names used in the turn, in first-use order (names only, never arguments). */
  toolNames?: string[];
  providerId?: string;
  modelId?: string;
  reasoningLevel?: string;
  /** The error category (`CoreErrorType` or an external fault code), never its message. */
  errorCategory?: string;
}

export type TaskLifecycleSink = (fact: TaskLifecycleFact) => void;

let processSink: TaskLifecycleSink | null = null;

/** Installs the process-wide sink (the CLI's task event recorder); returns the previous one. */
export function setProcessTaskLifecycleSink(sink: TaskLifecycleSink | null): TaskLifecycleSink | null {
  const previous = processSink;
  processSink = sink;
  return previous;
}

interface OpenTaskTurn {
  startedAt: number;
  turnNumber: number;
  runner: "agent" | "external";
  toolNames: string[];
  toolCallCount: number;
  providerId?: string;
  modelId?: string;
  reasoningLevel?: string;
}

const MAX_OPEN_TURNS = 64;
const MAX_TOOL_NAMES = 32;
const openTurns = new WeakMap<AgentRuntimeInternal, Map<string, OpenTaskTurn>>();

const CATEGORY_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

function category(value: unknown): string | undefined {
  return typeof value === "string" && CATEGORY_PATTERN.test(value) ? value : undefined;
}

const MODEL_PATTERN = /^[A-Za-z0-9_.:@+-][A-Za-z0-9_.:@+/-]{0,127}$/;

/** A provider or model identifier; a local file path (absolute, home-relative or under a user folder) is dropped. */
function modelLabel(value: unknown): string | undefined {
  if (typeof value !== "string" || !MODEL_PATTERN.test(value)) return undefined;
  return /(^|\/)(Users|home|private|var|tmp|Volumes)\//.test(value) ? undefined : value;
}

function emit(fact: TaskLifecycleFact): void {
  if (!processSink) return;
  try {
    processSink(fact);
  } catch {
    // The archive never affects a task.
  }
}

function eventTime(event: SessionEvent): number {
  return event.timestamp instanceof Date ? event.timestamp.getTime() : Date.now();
}

/** Called by the two task-turn entry points right after their TurnStarted event is stored. */
export function noteTaskTurnStarted(
  runtime: AgentRuntimeInternal,
  event: SessionEvent,
  traceContext: TraceContext,
  runner: "agent" | "external",
): void {
  if (!processSink || runtime.config.ephemeral === true) return;
  const turnId = traceContext.turnId;
  if (!turnId || event.type !== SessionEventType.TurnStarted) return;
  let turns = openTurns.get(runtime);
  if (!turns) {
    turns = new Map();
    openTurns.set(runtime, turns);
  }
  // One start per turn: a repeated notice for the same turn is not a second task start.
  if (turns.has(String(turnId))) return;
  if (turns.size >= MAX_OPEN_TURNS) turns.delete(turns.keys().next().value as string);
  const payload = (event.payload ?? {}) as { turnNumber?: unknown };
  const turnNumber = typeof payload.turnNumber === "number" ? payload.turnNumber : 0;
  const at = eventTime(event);
  turns.set(String(turnId), { startedAt: at, turnNumber, runner, toolNames: [], toolCallCount: 0 });
  emit({
    kind: "started",
    at,
    sessionId: String(runtime.sessionId),
    turnId: String(turnId),
    turnNumber,
    runner,
    ...runtimeLabels(runtime),
  });
}

function runtimeLabels(runtime: AgentRuntimeInternal): Pick<TaskLifecycleFact, "mode" | "taskType"> {
  const mode = category(runtime.config.mode);
  const taskType = category(runtime.config.taskType);
  return { ...(mode ? { mode } : {}), ...(taskType ? { taskType } : {}) };
}

/** Called for every stored session event; only events of an open task turn matter. */
export function observeTaskLifecycleEvent(
  runtime: AgentRuntimeInternal,
  event: SessionEvent,
  traceContext: TraceContext,
): void {
  const turns = openTurns.get(runtime);
  const turnId = traceContext.turnId === undefined ? undefined : String(traceContext.turnId);
  if (!turns || !turnId) return;
  const open = turns.get(turnId);
  if (!open) return;
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  switch (event.type) {
    case SessionEventType.ToolCallScheduled: {
      open.toolCallCount += 1;
      const name = category(payload.toolName);
      if (name && open.toolNames.length < MAX_TOOL_NAMES && !open.toolNames.includes(name)) open.toolNames.push(name);
      return;
    }
    case SessionEventType.ModelRequest: {
      if (open.modelId === undefined && (payload.querySource === undefined || payload.querySource === "main_turn")) {
        open.providerId = modelLabel(payload.providerId);
        open.modelId = modelLabel(payload.modelId);
      }
      return;
    }
    case SessionEventType.ModelSelected: {
      const level = category(payload.effectiveReasoningLevel);
      if (level) open.reasoningLevel = level;
      return;
    }
    case SessionEventType.TurnComplete:
    case SessionEventType.TurnError:
      break;
    default:
      return;
  }
  turns.delete(turnId);
  if (runtime.config.ephemeral === true) return;
  const at = eventTime(event);
  let kind: TaskLifecycleOutcome;
  let errorCategory: string | undefined;
  if (event.type === SessionEventType.TurnError) {
    kind = "failed";
    errorCategory = category((payload.error as Record<string, unknown> | undefined)?.type);
  } else {
    kind = payload.resultType === "cancelled" ? "cancelled" : "completed";
  }
  emit({
    kind,
    at,
    sessionId: String(runtime.sessionId),
    turnId,
    turnNumber: open.turnNumber,
    runner: open.runner,
    ...runtimeLabels(runtime),
    durationMs: Math.max(0, at - open.startedAt),
    toolCallCount: open.toolCallCount,
    ...(open.toolNames.length > 0 ? { toolNames: [...open.toolNames] } : {}),
    ...(open.providerId ? { providerId: open.providerId } : {}),
    ...(open.modelId ? { modelId: open.modelId } : {}),
    ...(open.reasoningLevel ? { reasoningLevel: open.reasoningLevel } : {}),
    ...(errorCategory ? { errorCategory } : {}),
  });
}
