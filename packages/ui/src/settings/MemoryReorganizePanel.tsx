// Settings → Memory → Reorganize memory (specs/memory-reorganize.md): pick past tasks of the active
// project, run the background job on the Local Host, then review the diff and accept all or part.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { IMemoryService, MemoryReorganizeJobState, MemoryReorganizeTaskOption } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { MemoryReorganizeDiff } from "@/settings/MemoryReorganizeDiff.js";

const MAX_TASKS = 20;
const POLL_MS = 1_000;

export type MemoryReorganizeService = Pick<
  IMemoryService,
  | "listReorganizeTasks"
  | "startMemoryReorganize"
  | "getMemoryReorganize"
  | "cancelMemoryReorganize"
  | "acceptMemoryReorganize"
  | "discardMemoryReorganize"
>;

const PHASE_LABEL: Record<MemoryReorganizeJobState["status"], string> = {
  reading: "Reading the chosen tasks…",
  "asking-model": "Asking your model for a reorganized memory set…",
  ready: "Ready to review",
  failed: "The reorganization failed",
  cancelled: "Cancelled; nothing was proposed",
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function MemoryReorganizePanel({
  service,
  target,
  projectLabel,
}: {
  service: MemoryReorganizeService;
  target: { workspacePath: string; workspaceIdentity?: string };
  projectLabel: string;
}) {
  const [tasks, setTasks] = useState<MemoryReorganizeTaskOption[] | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [instructions, setInstructions] = useState("");
  const [job, setJob] = useState<MemoryReorganizeJobState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { workspacePath, workspaceIdentity } = target;
  const scope = useMemo(
    () => ({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }),
    [workspaceIdentity, workspacePath],
  );
  const running = job?.status === "reading" || job?.status === "asking-model";

  useEffect(() => {
    let active = true;
    setTasks(null);
    setSelected(new Set());
    setJob(null);
    service.listReorganizeTasks(scope).then(
      (next) => active && setTasks(next),
      (reason: unknown) => active && setError(message(reason)),
    );
    service.getMemoryReorganize(scope).then(
      (next) => active && setJob(next),
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [scope, service]);

  // While the job runs, its phase is read once a second; the Host owns the job.
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      service.getMemoryReorganize(scope).then(setJob, (reason: unknown) => setError(message(reason)));
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, scope, service]);

  const taskTitles = useMemo(() => new Map((tasks ?? []).map((task) => [task.taskId, task.title])), [tasks]);

  const toggle = (taskId: string, on: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (on && next.size < MAX_TASKS) next.add(taskId);
      if (!on) next.delete(taskId);
      return next;
    });

  const start = useCallback(async () => {
    setError(null);
    try {
      setJob(
        await service.startMemoryReorganize({
          ...scope,
          taskIds: [...selected],
          ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
        }),
      );
    } catch (reason) {
      setError(message(reason));
    }
  }, [instructions, scope, selected, service]);

  const act = useCallback(
    async (work: () => Promise<void>) => {
      setBusy(true);
      setError(null);
      try {
        await work();
      } catch (reason) {
        setError(message(reason));
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const candidate = job?.status === "ready" ? job.candidate : undefined;
  return (
    <SettingsSubsection
      title="Reorganize memory"
      description={`Reread ${projectLabel}'s memory and chosen past tasks with your model and review a reorganized copy. Your memory stays as it is until you accept entries.`}
    >
      <div className="space-y-3 rounded-xl border border-border p-4" data-testid="memory-reorganize-panel">
        {candidate ? (
          <MemoryReorganizeDiff
            candidate={candidate}
            target={scope}
            taskTitles={taskTitles}
            busy={busy}
            onAccept={(entryIds) =>
              void act(async () => {
                const result = await service.acceptMemoryReorganize({ ...scope, jobId: candidate.jobId, entryIds });
                toast(`Wrote ${result.written.length} and archived ${result.archived.length} memory entries`);
                setJob(null);
              })
            }
            onDiscard={() =>
              void act(async () => {
                await service.discardMemoryReorganize({ ...scope, jobId: candidate.jobId });
                setJob(null);
              })
            }
          />
        ) : (
          <>
            <p className="text-ui-sm text-foreground-subtle">Choose up to {MAX_TASKS} saved tasks to learn from.</p>
            {tasks === null ? (
              <p className="text-ui-sm text-foreground-subtle">Loading tasks…</p>
            ) : tasks.length === 0 ? (
              <p className="text-ui-sm text-foreground-subtle">This project has no saved tasks yet.</p>
            ) : (
              <ul className="max-h-56 space-y-1 overflow-auto" aria-label="Tasks to learn from">
                {tasks.map((task) => (
                  <li key={task.taskId} className="flex items-center gap-2" data-testid="memory-reorganize-task">
                    <Checkbox
                      aria-label={task.title}
                      checked={selected.has(task.taskId)}
                      disabled={task.hidden || running}
                      onCheckedChange={(value) => toggle(task.taskId, value === true)}
                    />
                    <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground">{task.title}</span>
                    {task.hidden ? <span className="text-ui-xs text-foreground-subtlest">Hidden from memory</span> : null}
                  </li>
                ))}
              </ul>
            )}
            <Textarea
              aria-label="Instructions for the reorganization"
              placeholder="Optional instructions, for example: keep release notes separate"
              maxLength={2_000}
              value={instructions}
              disabled={running}
              onChange={(event) => setInstructions(event.target.value)}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                disabled={running || selected.size === 0}
                data-testid="memory-reorganize-start"
                onClick={() => void start()}
              >
                Reorganize
              </Button>
              {running ? (
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="memory-reorganize-cancel"
                  onClick={() => void act(() => service.cancelMemoryReorganize(scope))}
                >
                  Cancel
                </Button>
              ) : null}
              {job ? (
                <span className="text-ui-sm text-foreground-subtle" data-testid="memory-reorganize-status">
                  {PHASE_LABEL[job.status]}
                  {job.error ? `: ${job.error}` : ""}
                </span>
              ) : null}
            </div>
          </>
        )}
        {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
      </div>
    </SettingsSubsection>
  );
}
