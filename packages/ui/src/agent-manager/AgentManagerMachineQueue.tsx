// Machine queue section of the Agent Manager (specs/machine-scheduler.md, ledger row 2900): every
// agent's build, app run, GPU job and timed benchmark in one list, with the slots, the memory and
// swap guard and why each waiting job has not started. The Local Host's runner owns the queue; this
// view keeps only the last snapshot it read and re-reads it every two seconds while it is shown.
import { useCallback, useEffect, useState } from "react";
import { CpuIcon, RefreshCw } from "lucide-react";
import type { IMachineSchedulerService } from "@orvlet/services";
import type { MachineSchedulerSnapshot } from "@orvlet/shared/machine-scheduler-snapshot";
import { Button } from "@/components/ui/button.js";
import { ToolbarIconButton } from "@/ToolbarIconButton.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import {
  MACHINE_JOB_KIND_LABELS,
  machineDeadlockText,
  machineFinishedCount,
  machineGuardText,
  machineJobReason,
  machineJobTimeText,
  machineMemoryText,
  machineQueueJobs,
  machineQueueSummary,
  machineSlotText,
} from "@/agent-manager/machineQueueModel.js";

const REFRESH_MS = 2_000;

function useMachineQueue(service: IMachineSchedulerService | null) {
  const [snapshot, setSnapshot] = useState<MachineSchedulerSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      setSnapshot(await service.getMachineScheduler());
      setError(null);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      logger.warn("[machine-queue] could not read the queue", { error: message });
      setError(message);
    }
  }, [service]);
  useEffect(() => {
    if (!service) return;
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refresh, service]);
  return { snapshot, setSnapshot, error, refresh };
}

export function AgentManagerMachineQueue() {
  const service = useOptionalBaseWorkspaceServices()?.machineSchedulerService ?? null;
  if (!service) return null;
  return <MachineQueuePanel service={service} />;
}

export function MachineQueuePanel({ service }: { service: IMachineSchedulerService }) {
  const { snapshot, setSnapshot, error, refresh } = useMachineQueue(service);
  const [pending, setPending] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const jobs = machineQueueJobs(snapshot);
  const guard = snapshot ? machineGuardText(snapshot) : null;
  const deadlock = snapshot ? machineDeadlockText(snapshot) : null;
  const finished = machineFinishedCount(snapshot);

  const run = useCallback(
    async (action: () => Promise<MachineSchedulerSnapshot>) => {
      setPending("busy");
      try {
        setSnapshot(await action());
        setNotice(null);
        return true;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        logger.warn("[machine-queue] command failed", { error: message });
        setNotice(message);
        return false;
      } finally {
        setPending(null);
      }
    },
    [setSnapshot],
  );

  return (
    <section
      aria-label="Machine queue"
      data-testid="agent-manager-machine-queue"
      className="flex flex-col gap-2 border-t border-border/60 pt-3"
    >
      <div className="flex min-w-0 items-center gap-2 py-0.5">
        <CpuIcon aria-hidden className="size-4 shrink-0 text-foreground-subtle" />
        <h2 className="text-ui-lg font-medium text-foreground">Machine queue</h2>
        <span className="min-w-0 truncate text-ui-sm text-foreground-subtlest" data-testid="machine-queue-summary">
          {machineQueueSummary(snapshot)}
        </span>
        <ToolbarIconButton
          label="Refresh machine queue"
          icon={<RefreshCw className="size-3.5" aria-hidden="true" />}
          size="icon-sm"
          className="ml-auto"
          onClick={() => void refresh()}
        />
      </div>
      {snapshot ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-border bg-surface px-3 py-1.5">
          <p className="font-sans text-ui-sm tabular-nums text-foreground" data-testid="machine-queue-memory">
            {machineMemoryText(snapshot)}
          </p>
          <p className="font-sans text-ui-sm tabular-nums text-foreground-subtle" data-testid="machine-queue-slots">
            {machineSlotText(snapshot)}
          </p>
        </div>
      ) : null}
      {guard ? (
        <p role="status" className="text-ui-sm text-destructive" data-testid="machine-queue-guard">
          {guard}
        </p>
      ) : null}
      {deadlock ? (
        <p role="status" className="text-ui-sm text-destructive" data-testid="machine-queue-deadlock">
          {deadlock}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          Could not read the machine queue: {error}
        </p>
      ) : null}
      {notice ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {notice}
        </p>
      ) : null}
      {snapshot && jobs.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="machine-queue-empty">
          No agent jobs are queued. Agents submit one with{" "}
          <code className="rounded-sm border border-border bg-tag px-1 py-0.5 font-mono text-ui-sm text-foreground">
            orvlet machine run
          </code>
          , and it appears here.
        </p>
      ) : null}
      <ul className="flex flex-col gap-1.5">
        {jobs.map((job) => (
          <li
            key={job.id}
            data-testid="machine-queue-job"
            data-job-id={job.id}
            data-state={job.state}
            className="flex items-start gap-2 rounded-lg border border-border px-2 py-1.5"
          >
            <span className="shrink-0 rounded-sm bg-tag px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
              {MACHINE_JOB_KIND_LABELS[job.kind]}
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-ui-base font-medium text-foreground">{job.label}</span>
              <span className="text-ui-sm text-foreground-subtle" data-testid="machine-queue-job-reason">
                {job.agent} · {machineJobTimeText(job, Date.now())} · {machineJobReason(snapshot!, job)}
              </span>
            </div>
            {job.state === "running" || job.state === "queued" || job.state === "deadlocked" ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pending !== null}
                aria-label={`${job.state === "deadlocked" ? "Remove" : "Cancel"} ${job.label}`}
                onClick={() => void run(() => service.cancelMachineJob({ id: job.id }))}
              >
                {job.state === "deadlocked" ? "Remove" : "Cancel"}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {finished > 0 ? (
        <div className="flex items-center gap-2 px-2">
          <span className="text-ui-sm text-foreground-subtlest">{finished} finished</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={pending !== null}
            onClick={() => void run(() => service.clearFinishedMachineJobs())}
          >
            Clear finished
          </Button>
        </div>
      ) : null}
    </section>
  );
}
