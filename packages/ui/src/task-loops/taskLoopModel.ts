// Text and state helpers for the task loop header and panel (specs/task-loops.md "Interface").
import { create } from "zustand";
import {
  describeTaskLoopKind,
  formatTaskLoopDuration,
  isTaskLoopActive,
  type TaskLoopCommand,
  type TaskLoopSnapshot,
} from "@orvlet/shared";

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** "Loop · 2/3 · next 10:15:30" and friends. */
export function describeTaskLoopChip(loop: TaskLoopSnapshot): string {
  const kind = loop.repair ? "Repair" : describeTaskLoopKind(loop.kind);
  const progress = `${loop.iteration}/${loop.maxIterations}`;
  switch (loop.status) {
    case "running":
      return `${kind} · ${progress} · running`;
    case "waiting":
      return loop.nextRunAt
        ? `${kind} · ${progress} · ${loop.kind === "heartbeat" ? "next check-in" : "next"} ${clock(loop.nextRunAt)}`
        : `${kind} · ${progress} · waiting`;
    case "waiting-for-task":
      return `${kind} · ${progress} · waiting for the current turn`;
    case "waiting-for-approval":
      return `${kind} · waiting for your approval`;
    case "checking":
      return `${kind} · ${progress} · checking`;
    case "check-approval":
      return `${kind} · ${progress} · check needs approval`;
    case "passed":
      return `${kind} · check passed`;
    case "finished":
      return `${kind} · finished`;
    case "check-failed":
      return `${kind} · check still failing`;
    case "stopped":
      return `${kind} · stopped`;
    case "failed":
      return `${kind} · failed`;
  }
}

/** The toast after `/loop` or `/heartbeat` started. */
export function describeTaskLoopStart(command: TaskLoopCommand): string {
  const limit = `up to ${command.maxIterations} ${command.maxIterations === 1 ? "iteration" : "iterations"}`;
  switch (command.kind) {
    case "interval":
      return `Loop started: every ${formatTaskLoopDuration(command.intervalMs)}, ${limit}.`;
    case "heartbeat":
      return `Heartbeat started: the agent picks the next check-in between ${formatTaskLoopDuration(command.bounds.minMs)} and ${formatTaskLoopDuration(command.bounds.maxMs)}, ${limit}.`;
    case "ralph":
      return command.repair
        ? `Repair started: checks ${command.check.command} before the first agent turn and after successful turns, ${limit}.`
        : `Ralph loop started: runs ${command.check.command} after each iteration, ${limit}.`;
  }
}

export function describeTaskLoopFinal(loop: TaskLoopSnapshot): string {
  return loop.stopReason ?? describeTaskLoopChip(loop);
}

export function isGoodTaskLoopEnd(loop: TaskLoopSnapshot): boolean {
  return loop.status === "passed" || loop.status === "finished";
}

export { isTaskLoopActive };

interface TaskLoopPanelState {
  /** Loop whose details panel is open above the composer. */
  openLoopId: string | null;
  /** Finished loops the user closed; their chip and panel stay hidden. */
  hiddenLoopIds: ReadonlySet<string>;
  toggle(loopId: string): void;
  hide(loopId: string): void;
}

export const useTaskLoopPanelStore = create<TaskLoopPanelState>((set) => ({
  openLoopId: null,
  hiddenLoopIds: new Set(),
  toggle: (loopId) => set((state) => ({ openLoopId: state.openLoopId === loopId ? null : loopId })),
  hide: (loopId) =>
    set((state) => ({
      hiddenLoopIds: new Set([...state.hiddenLoopIds, loopId]),
      openLoopId: state.openLoopId === loopId ? null : state.openLoopId,
    })),
}));

/**
 * The runtime mode a composer mode choice means while a loop runs in the task (specs/task-loops.md,
 * "Permissions"). Loop turns carry no mode, so without this the task would keep the mode of the last
 * message the user sent even after the menu shows another one. `value` is what the mode menu sends:
 * a permission mode, "plan" or "plan-off". Returns null for a value that is not a mode.
 */
export function loopRuntimeModeForSwitch(
  current: { mode?: string | undefined; planEnabled?: boolean | undefined },
  value: string,
): "build" | "edit" | "plan" | "yolo" | null {
  const permission = (mode: string | undefined) =>
    mode === "edit" || mode === "yolo" ? mode : "build";
  if (value === "plan") return "plan";
  if (value === "plan-off") return permission(current.mode === "plan" ? "build" : current.mode);
  if (value !== "build" && value !== "edit" && value !== "yolo") return null;
  return current.planEnabled ? "plan" : value;
}
