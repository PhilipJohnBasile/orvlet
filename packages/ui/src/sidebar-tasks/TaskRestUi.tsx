/* eslint-disable max-lines -- Settle, snooze, the shelf, the wake clock and auto-settle share the same stored state and one menu. */
// Settle and snooze surfaces (specs/settle-snooze.md): task-menu entries, the custom wake time dialog,
// the "Settled and snoozed" shelf, the wake clock and auto-settle.
import type { OrvletTaskMeta } from "@orvlet/shared";
import { AlarmClock, Archive, CheckCheck, ChevronDown, ChevronRight, Sun } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { Button } from "@/components/ui/button.js";
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu.js";
import { toast } from "@/components/ui/toast.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { useServices } from "@/hooks/useServices.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { findTaskWatch, usePullRequestWatchStore } from "@/pull-request-watch/pullRequestWatchStore.js";
import { logger } from "@/logger.js";
import { showSidebarUndoToast } from "@/sidebar-tasks/sidebarUndo.js";
import { resolveTaskAttentionLevel, taskNeedsAttention } from "@/sidebar-tasks/taskAttention.js";
import { afterTaskSettled, readPinPlace, restorePinPlace } from "@/sidebar-tasks/taskRestEvents.js";
import { useTaskLifecycleActions } from "@/sidebar-tasks/useTaskLifecycleActions.js";
import { isTaskMarkedCompleted } from "@/lib/taskAttentionNavigation.js";
import { cn } from "@/components/lib/utils.js";
import {
  autoSettleCandidateForTask,
  nextLimitResetAt,
  selectAutoSettleKeys,
  snoozeEarlyWakeReason,
  snoozePresetTime,
  TASK_UNDO_WINDOW_MS,
  useTaskRestStore,
  type AutoSettleCandidate,
  type SnoozePresetId,
  type TaskRestEntry,
} from "@/sidebar-tasks/taskRest.js";
import { isTaskListRowActive } from "@/v4/taskListRowActivity.js";

const WAKE_CHECK_MS = 15_000;
export const SNOOZE_PRESETS: readonly SnoozePresetId[] = ["one-hour", "this-evening", "tomorrow-morning", "next-week"];

interface SnoozeDialogState {
  task: OrvletTaskMeta | null;
  isPinned: boolean;
  setPinned: ((pinned: boolean) => void) | null;
  open: (task: OrvletTaskMeta, isPinned: boolean, setPinned: (pinned: boolean) => void) => void;
  close: () => void;
}

const useSnoozeDialogStore = create<SnoozeDialogState>((set) => ({
  task: null,
  isPinned: false,
  setPinned: null,
  open: (task, isPinned, setPinned) => set({ task, isPinned, setPinned }),
  close: () => set({ task: null, setPinned: null }),
}));

/** Applies one rest action with a 5-second Undo that restores the previous entry and the pin. */
function applyRest(options: {
  task: OrvletTaskMeta;
  message: string;
  undoLabel: string;
  undoFailed: string;
  wasPinned: boolean;
  setPinned: (pinned: boolean) => void;
  apply: () => TaskRestEntry | undefined;
  kind: string;
}) {
  const key = buildTaskEntityKey(options.task);
  const pinPlace = options.wasPinned ? readPinPlace(options.task) : null;
  const previous = options.apply();
  // Settling or snoozing removes the pin; Undo puts it back at its exact previous position.
  if (options.wasPinned) options.setPinned(false);
  showSidebarUndoToast({
    kind: options.kind,
    message: options.message,
    undoLabel: options.undoLabel,
    undoFailedMessage: options.undoFailed,
    windowMs: TASK_UNDO_WINDOW_MS,
    inverse: async () => {
      useTaskRestStore.getState().setEntry(key, previous);
      if (options.wasPinned) {
        options.setPinned(true);
        restorePinPlace(options.task, pinPlace);
      }
    },
  });
}

export function TaskRestMenuItems({
  task,
  isPinned,
  setPinned,
}: {
  task: OrvletTaskMeta;
  isPinned: boolean;
  setPinned: (pinned: boolean) => void;
}) {
  const { intl } = useOrvletIntl();
  const { orvletAgentService } = useServices();
  const { environmentService } = useBaseWorkspaceServices();
  const key = buildTaskEntityKey(task);
  const entry = useTaskRestStore((state) => state.entries[key]);
  const autoSettleDisabled = entry?.autoSettleDisabled === true;
  const undoLabel = intl.formatMessage({ id: "taskRest.undo" });
  const undoFailed = intl.formatMessage({ id: "taskRest.undoFailed" });
  const snoozeTo = (until: number, reason: "time" | "limit-reset") =>
    applyRest({
      task,
      kind: "task-snooze",
      message: intl.formatMessage({ id: "taskRest.snoozedToast" }, { time: new Date(until).toLocaleString() }),
      undoLabel,
      undoFailed,
      wasPinned: isPinned,
      setPinned,
      apply: () => useTaskRestStore.getState().snooze(key, until, reason),
    });
  const snoozeUntilLimitReset = async () => {
    try {
      const result = await orvletAgentService.readProviderRateLimits?.({
        workspacePath: task.workspacePath,
        ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
        sessionId: task.taskId,
      });
      const resetAt = result ? nextLimitResetAt(result.providers, Date.now()) : undefined;
      if (resetAt === undefined) {
        toast(intl.formatMessage({ id: "taskRest.noLimitReset" }));
        return;
      }
      snoozeTo(resetAt, "limit-reset");
    } catch (error) {
      logger.warn("[TaskRest] could not read the usage limit reset time", error);
      toast(intl.formatMessage({ id: "taskRest.noLimitReset" }));
    }
  };
  return (
    <>
      <ContextMenuItem
        data-testid="task-settle"
        onSelect={() => {
          applyRest({
            task,
            kind: "task-settle",
            message: intl.formatMessage({ id: "taskRest.settledToast" }),
            undoLabel,
            undoFailed,
            wasPinned: isPinned,
            setPinned,
            apply: () => useTaskRestStore.getState().settle(key),
          });
          afterTaskSettled(task, environmentService);
        }}
      >
        <CheckCheck className="size-4" />
        {intl.formatMessage({ id: "taskRest.settle" })}
      </ContextMenuItem>
      <ContextMenuSub>
        <ContextMenuSubTrigger data-testid="task-snooze">
          <AlarmClock className="size-4" />
          {intl.formatMessage({ id: "taskRest.snooze" })}
        </ContextMenuSubTrigger>
        <ContextMenuSubContent className="w-56">
          {SNOOZE_PRESETS.map((preset) => (
            <ContextMenuItem
              key={preset}
              data-testid={`task-snooze-${preset}`}
              onSelect={() => snoozeTo(snoozePresetTime(preset, Date.now()), "time")}
            >
              {intl.formatMessage({ id: `taskRest.preset.${preset}` })}
            </ContextMenuItem>
          ))}
          <ContextMenuItem data-testid="task-snooze-limit-reset" onSelect={() => void snoozeUntilLimitReset()}>
            {intl.formatMessage({ id: "taskRest.untilLimitReset" })}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem
            data-testid="task-snooze-custom"
            onSelect={() => useSnoozeDialogStore.getState().open(task, isPinned, setPinned)}
          >
            {intl.formatMessage({ id: "taskRest.custom" })}
          </ContextMenuItem>
        </ContextMenuSubContent>
      </ContextMenuSub>
      <ContextMenuItem
        data-testid="task-auto-settle-toggle"
        onSelect={() => useTaskRestStore.getState().setAutoSettleDisabled(key, !autoSettleDisabled)}
      >
        <Archive className="size-4" />
        {intl.formatMessage({ id: autoSettleDisabled ? "taskRest.autoSettleEnable" : "taskRest.autoSettleDisable" })}
      </ContextMenuItem>
    </>
  );
}

function toDateTimeLocal(time: number): string {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Custom wake time: a date and time, or a duration in minutes. Mounted once in the sidebar. */
export function TaskSnoozeDialogHost() {
  const { intl } = useOrvletIntl();
  const { task, isPinned, setPinned, close } = useSnoozeDialogStore();
  const [when, setWhen] = useState("");
  const [minutes, setMinutes] = useState("");
  useEffect(() => {
    if (task) {
      setWhen(toDateTimeLocal(Date.now() + 3_600_000));
      setMinutes("");
    }
  }, [task]);
  if (!task) return null;
  const parsedMinutes = Number(minutes);
  const fromMinutes = minutes.trim() !== "" && Number.isFinite(parsedMinutes) && parsedMinutes > 0 ? Date.now() + parsedMinutes * 60_000 : undefined;
  const fromDate = when ? new Date(when).getTime() : Number.NaN;
  const until = fromMinutes ?? fromDate;
  const valid = Number.isFinite(until) && until > Date.now();
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : close())}>
      <DialogContent data-testid="task-snooze-dialog" className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "taskRest.custom.title" })}</DialogTitle>
          <DialogDescription>{intl.formatMessage({ id: "taskRest.custom.description" })}</DialogDescription>
        </DialogHeader>
        <label className="flex flex-col gap-1 text-ui-sm">
          {intl.formatMessage({ id: "taskRest.custom.dateTime" })}
          <input
            type="datetime-local"
            data-testid="task-snooze-datetime"
            className="rounded-md border bg-background px-2 py-1"
            value={when}
            onChange={(event) => setWhen(event.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1 text-ui-sm">
          {intl.formatMessage({ id: "taskRest.custom.minutes" })}
          <input
            type="number"
            min={1}
            data-testid="task-snooze-minutes"
            className="rounded-md border bg-background px-2 py-1"
            value={minutes}
            onChange={(event) => setMinutes(event.target.value)}
          />
        </label>
        <DialogFooter>
          <Button variant="outline" onClick={close}>
            {intl.formatMessage({ id: "common.cancel" })}
          </Button>
          <Button
            data-testid="task-snooze-confirm"
            disabled={!valid}
            onClick={() => {
              const key = buildTaskEntityKey(task);
              applyRest({
                task,
                kind: "task-snooze",
                message: intl.formatMessage({ id: "taskRest.snoozedToast" }, { time: new Date(until).toLocaleString() }),
                undoLabel: intl.formatMessage({ id: "taskRest.undo" }),
                undoFailed: intl.formatMessage({ id: "taskRest.undoFailed" }),
                wasPinned: isPinned,
                setPinned: setPinned ?? (() => undefined),
                apply: () => useTaskRestStore.getState().snooze(key, until, "time"),
              });
              close();
            }}
          >
            {intl.formatMessage({ id: "taskRest.snooze" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The tasks of a workspace group split into active and resting ones. Resting tasks are settled, snoozed, or
 * marked completed (finished); the open task always stays in the active list so it never disappears under the user.
 */
export function useTaskRestSplit(tasks: readonly OrvletTaskMeta[], openTaskId?: string | null) {
  const entries = useTaskRestStore((state) => state.entries);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), WAKE_CHECK_MS);
    return () => window.clearInterval(timer);
  }, []);
  return useMemo(() => {
    const active: OrvletTaskMeta[] = [];
    const resting: OrvletTaskMeta[] = [];
    for (const task of tasks) {
      const entry = entries[buildTaskEntityKey(task)];
      const isResting =
        (entry !== undefined && (entry.settledAt !== undefined || (entry.snoozedUntil ?? 0) > now)) ||
        (isTaskMarkedCompleted(task) && task.taskId !== openTaskId);
      (isResting ? resting : active).push(task);
    }
    return { active, resting };
  }, [entries, now, openTaskId, tasks]);
}

/**
 * Wakes expired snoozes (no message is sent) and auto-settles idle tasks. Mounted once in the sidebar
 * with every task the window knows. A task with a run, a pending question or approval, or a pin is skipped.
 */
export function useTaskRestClock(tasks: readonly OrvletTaskMeta[]) {
  const tasksRef = useMemo(() => ({ current: tasks }), [tasks]);
  const { environmentService } = useBaseWorkspaceServices();
  useEffect(() => {
    const run = () => {
      const now = Date.now();
      useTaskRestStore.getState().expire(now);
      const data = useTaskRestStore.getState();
      // A snoozed task that now waits for the user, failed, or was written to wakes at once (row 3179).
      for (const task of tasksRef.current) {
        const key = buildTaskEntityKey(task);
        const reason = snoozeEarlyWakeReason(data.entries[key], {
          attentionLevel: resolveTaskAttentionLevel(task),
          ...(task.lastUserMessageAt ? { lastUserMessageAt: task.lastUserMessageAt } : {}),
        });
        if (reason) useTaskRestStore.getState().wake(key);
      }
      if (!data.settings.autoSettleEnabled) return;
      const watches = usePullRequestWatchStore.getState().watches;
      const candidates: AutoSettleCandidate[] = tasksRef.current.map((task) =>
        autoSettleCandidateForTask({
          key: buildTaskEntityKey(task),
          updatedAt: task.updatedAt,
          active: isTaskListRowActive(task),
          needsAttention: taskNeedsAttention(task),
          // The list this clock reads excludes pinned tasks (the task index lists them separately), so a pin is never settled.
          pinned: false,
          ...(task.lastUserMessageAt ? { lastUserMessageAt: task.lastUserMessageAt } : {}),
          watch: findTaskWatch(watches, task),
          linkedPullRequestCount: task.pullRequests?.length ?? 0,
        }),
      );
      for (const key of selectAutoSettleKeys(candidates, data, now)) {
        useTaskRestStore.getState().settle(key, now);
        const task = tasksRef.current.find((candidate) => buildTaskEntityKey(candidate) === key);
        if (task) afterTaskSettled(task, environmentService);
      }
    };
    run();
    const timer = window.setInterval(run, WAKE_CHECK_MS);
    return () => window.clearInterval(timer);
  }, [environmentService, tasksRef]);
}

/**
 * "Settled" with a count: the resting tasks of one workspace (settled, snoozed or finished) in a collapsed
 * section. Each row opens its task and offers Wake now, Un-settle or Reopen. The count line keeps the full
 * name "Settled and snoozed" in its tooltip.
 */
export function TaskRestShelf({
  tasks,
  onSelectTask,
  remoteSessionId,
}: {
  tasks: readonly OrvletTaskMeta[];
  onSelectTask?: (taskId: string) => void;
  remoteSessionId?: string;
}) {
  const { intl } = useOrvletIntl();
  const [open, setOpen] = useState(false);
  if (tasks.length === 0) return null;
  return (
    <div data-testid="task-rest-shelf" data-expanded={String(open)} data-count={String(tasks.length)} className="mt-0.5">
      <button
        type="button"
        data-testid="task-rest-shelf-toggle"
        aria-expanded={open}
        title={intl.formatMessage({ id: "taskRest.shelf" }, { count: tasks.length })}
        className="flex h-8 w-full items-center gap-1.5 rounded-lg px-2.5 text-left text-ui-sm font-medium text-foreground-subtle outline-none transition-colors hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30"
        onClick={() => setOpen((value) => !value)}
      >
        {open ? <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" /> : <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />}
        <span className="min-w-0 flex-1 truncate">{intl.formatMessage({ id: "taskRest.shelfLabel" })}</span>
        <span className="shrink-0 tabular-nums">{tasks.length}</span>
      </button>
      {open
        ? tasks.map((task) => (
            <TaskRestShelfRow key={buildTaskEntityKey(task)} task={task} onSelectTask={onSelectTask} remoteSessionId={remoteSessionId} />
          ))
        : null}
    </div>
  );
}

function TaskRestShelfRow({
  task,
  onSelectTask,
  remoteSessionId,
}: {
  task: OrvletTaskMeta;
  onSelectTask?: (taskId: string) => void;
  remoteSessionId?: string;
}) {
  const { intl } = useOrvletIntl();
  const key = buildTaskEntityKey(task);
  const entry = useTaskRestStore((state) => state.entries[key]);
  const lifecycle = useTaskLifecycleActions(task, remoteSessionId ? { remoteSessionId } : {});
  const resting = entry !== undefined && (entry.settledAt !== undefined || entry.snoozedUntil !== undefined);
  const snoozed = entry?.settledAt === undefined && entry?.snoozedUntil !== undefined;
  const finishedOnly = !resting && isTaskMarkedCompleted(task);
  const Leading = snoozed ? AlarmClock : CheckCheck;
  const status = finishedOnly
    ? intl.formatMessage({ id: "taskQuickActions.completedLabel" })
    : snoozed
      ? intl.formatMessage({ id: "taskRest.wakesAt" }, { time: new Date(entry!.snoozedUntil!).toLocaleString() })
      : intl.formatMessage({ id: "taskRest.settledLabel" });
  return (
    <div
      data-testid={`task-rest-row-${task.taskId}`}
      className="group/rest-row flex min-h-8 items-center gap-2 rounded-lg pl-2.5 pr-1 text-ui-sm text-foreground-subtle hover:bg-hover"
    >
      <Leading className="size-3.5 shrink-0" aria-hidden="true" />
      <button
        type="button"
        data-testid={`task-rest-open-${task.taskId}`}
        disabled={!onSelectTask}
        onClick={() => onSelectTask?.(task.taskId)}
        className={cn("min-w-0 flex-1 truncate text-left text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/30", !onSelectTask && "cursor-default")}
      >
        {task.title}
      </button>
      <span className="shrink-0">{status}</span>
      <Button
        variant="ghost"
        size="sm"
        data-testid={`task-rest-wake-${task.taskId}`}
        disabled={finishedOnly && !lifecycle}
        onClick={() => (finishedOnly ? lifecycle?.onToggleCompleted() : useTaskRestStore.getState().wake(key))}
      >
        <Sun className="size-3" />
        {intl.formatMessage({ id: finishedOnly ? "taskRest.reopen" : snoozed ? "taskRest.wakeNow" : "taskRest.unsettle" })}
      </Button>
    </div>
  );
}
