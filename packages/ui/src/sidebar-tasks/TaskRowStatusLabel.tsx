// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A sidebar task's status as a coloured word plus an icon with a live elapsed time (DESIGN.md "Status").
import { CircleAlert, CircleX, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "@/components/lib/utils.js";
import { useBackgroundTicker } from "@/hooks/useBackgroundActivity.js";
import type { TaskListRowActivity } from "@/v4/taskListRowActivity.js";
import {
  TASK_STATUS_CLOCK_STALE_MS,
  advanceTaskStatusClock,
  formatTaskElapsed,
  type TaskRowStatusKind,
  type TaskStatusClock,
} from "@/lib/taskRowStatus.js";

const TICK_MS = 5_000;
const clocks = new Map<string, TaskStatusClock>();
const mountedRows = new Map<string, number>();
const pendingPrunes = new Map<string, ReturnType<typeof setTimeout>>();

/** Status clocks still kept; exported for tests. */
export function taskStatusClockCount(): number {
  return clocks.size;
}

// A clock is kept while a row shows it. After the last row for a task unmounts the clock is dropped
// once it would be stale anyway (advanceTaskStatusClock restarts a clock older than the stale window),
// so a row remounted soon after (collapse, scroll) keeps its elapsed time and the map never grows.
function retainClock(statusKey: string): () => void {
  const pending = pendingPrunes.get(statusKey);
  if (pending !== undefined) {
    clearTimeout(pending);
    pendingPrunes.delete(statusKey);
  }
  mountedRows.set(statusKey, (mountedRows.get(statusKey) ?? 0) + 1);
  return () => {
    const remaining = (mountedRows.get(statusKey) ?? 1) - 1;
    if (remaining > 0) {
      mountedRows.set(statusKey, remaining);
      return;
    }
    mountedRows.delete(statusKey);
    const prune = setTimeout(() => {
      pendingPrunes.delete(statusKey);
      if (!mountedRows.has(statusKey)) clocks.delete(statusKey);
    }, TASK_STATUS_CLOCK_STALE_MS);
    // Under Node (tests, server rendering) the pending prune must not keep the process alive.
    (prune as unknown as { unref?: () => void }).unref?.();
    pendingPrunes.set(statusKey, prune);
  };
}

export function taskRowStartupLabel(
  phase: TaskListRowActivity["phase"] | undefined,
  startupPhase?: string,
): string | undefined {
  if (phase !== "prewarming") return undefined;
  const trimmed = startupPhase?.trim();
  return trimmed || "Starting session";
}

export function taskRowSubagentWaitLabel(
  parkedOnSubagents?: boolean,
  activeSubagentCount?: number,
): string | undefined {
  if (!parkedOnSubagents) return undefined;
  if (typeof activeSubagentCount === "number" && activeSubagentCount > 0) {
    return `Waiting on ${activeSubagentCount} subagents`;
  }
  return "Waiting on subagents";
}

// Palette steps chosen for 4.5:1 text contrast on the Clean sidebar tone in both appearances; the semantic
// tokens (warning/destructive) are too light as 12px text on the light sidebar.
const TONE: Record<TaskRowStatusKind, string> = {
  working: "text-sky-700 dark:text-sky-300",
  waiting: "text-amber-700 dark:text-amber-400",
  failed: "text-red-700 dark:text-red-400",
};

export function TaskRowStatusLabel({
  statusKey,
  kind,
  label,
  providerBrand,
  parkedOnSubagents,
  activeSubagentCount,
  showElapsed = true,
  className,
}: {
  /** Stable task identity (workspace identity plus task id). */
  statusKey: string;
  kind: TaskRowStatusKind;
  label: string;
  providerBrand?: string;
  parkedOnSubagents?: boolean;
  activeSubagentCount?: number;
  showElapsed?: boolean;
  className?: string;
}) {
  const [now, setNow] = useState(() => Date.now());
  const clock = advanceTaskStatusClock(clocks.get(statusKey), kind, now);
  clocks.set(statusKey, clock);
  useEffect(() => retainClock(statusKey), [statusKey]);
  // The elapsed time is a clock for user-started work: the background policy never pauses it, but it
  // stops while the window is hidden and catches up when it is shown again.
  useBackgroundTicker(() => setNow(Date.now()), kind === "failed" || !showElapsed ? null : TICK_MS, {
    kind: "foreground",
  });
  const elapsed = kind !== "failed" && showElapsed ? formatTaskElapsed(now - clock.since) : null;
  const Icon = kind === "working" ? LoaderCircle : kind === "waiting" ? CircleAlert : CircleX;

  const subagentWait = taskRowSubagentWaitLabel(parkedOnSubagents, activeSubagentCount);
  const effectiveLabel = subagentWait ?? label;
  const brand = providerBrand?.trim();

  return (
    <span
      data-task-status={kind}
      className={cn("inline-flex shrink-0 items-center gap-1 text-ui-sm font-medium", TONE[kind], className)}
    >
      <Icon
        aria-hidden="true"
        className={cn("size-3.5 shrink-0", kind === "working" && "animate-spin motion-reduce:animate-none")}
      />
      {brand ? (
        <span
          data-provider-brand={brand}
          className="inline-flex items-center rounded px-1 py-0.5 text-ui-xs font-medium bg-accent text-accent-foreground"
        >
          {brand}
        </span>
      ) : null}
      <span className="whitespace-nowrap">
        {effectiveLabel}
        {elapsed ? <span className="ml-1 tabular-nums font-normal text-foreground-subtle">{elapsed}</span> : null}
      </span>
    </span>
  );
}
