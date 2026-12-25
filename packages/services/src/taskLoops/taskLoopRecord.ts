// In-memory state of one loop, owned by TaskLoopManager (specs/task-loops.md "Ownership").
import type { IDisposable } from "@orvlet/rpc";
import type { StartTaskLoopRequest, TaskLoopIteration, TaskLoopSnapshot, RepairOwner, RepairReceipt } from "@orvlet/shared";
import type { TaskLoopTaskRef } from "./taskLoopPorts.js";

export interface LoopRecord {
  snapshot: TaskLoopSnapshot;
  ref: TaskLoopTaskRef;
  currentInputId: string;
  lastStartedInputId?: string;
  ownTurnOpen: boolean;
  foreignTurnOpen: boolean;
  pendingApprovals: Set<string>;
  lastErrorCode?: string;
  nextContent?: string;
  dialogApproved: boolean;
  usageBaseline?: { tokens: number; costUsd: number | null };
  timer: unknown;
  subscriptions: IDisposable[];
  checkAbort: AbortController | null;
  /** In-flight immutable terminal fact only; never a replay queue. */
  terminalReceipt?: Promise<void>;
  repairOwner?: RepairOwner;
  receiptError?: string;
  /** The run's stored initial checked receipt, for verified repair memory (specs/verified-repair-memory.md). */
  repairInitialReceipt?: Extract<RepairReceipt, { kind: "checked" }>;
}

/** The same task reference used before admission and by the accepted record. */
export function createLoopTaskRef(request: StartTaskLoopRequest): TaskLoopTaskRef {
  return {
    taskId: request.taskId,
    workspacePath: request.workspacePath,
    ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
  };
}

interface InitialLoopState {
  loopId: string;
  startedAt: number;
  dialogApproved: boolean;
  usageBaseline: LoopRecord["usageBaseline"];
  repairOwner: LoopRecord["repairOwner"];
}

/** Builds data only; the manager owns admission, insertion, subscription and dispatch. */
export function createLoopRecord(
  request: StartTaskLoopRequest & { workspaceKey: string },
  command: StartTaskLoopRequest["command"],
  ref: TaskLoopTaskRef,
  initial: InitialLoopState,
): LoopRecord {
  const { loopId, startedAt, dialogApproved, usageBaseline, repairOwner } = initial;
  return {
    snapshot: {
      loopId,
      kind: command.kind,
      ...(command.kind === "ralph" && command.repair ? { repair: true as const } : {}),
      taskId: request.taskId,
      workspaceKey: request.workspaceKey,
      workspacePath: request.workspacePath,
      ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
      prompt: command.prompt,
      status: "running",
      iteration: 0,
      maxIterations: command.maxIterations,
      ...(command.kind === "interval" ? { intervalMs: command.intervalMs } : {}),
      ...(command.kind === "heartbeat" ? { bounds: { ...command.bounds } } : {}),
      errorStreak: 0,
      ...(command.budget ? { budget: { ...command.budget }, spent: { tokens: 0, costUsd: null } } : {}),
      ...(command.kind === "ralph" ? { check: { ...command.check } } : {}),
      history: [],
      startedAt,
      updatedAt: startedAt,
    },
    ref,
    currentInputId: "",
    ownTurnOpen: false,
    foreignTurnOpen: false,
    pendingApprovals: new Set(),
    dialogApproved,
    ...(usageBaseline ? { usageBaseline } : {}),
    timer: null,
    subscriptions: [],
    checkAbort: null,
    ...(repairOwner ? { repairOwner } : {}),
  };
}

export function copyLoopSnapshots(records: Iterable<LoopRecord>, workspaceKey?: string): TaskLoopSnapshot[] {
  return [...records]
    .map((record) => record.snapshot)
    .filter((snapshot) => !workspaceKey || snapshot.workspaceKey === workspaceKey)
    .map((snapshot) => structuredClone(snapshot));
}

export function loopUsageSpent(
  usage: NonNullable<LoopRecord["usageBaseline"]>,
  base: NonNullable<LoopRecord["usageBaseline"]>,
): NonNullable<TaskLoopSnapshot["spent"]> {
  return {
    tokens: Math.max(0, usage.tokens - base.tokens),
    costUsd: usage.costUsd === null ? null : Math.max(0, usage.costUsd - (base.costUsd ?? 0)),
  };
}

/** Correlates data only; current-record and active-status admission stays in the manager. */
export function isLoopOwnOutcome(record: LoopRecord, outcome: { inputId?: string }): boolean {
  if (record.lastStartedInputId !== undefined) {
    if (record.lastStartedInputId !== record.currentInputId) return false;
    return outcome.inputId === undefined || outcome.inputId === record.currentInputId;
  }
  return outcome.inputId === record.currentInputId;
}

export function patchLoopHistory(history: TaskLoopIteration[], patch: Partial<TaskLoopIteration>): TaskLoopIteration[] {
  return history.map((entry, index, all) =>
    index === all.length - 1 ? { ...entry, ...patch } : entry,
  );
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Returns the next data snapshot; the manager supplies and owns the clock. */
export function nextLoopSnapshot(
  snapshot: TaskLoopSnapshot,
  patch: Partial<TaskLoopSnapshot>,
  now: () => number,
): TaskLoopSnapshot {
  const next = { ...snapshot, ...patch, updatedAt: now() };
  if ("nextRunAt" in patch && patch.nextRunAt === undefined) delete next.nextRunAt;
  return next;
}
