/**
 * Studio (specs/studio.md, S-1): the full-page surface for creating and training models. A rail of
 * projects (Imported first) and, for the selected project, Clean Pro tonal tabs, the Run Observatory,
 * and inline quick-launch actions so an empty project is never a dead-end.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { FolderPlusIcon, RocketIcon, Trash2Icon } from "lucide-react";
import {
  STUDIO_IMPORTED_ID,
  buildStudioWorkspace,
  isTrainingJobActive,
  studioProjectViews,
  type StudioProject,
  type StudioSection,
  type TrainingJob,
  type TrainingRequest,
  type TrainingResult,
  type TrainingStateView,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Empty } from "@/components/ui/empty.js";
import { PageShell } from "@/components/ui/page-shell.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { StudioOutcome } from "./StudioOutcome.js";
import { StudioProjectRail } from "./StudioProjectRail.js";
import { StudioResultCard } from "./StudioResultCard.js";
import { StudioRunControls } from "./StudioRunControls.js";
import { StudioErrorBanner, StudioUnavailableNotice } from "./StudioStatusNotices.js";
import { forkPrefill, RECIPE_LABELS, type StudioOutcomeId, type StudioRecipePrefill } from "./studioRecipes.js";

const STUDIO_HOME = "home";
const TAB_TITLES: Record<string, string> = {
  data: "Data",
  runs: "Runs",
  models: "Models",
  evals: "Evals",
  registry: "Registry",
};

function latestRun(jobs: readonly TrainingJob[]) {
  return [...jobs].sort((a, b) => b.createdAt - a.createdAt)[0];
}

export function StudioView({
  onOpenTrainTools,
  onOpenModels,
  onReturnToChat,
  workspacePath,
  workspaceIdentity,
  onOpenCompare,
}: {
  onOpenTrainTools: () => void;
  onOpenModels: () => void;
  onReturnToChat?: () => void;
  workspacePath: string;
  workspaceIdentity?: string;
  onOpenCompare: () => void;
}) {
  const platform = usePlatform();
  const confirm = useConfirmDialog();
  const [state, setState] = useState<TrainingStateView | undefined>(undefined);
  const [projects, setProjects] = useState<readonly StudioProject[]>([]);
  const [selected, setSelected] = useState<string>(STUDIO_HOME);
  const [tab, setTab] = useState<string | null>(null);
  const [fork, setFork] = useState<StudioRecipePrefill | undefined>(undefined);
  const [projectBuildFlow, setProjectBuildFlow] = useState<StudioOutcomeId | "pick" | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [settled, setSettled] = useState(false);
  const trainingSupported = Boolean(platform.trainAndExport);

  const call = useCallback(
    async (request: TrainingRequest): Promise<TrainingResult> => {
      if (!platform.trainAndExport) throw new Error("Studio runs only in the Orvlet desktop app on a Mac.");
      const result = await platform.trainAndExport(request);
      if (result.state) setState(result.state);
      if (result.studioProjects) setProjects(result.studioProjects);
      if (!result.ok) throw new Error(result.error ?? "The request failed.");
      return result;
    },
    [platform],
  );

  const guard = useCallback((work: Promise<unknown>) => {
    setError(null);
    work
      .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
      .finally(() => setSettled(true));
  }, []);

  useEffect(() => {
    if (!trainingSupported) {
      setSettled(true);
      return;
    }
    guard(Promise.all([call({ op: "state" }), call({ op: "listStudioProjects" })]));
  }, [call, guard, trainingSupported]);

  const views = useMemo(() => (state ? studioProjectViews(projects, state) : []), [projects, state]);
  const current = selected === STUDIO_HOME ? undefined : (views.find((view) => view.id === selected) ?? views[0]);
  const latestJob = current && !current.imported ? latestRun(current.jobs) : undefined;
  const jobRunning = Boolean(current?.jobs.some((job) => isTrainingJobActive(job)));

  useEffect(() => {
    if (!jobRunning) return;
    const timer = setInterval(() => guard(call({ op: "state" })), 2000);
    return () => clearInterval(timer);
  }, [jobRunning, call, guard]);

  const sections: StudioSection[] = useMemo(
    () =>
      state && current
        ? buildStudioWorkspace({ ...state, jobs: current.jobs, adapters: current.adapters }).filter(
            (section) => section.items.length > 0,
          )
        : [],
    [state, current],
  );
  const activeTab = sections.find((section) => section.id === tab) ?? sections[0];

  const handleDeleteProject = async (project: { id: string; name: string }) => {
    const ok = await confirm({
      title: `Delete project "${project.name}"?`,
      description: "Runs and adapters stay in your library under Imported; only the project grouping is removed.",
      confirmLabel: "Delete project",
      cancelLabel: "Cancel",
      confirmVariant: "destructive",
    });
    if (ok) {
      guard(call({ op: "deleteStudioProject", id: project.id }).then(() => setSelected(STUDIO_IMPORTED_ID)));
    }
  };

  if (!trainingSupported) {
    return <StudioUnavailableNotice onOpenModels={onOpenModels} />;
  }

  return (
    <div className="flex min-h-0 flex-1" data-testid="studio">
      <StudioProjectRail
        views={views}
        isHome={selected === STUDIO_HOME}
        currentId={current?.id}
        onSelectHome={() => {
          setSelected(STUDIO_HOME);
          setFork(undefined);
          setProjectBuildFlow(undefined);
        }}
        onSelectProject={(id) => {
          setSelected(id);
          setTab(null);
          setProjectBuildFlow(undefined);
        }}
        onCreateProject={(newName, newGoal) => {
          guard(
            call({ op: "createStudioProject", name: newName, goal: newGoal }).then((result) => {
              const created = (result.studioProjects ?? []).find((project) => project.name === newName);
              if (created) {
                setSelected(created.id);
                setProjectBuildFlow(undefined);
              }
            }),
          );
        }}
      />

      <main className="min-w-0 flex-1 overflow-y-auto" data-testid="studio-main">
        <PageShell width="wide" className="gap-3.5">
          {selected === STUDIO_HOME && state ? (
            <StudioOutcome
              call={call}
              workspacePath={workspacePath}
              onOpenCompare={onOpenCompare}
              initial={fork}
              onOpenTrainTools={onOpenTrainTools}
              onOpenModels={onOpenModels}
              adapters={state.adapters}
              state={state}
              projects={projects}
              onStarted={(projectId) => {
                setFork(undefined);
                setSelected(projectId);
                setTab(null);
                guard(call({ op: "state" }));
              }}
            />
          ) : selected === STUDIO_HOME && !settled ? (
            <p className="text-ui-sm text-foreground-subtle">Loading Studio…</p>
          ) : selected === STUDIO_HOME ? null : current ? (
            <>
              <header className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <h1 className="text-ui-xl font-semibold text-foreground" data-testid="studio-project-title">
                    {current.name}
                  </h1>
                  {current.goal ? <p className="text-ui-sm text-foreground-subtle">{current.goal}</p> : null}
                  {current.baseModel ? (
                    <p className="font-mono text-ui-xs text-foreground-subtle">Base model: {current.baseModel}</p>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant={sections.length > 0 ? "outline" : "ghost"}
                    className={sections.length > 0 ? undefined : "text-foreground-subtle hover:text-foreground"}
                    data-testid="studio-open-tools"
                    onClick={onOpenTrainTools}
                  >
                    Training &amp; lab
                  </Button>
                  {!current.imported ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="text-foreground-subtle hover:text-destructive"
                      aria-label={`Delete project ${current.name}`}
                      data-testid="studio-delete-project"
                      onClick={() => void handleDeleteProject(current)}
                    >
                      <Trash2Icon className="size-3.5" aria-hidden="true" />
                      Delete
                    </Button>
                  ) : null}
                </div>
              </header>

              {projectBuildFlow && state ? (
                <StudioOutcome
                  call={call}
                  workspacePath={workspacePath}
                  onOpenCompare={onOpenCompare}
                  initialFlow={projectBuildFlow === "pick" ? undefined : projectBuildFlow}
                  targetProjectId={current.id}
                  onOpenTrainTools={onOpenTrainTools}
                  onOpenModels={onOpenModels}
                  adapters={state.adapters}
                  state={state}
                  projects={projects}
                  onCancelTargetProject={() => setProjectBuildFlow(undefined)}
                  onStarted={(projectId) => {
                    setProjectBuildFlow(undefined);
                    setSelected(projectId);
                    setTab(null);
                    guard(call({ op: "state" }));
                  }}
                />
              ) : (
                <>
                  {latestJob && state ? (
                    <StudioResultCard
                      job={latestJob}
                      state={state}
                      call={call}
                      workspacePath={workspacePath}
                      workspaceIdentity={workspaceIdentity}
                      onOpenTrainTools={onOpenTrainTools}
                      onOpenModels={onOpenModels}
                      onReturnToChat={onReturnToChat}
                      onFork={(job) => {
                        setFork(forkPrefill(job));
                        setSelected(STUDIO_HOME);
                        guard(call({ op: "state" }));
                      }}
                    />
                  ) : null}

                  {sections.length === 0 ? (
                    <Empty
                      data-testid="studio-empty"
                      className="items-start rounded-xl border border-card-border bg-card p-5 text-left [&_[data-slot=empty-icon]]:bg-surface"
                      icon={<FolderPlusIcon aria-hidden="true" />}
                      title="Start building in this project"
                      description="Launch a new scratch pretraining run, fine-tune an existing model, or move a job here from Imported."
                      action={
                        <Button type="button" size="default" onClick={() => setProjectBuildFlow("pick")}>
                          <RocketIcon className="size-4" aria-hidden="true" />
                          Start a build
                        </Button>
                      }
                    />
                  ) : (
                    <>
                      <div role="tablist" className="flex flex-wrap gap-1 border-b border-border pb-2" data-testid="studio-tabs">
                        {sections.map((section) => {
                          const isSelected = section.id === activeTab?.id;
                          return (
                            <button
                              key={section.id}
                              type="button"
                              role="tab"
                              aria-selected={isSelected}
                              data-testid={`studio-tab-${section.id}`}
                              onClick={() => setTab(section.id)}
                              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-ui-sm transition-colors ${
                                isSelected
                                  ? "bg-selected font-medium text-foreground"
                                  : "text-foreground-subtle hover:bg-surface-hover hover:text-foreground"
                              }`}
                            >
                              <span>{TAB_TITLES[section.id] ?? section.title}</span>
                              <span className="font-mono text-ui-xs tabular-nums text-foreground-subtlest">
                                {section.items.length}
                              </span>
                            </button>
                          );
                        })}
                      </div>

                      <ul className="space-y-2" data-testid="studio-items" data-tab={activeTab?.id}>
                        {activeTab?.items.map((item) => {
                          const kind =
                            activeTab.id === "runs"
                              ? "job"
                              : activeTab.id === "models" && current.adapters.some((adapter) => adapter.record.id === item.id)
                                ? "adapter"
                                : null;
                          const otherProjects = views.filter((view) => view.id !== current.id);
                          const run = activeTab.id === "runs" ? current.jobs.find((job) => job.id === item.id) : undefined;
                          return (
                            <li
                              key={item.id}
                              className="flex flex-wrap items-center gap-2 rounded-xl border border-card-border bg-card px-3.5 py-2.5 text-ui-sm"
                              data-testid="studio-item"
                              data-item={item.id}
                            >
                              <span className="min-w-0 flex-1">
                                <span className="font-medium text-foreground">{item.label}</span>{" "}
                                {run ? (
                                  <span
                                    className="rounded-md border border-border bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle"
                                    data-testid="studio-run-recipe"
                                  >
                                    {RECIPE_LABELS[run.kind] ?? run.kind}
                                  </span>
                                ) : null}{" "}
                                <span className="text-foreground-subtle">
                                  · {item.state}
                                  {item.detail ? ` · ${item.detail}` : ""}
                                </span>
                              </span>
                              {item.next ? (
                                <Button type="button" size="sm" variant="ghost" onClick={onOpenTrainTools}>
                                  {item.next.label}
                                </Button>
                              ) : null}
                              {run ? (
                                <StudioRunControls
                                  job={run}
                                  call={call}
                                  onFork={(job) => {
                                    setFork(forkPrefill(job));
                                    setSelected(STUDIO_HOME);
                                    guard(call({ op: "state" }));
                                  }}
                                />
                              ) : null}
                              {kind && otherProjects.length > 0 ? (
                                <Select
                                  value=""
                                  onValueChange={(targetId) => {
                                    if (targetId) {
                                      guard(
                                        call({
                                          op: "assignToStudioProject",
                                          projectId: targetId,
                                          kind,
                                          id: item.id.replace(/^(job|adapter):/u, ""),
                                        }),
                                      );
                                    }
                                  }}
                                >
                                  <SelectTrigger className="h-7 w-40 text-ui-xs" aria-label={`Move ${item.label} to a project`}>
                                    <SelectValue placeholder="Move to project…" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {otherProjects.map((view) => (
                                      <SelectItem key={view.id} value={view.id}>
                                        {view.name}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    </>
                  )}
                </>
              )}
            </>
          ) : !settled ? (
            <p className="text-ui-sm text-foreground-subtle">Loading Studio…</p>
          ) : null}
          {error ? (
            <StudioErrorBanner
              error={error}
              onRetry={() => {
                setSettled(false);
                guard(Promise.all([call({ op: "state" }), call({ op: "listStudioProjects" })]));
              }}
            />
          ) : null}
        </PageShell>
      </main>
    </div>
  );
}
