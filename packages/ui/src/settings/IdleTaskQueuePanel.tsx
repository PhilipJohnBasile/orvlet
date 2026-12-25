// Idle-time tasks (specs/idle-time-tasks.md): submit one-shot tasks that start when this Mac has
// spare capacity, and follow them in a local queue. The panel is presentational: the Automations page
// connects it to the automation store, the agent service and IPlatformService.
import { useEffect, useId, useRef, useState } from "react";
import { PlusIcon } from "lucide-react";
import {
  IDLE_TASK_DEFAULT_IDLE_MINUTES,
  IDLE_TASK_DEFAULT_MODE,
  IDLE_TASK_STATUS_LABELS,
  formatMinuteOfDay,
  idleTaskQueuePositions,
  idleTaskQueueStatus,
  type IdleTaskConditions,
  type IdleTaskMode,
  type IdleTaskSignals,
  type OrvletAutomation,
  type OrvletAutomationRun,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { cn } from "@/components/lib/utils.js";
import { logger } from "@/logger.js";

export interface IdleTaskSubmission {
  title: string;
  prompt: string;
  mode: IdleTaskMode;
  idleConditions: IdleTaskConditions;
}

export interface IdleTaskQueuePanelProps {
  /** Idle-time tasks of the current project (automations with idleConditions). */
  tasks: OrvletAutomation[];
  /** Each task's run history, newest first, when loaded. */
  runsByTask: Record<string, OrvletAutomationRun[] | undefined>;
  /** Project the new task runs in; absent disables submitting. */
  projectLabel?: string;
  busy?: boolean;
  error?: string | null;
  /** When true, collapse the create form behind an "+ Add idle-time task" disclosure button so templates stay visible. */
  collapsibleForm?: boolean;
  onSubmit: (submission: IdleTaskSubmission) => Promise<boolean>;
  onCancel: (automationId: string) => void;
  onRemove: (automationId: string) => void;
  onOpenTask?: (automation: OrvletAutomation, sessionId: string) => void;
  onLoadRuns: (automationId: string) => void;
  /** IPlatformService.getIdleTaskSignals; absent on platforms without local signals. */
  readSignals?: () => Promise<IdleTaskSignals>;
  /** Changes when the Automations page refreshes, so the current signals are read again. */
  refreshKey?: number;
}

const IDLE_MINUTE_CHOICES = [0, 5, 10, 15, 30, 60] as const;

function idleMinutesLabel(minutes: number): string {
  return minutes === 0 ? "Don't wait for input" : `${minutes} minutes`;
}

function parseTimeOfDay(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/u.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}

function describeSignals(signals: IdleTaskSignals): string {
  const idleMinutes = Math.floor(signals.idleSeconds / 60);
  const parts = [
    idleMinutes === 0 ? "in use now" : `idle for ${idleMinutes} minute${idleMinutes === 1 ? "" : "s"}`,
    signals.onBatteryPower === undefined ? "power source unknown" : signals.onBatteryPower ? "on battery" : "on power",
  ];
  if (signals.thermalState && signals.thermalState !== "unknown") parts.push(`thermal state ${signals.thermalState}`);
  if (signals.runningTaskCount > 0) parts.push(`${signals.runningTaskCount} task${signals.runningTaskCount === 1 ? "" : "s"} running`);
  return `Right now: ${parts.join(", ")}.`;
}

function describeConditions(conditions: OrvletAutomation["idleConditions"]): string {
  if (!conditions) return "";
  if (conditions === "unreadable") return "Conditions could not be read.";
  const parts = [
    conditions.idleMinutes === 0 ? "no input wait" : `idle ${conditions.idleMinutes} min`,
    conditions.requireAcPower ? "on power" : "battery allowed",
  ];
  if (conditions.allowedHours) {
    parts.push(
      `${formatMinuteOfDay(conditions.allowedHours.startMinute)}–${formatMinuteOfDay(conditions.allowedHours.endMinute)}${conditions.stopAtWindowEnd ? ", stops at the end" : ""}`,
    );
  }
  return parts.join(" · ");
}

export function IdleTaskQueuePanel({
  tasks,
  runsByTask,
  projectLabel,
  busy = false,
  error,
  collapsibleForm = false,
  onSubmit,
  onCancel,
  onRemove,
  onOpenTask,
  onLoadRuns,
  readSignals,
  refreshKey,
}: IdleTaskQueuePanelProps) {
  const formId = useId();
  const [formOpen, setFormOpen] = useState(!collapsibleForm);
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [mode, setMode] = useState<IdleTaskMode>(IDLE_TASK_DEFAULT_MODE);
  const [idleMinutes, setIdleMinutes] = useState<number>(IDLE_TASK_DEFAULT_IDLE_MINUTES);
  const [requireAcPower, setRequireAcPower] = useState(true);
  const [limitHours, setLimitHours] = useState(false);
  const [startTime, setStartTime] = useState("22:00");
  const [endTime, setEndTime] = useState("07:00");
  const [stopAtWindowEnd, setStopAtWindowEnd] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [signals, setSignals] = useState<IdleTaskSignals | null>(null);

  // The reader is read through a ref so a new function identity on every render never re-reads.
  const readSignalsRef = useRef(readSignals);
  readSignalsRef.current = readSignals;
  const canReadSignals = readSignals !== undefined;
  useEffect(() => {
    const read = readSignalsRef.current;
    if (!read) return;
    let cancelled = false;
    void read()
      .then((next) => {
        if (!cancelled) setSignals(next);
      })
      .catch((readError: unknown) => logger.warn("[idle-time-tasks] signals could not be read", readError));
    return () => {
      cancelled = true;
    };
  }, [canReadSignals, refreshKey]);

  // Each task's latest run is its result: (re)load the runs of started tasks until the run ended.
  const taskKeys = tasks.map((task) => `${task.automationId}:${task.runCount}:${task.lifecycleStatus}`).join("|");
  useEffect(() => {
    for (const task of tasks) {
      if (task.runCount === 0 && task.lifecycleStatus === "active") continue;
      const outcome = runsByTask[task.automationId]?.[0]?.outcome;
      if (outcome === "succeeded" || outcome === "failed" || outcome === "stopped") continue;
      onLoadRuns(task.automationId);
    }
    // taskKeys and refreshKey capture the changes that matter; runsByTask is read, not watched, so
    // a load never triggers another.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskKeys, refreshKey]);

  const entries = tasks.map((task) => {
    const latestRun = runsByTask[task.automationId]?.[0];
    return { task, latestRun, status: idleTaskQueueStatus(task, latestRun) };
  });
  const positions = idleTaskQueuePositions(
    entries.map((entry) => ({ automationId: entry.task.automationId, createdAt: entry.task.createdAt, status: entry.status })),
  );
  const ordered = [...entries].sort((a, b) => b.task.createdAt - a.task.createdAt);

  const submit = async () => {
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) {
      setFormError("Write what the task should do.");
      return;
    }
    let allowedHours: IdleTaskConditions["allowedHours"];
    if (limitHours) {
      const startMinute = parseTimeOfDay(startTime);
      const endMinute = parseTimeOfDay(endTime);
      if (startMinute === null || endMinute === null || startMinute === endMinute) {
        setFormError("Choose allowed hours that start and end at different times.");
        return;
      }
      allowedHours = { startMinute, endMinute };
    }
    setFormError(null);
    const created = await onSubmit({
      title: title.trim() || trimmedPrompt.split("\n")[0]!.slice(0, 80),
      prompt: trimmedPrompt,
      mode,
      idleConditions: {
        idleMinutes,
        requireAcPower,
        ...(allowedHours ? { allowedHours, ...(stopAtWindowEnd ? { stopAtWindowEnd: true } : {}) } : {}),
      },
    });
    if (created) {
      setTitle("");
      setPrompt("");
      if (collapsibleForm) setFormOpen(false);
    }
  };

  const showForm = !collapsibleForm || formOpen;

  return (
    <section className="flex w-full flex-col gap-4 border-t border-border/75 pt-6" data-testid="idle-task-panel" aria-labelledby={`${formId}-heading`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id={`${formId}-heading`} className="text-ui-lg font-medium text-foreground">
            Idle-time tasks
          </h2>
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
            Start one-shot tasks on their own when this Mac is free. They use your default model, and
            anything that needs approval waits for you.
          </p>
          {signals ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="idle-task-signals">
              {describeSignals(signals)}
            </p>
          ) : null}
        </div>
        {collapsibleForm ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-expanded={formOpen}
            data-testid="idle-task-toggle-form"
            onClick={() => setFormOpen((open) => !open)}
          >
            {formOpen ? "Close" : (
              <>
                <PlusIcon aria-hidden="true" />
                Add idle-time task
              </>
            )}
          </Button>
        ) : null}
      </div>

      {showForm ? (
      <form
        className="flex flex-col gap-3 border-t border-border/75 pt-4"
        data-testid="idle-task-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label className="flex flex-col gap-1">
          <span className="text-ui-base font-medium text-foreground">Task</span>
          <Textarea
            data-testid="idle-task-prompt"
            value={prompt}
            rows={3}
            placeholder="What should Orvlet do when this Mac is free?"
            onChange={(event) => setPrompt(event.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-ui-base font-medium text-foreground">Title (optional)</span>
          <Input data-testid="idle-task-title" value={title} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="flex flex-col gap-1">
            <span id={`${formId}-mode`} className="text-ui-base font-medium text-foreground">
              Mode
            </span>
            <Select value={mode} onValueChange={(next) => setMode(next as IdleTaskMode)}>
              <SelectTrigger aria-labelledby={`${formId}-mode`} data-testid="idle-task-mode" className="h-8 w-full rounded-lg">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="build">Ask before changes</SelectItem>
                <SelectItem value="plan">Plan (read only)</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1">
            <span id={`${formId}-idle`} className="text-ui-base font-medium text-foreground">
              Wait until this Mac has been idle for
            </span>
            <Select value={String(idleMinutes)} onValueChange={(next) => setIdleMinutes(Number(next))}>
              <SelectTrigger aria-labelledby={`${formId}-idle`} data-testid="idle-task-idle-minutes" className="h-8 w-full rounded-lg">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {IDLE_MINUTE_CHOICES.map((minutes) => (
                  <SelectItem key={minutes} value={String(minutes)} data-testid={`idle-task-idle-minutes-${minutes}`}>
                    {idleMinutesLabel(minutes)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <label className="flex items-center gap-2 text-ui-sm">
          <Checkbox
            data-testid="idle-task-require-power"
            checked={requireAcPower}
            onCheckedChange={(checked) => setRequireAcPower(checked === true)}
          />
          Only on power (not on battery)
        </label>
        <label className="flex items-center gap-2 text-ui-sm">
          <Checkbox
            data-testid="idle-task-limit-hours"
            checked={limitHours}
            onCheckedChange={(checked) => setLimitHours(checked === true)}
          />
          Only during these hours
        </label>
        {limitHours ? (
          <div className="flex flex-wrap items-center gap-2 pl-6 text-ui-sm">
            <label className="flex items-center gap-1">
              From
              <Input
                type="time"
                data-testid="idle-task-hours-start"
                className="w-28"
                value={startTime}
                onChange={(event) => setStartTime(event.target.value)}
              />
            </label>
            <label className="flex items-center gap-1">
              to
              <Input
                type="time"
                data-testid="idle-task-hours-end"
                className="w-28"
                value={endTime}
                onChange={(event) => setEndTime(event.target.value)}
              />
            </label>
            <label className="flex items-center gap-2">
              <Checkbox
                data-testid="idle-task-stop-at-end"
                checked={stopAtWindowEnd}
                onCheckedChange={(checked) => setStopAtWindowEnd(checked === true)}
              />
              Stop at the end of these hours
            </label>
          </div>
        ) : null}
        {formError || error ? (
          <p role="alert" className="text-ui-sm text-destructive" data-testid="idle-task-error">
            {formError ?? error}
          </p>
        ) : null}
        <div className="flex items-center justify-between gap-2">
          <span className="text-ui-sm text-foreground-subtle">{projectLabel ? `Runs in ${projectLabel}` : "Open a project first."}</span>
          <Button type="submit" size="sm" variant="outline" data-testid="idle-task-submit" disabled={busy || !projectLabel}>
            Add to queue
          </Button>
        </div>
      </form>
      ) : null}

      {ordered.length > 0 ? (
        <ul className="flex flex-col gap-2" data-testid="idle-task-queue">
          {ordered.map(({ task, latestRun, status }) => {
            const position = positions.get(task.automationId);
            const sessionId = latestRun?.sessionId;
            return (
              <li
                key={task.automationId}
                data-testid="idle-task-row"
                data-idle-task-status={status}
                className="flex flex-col gap-1 rounded-xl border border-border px-4 py-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-ui-base font-medium text-foreground">{task.title}</span>
                  <span
                    data-testid="idle-task-status"
                    className={cn(
                      "shrink-0 rounded-md px-2 py-0.5 text-ui-xs",
                      status === "failed" ? "bg-destructive/10 text-destructive" : "bg-selected text-foreground",
                    )}
                  >
                    {IDLE_TASK_STATUS_LABELS[status]}
                    {position !== undefined ? ` · #${position} in queue` : ""}
                  </span>
                </div>
                <span className="text-ui-sm text-foreground-subtle">
                  {describeConditions(task.idleConditions)} · added {new Date(task.createdAt).toLocaleString()}
                </span>
                {status === "waiting" && task.idleWaitReason ? (
                  <span className="text-ui-sm text-foreground-subtle" data-testid="idle-task-wait-reason">
                    {task.idleWaitReason}
                  </span>
                ) : null}
                {latestRun?.error ? (
                  <span className="text-ui-sm text-destructive" data-testid="idle-task-run-error">
                    {latestRun.error}
                  </span>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  {sessionId && onOpenTask ? (
                    <Button type="button" variant="outline" size="sm" data-testid="idle-task-open" onClick={() => onOpenTask(task, sessionId)}>
                      Open task
                    </Button>
                  ) : null}
                  {status === "queued" || status === "waiting" ? (
                    <Button type="button" variant="outline" size="sm" data-testid="idle-task-cancel" disabled={busy} onClick={() => onCancel(task.automationId)}>
                      Cancel
                    </Button>
                  ) : null}
                  <Button type="button" variant="ghost" size="sm" data-testid="idle-task-remove" disabled={busy} onClick={() => onRemove(task.automationId)}>
                    Remove
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-ui-sm text-foreground-subtle" data-testid="idle-task-empty">
          No idle-time tasks yet.
        </p>
      )}
    </section>
  );
}
