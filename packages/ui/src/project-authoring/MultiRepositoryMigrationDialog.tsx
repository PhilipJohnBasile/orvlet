// Local, reviewed entry point for coordinated tasks across selected repositories.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FolderPlus, GitBranch, Loader2, Play, RotateCcw, Square, Workflow } from "lucide-react";
import {
  topologicalRepositoryOrder,
  type MultiRepositoryMigrationPipelineRecord,
  type MultiRepositoryMigrationRepositoryInput,
  type IOrvletTaskService,
} from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useOrvletTaskService } from "@/hooks/useOrvletTaskService.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { errorText, projectAuthoringTargetKey, type ProjectAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";

interface RepositoryDraft extends MultiRepositoryMigrationRepositoryInput {
  current: boolean;
}

function basename(path: string): string {
  return path.replace(/[\\/]+$/u, "").split(/[\\/]/u).at(-1) || path;
}

function statusLabel(status: MultiRepositoryMigrationPipelineRecord["status"]): string {
  if (status === "running") return "Running";
  if (status === "completed") return "Completed";
  if (status === "failed") return "Failed";
  if (status === "stopped") return "Stopped";
  return "Needs attention";
}

function repositoryStatusLabel(status: MultiRepositoryMigrationPipelineRecord["repositories"][number]["status"]): string {
  return status.replaceAll("-", " ");
}

interface MultiRepositoryMigrationDialogProps {
  target: ProjectAuthoringTarget;
  remoteSessionId?: string;
  onClose: () => void;
  onOpenTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
  service: Pick<IOrvletTaskService, "startMultiRepositoryMigrationPipeline" | "listMultiRepositoryMigrationPipelines" | "stopMultiRepositoryMigrationPipeline" | "resumeMultiRepositoryMigrationPipeline">;
  platform: Pick<IPlatformService, "selectDirectory">;
}

export function MultiRepositoryMigrationDialog(props: MultiRepositoryMigrationDialogProps) {
  const key = projectAuthoringTargetKey(props.target, props.remoteSessionId);
  return <MultiRepositoryMigrationDialogForTarget key={key} {...props} />;
}

function MultiRepositoryMigrationDialogForTarget({
  target,
  remoteSessionId,
  onClose,
  onOpenTask,
  service,
  platform,
}: MultiRepositoryMigrationDialogProps) {
  const mounted = useRef(false);
  const [goal, setGoal] = useState("");
  const [repositories, setRepositories] = useState<RepositoryDraft[]>(() => [{
    id: "current-project",
    label: basename(target.workspacePath),
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    dependsOn: [],
    current: true,
  }]);
  const [pipelines, setPipelines] = useState<MultiRepositoryMigrationPipelineRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const plan = useMemo(() => {
    try {
      return { order: topologicalRepositoryOrder(repositories), error: null };
    } catch (planError) {
      return { order: [] as string[], error: errorText(planError) };
    }
  }, [repositories]);

  const refresh = useCallback(async () => {
    const items = await service.listMultiRepositoryMigrationPipelines({
      ownerWorkspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { ownerWorkspaceIdentity: target.workspaceIdentity } : {}),
    });
    if (mounted.current) setPipelines(items);
  }, [service, target.workspaceIdentity, target.workspacePath]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const items = await service.listMultiRepositoryMigrationPipelines({
          ownerWorkspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { ownerWorkspaceIdentity: target.workspaceIdentity } : {}),
        });
        if (!cancelled) {
          setPipelines(items);
          setError(null);
        }
      } catch (loadError) {
        if (!cancelled) setError(errorText(loadError));
      }
    };
    void load();
    const timer = setInterval(() => void load(), 1_500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [service, target.workspaceIdentity, target.workspacePath]);

  const addRepository = async () => {
    if (!mounted.current || remoteSessionId) return;
    setError(null);
    try {
      const selectedPath = await platform.selectDirectory();
      if (!mounted.current || !selectedPath) return;
      if (repositories.some((repository) => repository.workspacePath === selectedPath)) {
        setError("That repository is already in this pipeline.");
        return;
      }
      const id = crypto.randomUUID();
      const previous = repositories.at(-1);
      setRepositories((current) => [...current, {
        id,
        label: basename(selectedPath),
        workspacePath: selectedPath,
        dependsOn: previous ? [previous.id] : [],
        current: false,
      }]);
    } catch (selectionError) {
      if (mounted.current) setError(errorText(selectionError));
    }
  };

  const removeRepository = (id: string) => {
    setRepositories((current) => current
      .filter((repository) => repository.id !== id)
      .map((repository) => ({ ...repository, dependsOn: repository.dependsOn.filter((dependency) => dependency !== id) })));
  };

  const toggleDependency = (repositoryId: string, dependencyId: string, checked: boolean) => {
    setRepositories((current) => current.map((repository) => repository.id !== repositoryId
      ? repository
      : {
          ...repository,
          dependsOn: checked
            ? [...new Set([...repository.dependsOn, dependencyId])]
            : repository.dependsOn.filter((dependency) => dependency !== dependencyId),
        }));
  };

  const start = async () => {
    if (!mounted.current || remoteSessionId || !goal.trim() || repositories.length < 2 || plan.error) return;
    setBusy(true);
    setError(null);
    try {
      await service.startMultiRepositoryMigrationPipeline({
        ownerWorkspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { ownerWorkspaceIdentity: target.workspaceIdentity } : {}),
        goal,
        repositories: repositories.map(({ current: _current, ...repository }) => repository),
      });
      if (!mounted.current) return;
      setGoal("");
      await refresh();
    } catch (startError) {
      if (mounted.current) setError(errorText(startError));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const stop = async (pipelineId: string) => {
    if (!mounted.current || remoteSessionId) return;
    setBusy(true);
    setError(null);
    try {
      await service.stopMultiRepositoryMigrationPipeline({
        ownerWorkspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { ownerWorkspaceIdentity: target.workspaceIdentity } : {}),
        pipelineId,
      });
      if (!mounted.current) return;
      await refresh();
    } catch (stopError) {
      if (mounted.current) setError(errorText(stopError));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const resume = async (pipelineId: string) => {
    if (!mounted.current || remoteSessionId) return;
    setBusy(true);
    setError(null);
    try {
      await service.resumeMultiRepositoryMigrationPipeline({
        ownerWorkspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { ownerWorkspaceIdentity: target.workspaceIdentity } : {}),
        pipelineId,
      });
      if (!mounted.current) return;
      await refresh();
    } catch (resumeError) {
      if (mounted.current) setError(errorText(resumeError));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const openTask = (repository: MultiRepositoryMigrationPipelineRecord["repositories"][number]) => {
    if (!repository.taskId) return;
    onOpenTask(repository.workspacePath, repository.taskId, repository.workspaceIdentity);
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[88vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Multi-repository migration</DialogTitle>
          <DialogDescription>
            Review the local repositories and dependency order. Orvlet starts one ordinary agent task at a time and waits for each prerequisite to finish.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <label className="block space-y-1.5">
            <span className="text-ui-sm font-medium">Migration goal</span>
            <Textarea
              aria-label="Migration goal"
              value={goal}
              onChange={(event) => setGoal(event.currentTarget.value)}
              maxLength={4_000}
              rows={3}
              placeholder="Describe the coordinated refactor to make in these repositories…"
            />
          </label>

          <section aria-label="Selected repositories" className="space-y-2 rounded-lg border border-border p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-ui-sm font-medium"><GitBranch className="size-4" />Repositories</div>
              <Button type="button" variant="outline" size="sm" onClick={() => void addRepository()} disabled={busy || Boolean(remoteSessionId) || repositories.length >= 20}>
                <FolderPlus aria-hidden="true" />Add repository
              </Button>
            </div>
            <div className="space-y-3">
              {repositories.map((repository) => (
                <div key={repository.id} className="rounded-md bg-surface p-2.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="truncate text-ui-sm font-medium">{repository.label}</div>
                      <div className="truncate font-mono text-ui-xs text-foreground-subtle">{repository.workspacePath}</div>
                    </div>
                    {!repository.current ? (
                      <Button type="button" variant="ghost" size="xs" onClick={() => removeRepository(repository.id)} disabled={busy}>
                        Remove
                      </Button>
                    ) : <span className="shrink-0 text-ui-xs text-foreground-subtle">Current project</span>}
                  </div>
                  {repositories.length > 1 ? (
                    <fieldset className="mt-2 border-t border-border pt-2">
                      <legend className="mb-1 text-ui-xs text-foreground-subtle">Wait for these repositories</legend>
                      <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                        {repositories.filter((candidate) => candidate.id !== repository.id).map((candidate) => (
                          <label key={candidate.id} className="inline-flex items-center gap-1.5 text-ui-xs">
                            <Checkbox
                              checked={repository.dependsOn.includes(candidate.id)}
                              onCheckedChange={(checked) => toggleDependency(repository.id, candidate.id, checked === true)}
                              disabled={busy}
                            />
                            {candidate.label}
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  ) : null}
                </div>
              ))}
            </div>
          </section>

          <section aria-label="Execution order" className="space-y-2 rounded-lg border border-border p-3">
            <div className="flex items-center gap-2 text-ui-sm font-medium"><Workflow className="size-4" />Execution order</div>
            {plan.error ? <p className="text-ui-xs text-destructive">{plan.error}</p> : (
              <ol className="list-decimal space-y-1 pl-5 text-ui-sm">
                {plan.order.map((id) => {
                  const repository = repositories.find((item) => item.id === id)!;
                  return <li key={id}>{repository.label}</li>;
                })}
              </ol>
            )}
          </section>

          {pipelines.length ? (
            <section aria-label="Migration runs" className="space-y-2">
              <h3 className="text-ui-sm font-medium">Runs for this project</h3>
              {pipelines.map((pipeline) => (
                <article key={pipeline.id} className="space-y-2 rounded-lg border border-border p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-ui-sm font-medium">{statusLabel(pipeline.status)}</p>
                      <p className="truncate text-ui-xs text-foreground-subtle">{pipeline.goal}</p>
                    </div>
                    <div className="flex shrink-0 gap-2">
                      {pipeline.status === "running" && !pipeline.stopRequested ? (
                        <Button type="button" variant="outline" size="xs" onClick={() => void stop(pipeline.id)} disabled={busy}>
                          <Square aria-hidden="true" />Stop
                        </Button>
                      ) : null}
                      {(pipeline.status === "running" || (pipeline.status === "needs-attention" && !pipeline.stopRequested)) ? (
                        <Button type="button" variant="outline" size="xs" onClick={() => void resume(pipeline.id)} disabled={busy}>
                          {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : <RotateCcw aria-hidden="true" />}
                          Resume
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <ul className="space-y-1">
                    {pipeline.repositoryOrder.map((id) => {
                      const repository = pipeline.repositories.find((item) => item.id === id)!;
                      return (
                        <li key={id} className="flex items-center justify-between gap-3 text-ui-xs">
                          <span className="min-w-0 truncate">{repository.label}: {repositoryStatusLabel(repository.status)}</span>
                          {repository.taskId ? (
                            <Button type="button" variant="ghost" size="xs" onClick={() => openTask(repository)}>
                              Open task
                            </Button>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </article>
              ))}
            </section>
          ) : null}

          {error ? <p role="alert" className="text-ui-xs text-destructive">{error}</p> : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>Close</Button>
          <Button type="button" onClick={() => void start()} disabled={busy || Boolean(remoteSessionId) || !goal.trim() || repositories.length < 2 || Boolean(plan.error)}>
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : <Play aria-hidden="true" />}
            Start pipeline
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Resolves the task service for the initiating local project and platform folder picker. */
export function MultiRepositoryMigrationDialogHost(props: {
  target: ProjectAuthoringTarget;
  remoteSessionId?: string;
  onClose: () => void;
  onOpenTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
}) {
  const service = useOrvletTaskService(props.target.workspacePath, null, props.target.workspaceIdentity);
  const platform = usePlatform();
  return <MultiRepositoryMigrationDialog {...props} service={service} platform={platform} />;
}
