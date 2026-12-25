// Settings > Diagnostics > Task processes (specs/process-monitor.md): processes started by tasks and
// terminals with their owner, CPU and memory history, and Stop (SIGTERM; Force stop asks first).
import type { MonitoredProcess } from "@orvlet/shared/process-monitor";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

const POLL_MS = 3_000;
const FORCE_AFTER_MS = 5_000;

function Sparkline({ values, label }: { values: number[]; label: string }) {
  const max = Math.max(1, ...values);
  const points = values.map((value, index) => `${(index / Math.max(1, values.length - 1)) * 60},${16 - (value / max) * 16}`).join(" ");
  return (
    <svg width="60" height="16" role="img" aria-label={label} className="inline-block text-foreground-subtle">
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1" />
    </svg>
  );
}

function ownerLabel(process: MonitoredProcess): string {
  return process.owner.kind === "task" ? `Task ${process.owner.taskId.slice(0, 8)}` : `Terminal ${process.owner.terminalId.slice(0, 8)}`;
}

export function TaskProcessMonitorCard() {
  const { terminalService } = useServices();
  const confirm = useConfirmDialog();
  const [processes, setProcesses] = useState<MonitoredProcess[]>([]);
  const [stoppedAt, setStoppedAt] = useState<Record<number, number>>({});
  const [now, setNow] = useState(() => Date.now());
  const [message, setMessage] = useState("");

  const refresh = useCallback(async () => {
    try {
      setProcesses(await terminalService.listProcesses());
      setNow(Date.now());
    } catch (error) {
      logger.warn("[ProcessMonitor] listing failed", { error: String(error) });
    }
  }, [terminalService]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const stop = async (process: MonitoredProcess, signal: "SIGTERM" | "SIGKILL") => {
    const approved = await confirm({
      title: signal === "SIGTERM" ? "Stop this process?" : "Force stop this process?",
      description:
        signal === "SIGTERM"
          ? `${process.command}\n\nIt is asked to stop (SIGTERM). Unsaved work in it may be lost.`
          : `${process.command}\n\nIt did not stop when asked. Force stopping (SIGKILL) ends it immediately.`,
      confirmLabel: signal === "SIGTERM" ? "Stop" : "Force stop",
    });
    if (!approved) return;
    const result = await terminalService.stopProcess({ pid: process.pid, startedAt: process.startedAt, signal });
    setMessage(result.stopped ? "" : (result.reason ?? "The process could not be stopped."));
    if (result.stopped && signal === "SIGTERM") setStoppedAt((current) => ({ ...current, [process.pid]: Date.now() }));
    void refresh();
  };

  return (
    <SettingsSubsection
      title="Task processes"
      description="Programs started by tasks and terminals on this Mac, with the task or terminal that owns each. Stop asks the program to quit; Force stop is offered only if it keeps running."
    >
      <div data-testid="task-process-monitor" className="space-y-1 text-ui-sm">
        {processes.length === 0 ? (
          <p className="text-foreground-subtle" data-testid="task-process-empty">No task or terminal programs are running.</p>
        ) : (
          processes.map((process) => {
            const requested = stoppedAt[process.pid];
            const canForce = requested !== undefined && now - requested >= FORCE_AFTER_MS;
            return (
              <div key={`${process.pid}-${process.startedAt}`} data-testid={`process-row-${process.pid}`} className="flex items-center gap-2">
                <span className="w-16 shrink-0 tabular-nums">{process.pid}</span>
                <span className="w-28 shrink-0 truncate" data-testid="process-owner">{ownerLabel(process)}</span>
                <span className="min-w-0 flex-1 truncate font-mono" title={process.command}>{process.command}</span>
                <span className="w-16 shrink-0 text-right tabular-nums">{process.cpuPercent.toFixed(1)}%</span>
                <Sparkline values={process.history.map((sample) => sample.cpuPercent)} label="CPU history" />
                <span className="w-20 shrink-0 text-right tabular-nums">{(process.rssBytes / 1048576).toFixed(0)} MB</span>
                <Sparkline values={process.history.map((sample) => sample.rssBytes)} label="Memory history" />
                <Button size="sm" variant="outline" data-testid={`process-stop-${process.pid}`} onClick={() => void stop(process, "SIGTERM")}>
                  Stop
                </Button>
                {canForce ? (
                  <Button size="sm" variant="destructive" data-testid={`process-force-${process.pid}`} onClick={() => void stop(process, "SIGKILL")}>
                    Force stop
                  </Button>
                ) : null}
              </div>
            );
          })
        )}
        {message ? <p className="text-destructive" data-testid="task-process-message">{message}</p> : null}
      </div>
    </SettingsSubsection>
  );
}
