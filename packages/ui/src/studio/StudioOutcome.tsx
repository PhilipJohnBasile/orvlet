/**
 * Studio Home (specs/studio.md, S-2): hardware & environment readiness strip, two-tier outcome
 * gallery ("Create & train" 2-up flagship row for scratch pretraining & fine-tuning above
 * "Transform & evaluate" 4-card row), plus recent builds & experiments.
 */
import { useEffect, useMemo, useState } from "react";
import { AlertTriangleIcon, ArrowLeftIcon, BoxesIcon, CheckCircle2Icon, ChevronDownIcon, ChevronRightIcon, CombineIcon, CpuIcon, LockIcon, RocketIcon, ScaleIcon, SparklesIcon, Wand2Icon, XCircleIcon } from "lucide-react";
import type { OrvletEngineModel, StudioProject, TrainingAdapterView, TrainingRequest, TrainingResult, TrainingStateView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { formatBytes } from "@/settings/model-library/modelLibraryShared.js";
import { StudioCompareFlow } from "./StudioCompare.js";
import { StudioFineTuneFlow } from "./StudioFineTuneFlow.js";
import { StudioRecipeFlow } from "./StudioRecipeFlow.js";
import { outcomeRecipe, RECIPE_LABELS, STUDIO_OUTCOMES, type StudioOutcomeId, type StudioRecipePrefill } from "./studioRecipes.js";

type Call = (request: TrainingRequest) => Promise<TrainingResult>;

const OUTCOME_ICONS: Record<StudioOutcomeId, typeof SparklesIcon> = {
  better: SparklesIcon, smaller: Wand2Icon, combine: CombineIcon,
  compare: ScaleIcon, convert: BoxesIcon, scratch: RocketIcon,
};

const CREATE_TIER: readonly { id: StudioOutcomeId; badge: string }[] = [
  { id: "scratch", badge: "TinyGPT · BPE · Frozen splits" },
  { id: "better", badge: "SFT · DPO · GRPO · LoRA" },
];

const READY_TIER: readonly { id: StudioOutcomeId; badge: string }[] = [
  { id: "compare", badge: "Side-by-side · Arena" },
];
const TRANSFORM_ONLY_TIER: readonly { id: StudioOutcomeId; badge: string }[] = [
  { id: "smaller", badge: "Q4 · Q8 · Pruning" },
  { id: "combine", badge: "LoRA · PEFT" },
  { id: "convert", badge: "GGUF → MLX" },
];
const TRANSFORM_TIER: readonly { id: StudioOutcomeId; badge: string }[] = [
  ...TRANSFORM_ONLY_TIER,
  ...READY_TIER,
];
const SETUP_REQUIRED_TIER: readonly { id: StudioOutcomeId; badge: string }[] = [
  ...CREATE_TIER,
  ...TRANSFORM_ONLY_TIER,
];

export function StudioOutcome({
  call,
  onStarted,
  workspacePath,
  onOpenCompare,
  initial,
  initialFlow,
  targetProjectId,
  onOpenTrainTools,
  onOpenModels,
  adapters,
  state,
  projects,
  onCancelTargetProject,
}: {
  call: Call;
  onStarted: (projectId: string) => void;
  workspacePath: string;
  onOpenCompare: () => void;
  initial?: StudioRecipePrefill;
  initialFlow?: StudioOutcomeId;
  targetProjectId?: string;
  onOpenTrainTools: () => void;
  onOpenModels: () => void;
  adapters: readonly TrainingAdapterView[];
  state: TrainingStateView;
  projects?: readonly StudioProject[];
  onCancelTargetProject?: () => void;
}) {
  const { providerSettingsService } = useServices();
  const [flow, setFlow] = useState<StudioOutcomeId | null>(() => {
    if (initialFlow) return initialFlow;
    if (!initial) return null;
    return initial.recipe === "better" || initial.recipe === "combine" || initial.recipe === "convert" || initial.recipe === "scratch"
      ? initial.recipe
      : "smaller";
  });
  const [modelsList, setModelsList] = useState<readonly OrvletEngineModel[]>([]);
  const [memory, setMemory] = useState<{ totalBytes?: number; chipName?: string }>({});
  const [setupWorkflowsOpen, setSetupWorkflowsOpen] = useState(false);

  useEffect(() => {
    if (initialFlow) setFlow(initialFlow);
  }, [initialFlow]);

  useEffect(() => {
    void providerSettingsService
      .getLocalMachineMemory()
      .then((value) =>
        setMemory({ totalBytes: value.totalBytes, ...(value.chipName ? { chipName: value.chipName } : {}) }),
      )
      .catch(() => undefined);
  }, [providerSettingsService]);

  useEffect(() => {
    if (flow) {
      void providerSettingsService
        .listOrvletEngineModels(true)
        .then(setModelsList)
        .catch(() => setModelsList([]));
    }
  }, [flow, providerSettingsService]);

  const outcomeMap = useMemo(
    () => new Map(STUDIO_OUTCOMES.map((card) => [card.id, card])),
    [],
  );
  const activeOutcome = flow ? outcomeMap.get(flow) ?? null : null;
  const pythonReady = state.addon.assessment?.training.ok === true || Boolean(state.addon.python);
  const mlxVersion = state.addon.assessment?.packages["mlx-lm"];

  const recentItems = useMemo(() => {
    const jobs = [...state.jobs]
      .filter((job) => job.kind !== "environment")
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 5);
    return jobs;
  }, [state.jobs]);

  const handleBack = () => {
    if (targetProjectId && onCancelTargetProject) {
      onCancelTargetProject();
      return;
    }
    setFlow(null);
  };

  return (
    <div className="space-y-4 pb-4" data-testid="studio-home">
      {!flow ? (
        <>
          <div className="space-y-1.5">
            {targetProjectId && onCancelTargetProject ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={onCancelTargetProject}
                className="-ml-2 text-foreground-subtle hover:text-foreground"
              >
                <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                Back to project
              </Button>
            ) : null}
            <header className="space-y-1">
              <h1 className="text-ui-xl font-semibold text-foreground">Overview</h1>
              <p className="max-w-[38rem] text-ui-base leading-6 text-foreground-subtle">
                Design and train a model from scratch, fine-tune an existing model on your examples, or compress, merge, and compare builds on this Mac.
              </p>
            </header>
          </div>

          {/* Compact Hardware & Environment Readiness Strip (flat hairline row, no nested boxes) */}
          <div className="space-y-2" data-testid="studio-readiness-strip">
            <div className="flex flex-wrap items-center justify-between gap-3 border-y border-border py-2 text-ui-sm">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="inline-flex items-center gap-1.5 text-foreground">
                  <CpuIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
                  <span className="font-medium">{memory.chipName ?? "Apple Silicon"}</span>
                  {memory.totalBytes ? (
                    <span className="tabular-nums text-foreground-subtle">
                      · {Math.round(memory.totalBytes / 1024 ** 3)} GB unified
                    </span>
                  ) : null}
                </span>

                <span aria-hidden="true" className="hidden h-3.5 w-px bg-border sm:inline-block" />

                <span className="inline-flex items-center gap-1.5 text-foreground-subtle">
                  <StatusDot tone={state.engineAvailable ? "green" : "muted"} />
                  <span>{state.engineAvailable ? "Orvlet Engine ready" : "Orvlet Engine unavailable"}</span>
                </span>

                {pythonReady ? (
                  <>
                    <span aria-hidden="true" className="hidden h-3.5 w-px bg-border sm:inline-block" />
                    <span className="inline-flex items-center gap-1.5">
                      <CheckCircle2Icon className="size-3.5 shrink-0 text-success" aria-hidden="true" />
                      <span className="text-success">Training ready</span>
                      {mlxVersion ? <span className="font-mono text-ui-xs text-foreground-subtle">mlx-lm {mlxVersion}</span> : null}
                    </span>
                  </>
                ) : null}
              </div>

              {pythonReady ? (
                <Button type="button" size="sm" variant="ghost" onClick={onOpenTrainTools}>
                  Training &amp; lab
                </Button>
              ) : null}
            </div>
          </div>

          {(pythonReady
            ? [
                { title: "Create & train", aria: "Create and train", grid: "md:grid-cols-2", items: CREATE_TIER, note: null },
                { title: "Transform & evaluate", aria: "Transform and evaluate", grid: "sm:grid-cols-2", items: TRANSFORM_TIER, note: null },
              ]
            : [
                { title: "Ready now", aria: "Ready now", grid: "grid-cols-1", items: READY_TIER, note: "ready" as const },
                { title: "Requires Python setup", aria: "Requires Python setup", grid: "sm:grid-cols-2 lg:grid-cols-3", items: SETUP_REQUIRED_TIER, note: "setup" as const },
              ]
          ).map((tier) => (
            <section key={tier.title} className="space-y-2" aria-label={tier.aria}>
              <div className="flex flex-wrap items-center gap-2">
                {tier.note === "ready" ? (
                  <CheckCircle2Icon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
                ) : tier.note === "setup" ? (
                  <LockIcon className="size-3.5 shrink-0 text-foreground-subtlest" aria-hidden="true" />
                ) : null}
                <h2 className="text-ui-lg font-medium text-foreground">{tier.title}</h2>
              </div>
              {tier.note === "setup" ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/75 bg-warning/8 px-3.5 py-2 text-ui-sm text-foreground dark:bg-warning/16">
                    <div className="flex min-w-0 flex-1 items-start gap-2">
                      <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
                      <div className="min-w-0">
                        <span className="font-medium text-foreground">Python training add-on isn’t set up.</span>
                        <span className="ml-1.5 text-foreground-subtle">Required for training, quantizing, merging, and GGUF conversion.</span>
                      </div>
                    </div>
                    <Button type="button" size="sm" variant="outline" onClick={onOpenTrainTools} data-testid="studio-home-setup-python">
                      Set up Python
                    </Button>
                  </div>
                  <div className="space-y-1.5 rounded-xl border border-card-border bg-card px-3.5 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-ui-sm font-medium text-foreground">{tier.items.length} training and build workflows</p>
                      <Button type="button" size="sm" variant="outline" aria-expanded={setupWorkflowsOpen} data-testid="studio-setup-workflows-toggle" onClick={() => setSetupWorkflowsOpen((open) => !open)}>
                        <ChevronDownIcon className={`size-3.5 transition-transform ${setupWorkflowsOpen ? "rotate-180" : ""}`} aria-hidden="true" />
                        {setupWorkflowsOpen ? "Hide workflows" : "Preview workflows"}
                      </Button>
                    </div>
                    <p className="text-ui-sm leading-5 text-foreground-subtle">
                      {tier.items.map(({ id }) => outcomeMap.get(id)?.title).filter(Boolean).join(" · ")}
                    </p>
                  </div>
                </div>
              ) : null}
              {tier.note !== "setup" || setupWorkflowsOpen ? (
              <div className={`grid gap-2 ${tier.grid}`}>
                {tier.items.map(({ id, badge }) => {
                  const card = outcomeMap.get(id);
                  if (!card) return null;
                  const Icon = OUTCOME_ICONS[id];
                  const description =
                    id === "scratch"
                      ? "Design a custom decoder-only transformer, train a byte-level BPE tokenizer, and measure held-out loss against baselines."
                      : card.description;
                  const wide = tier.grid === "grid-cols-1";
                  const needsSetup = tier.note === "setup";
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-label={needsSetup ? `${card.title} (requires Python setup)` : card.title}
                      data-testid={`studio-outcome-${id}`}
                      onClick={() => setFlow(id)}
                      className={`group flex rounded-xl border px-4 py-2.5 text-left transition-colors hover:border-input-border-hover hover:bg-surface-hover ${needsSetup ? "border-card-border bg-surface/70" : "border-card-border bg-card shadow-2xs dark:shadow-none"} ${wide ? "w-full items-center gap-3.5" : "h-full flex-col items-start gap-1.5"}`}
                    >
                      {wide ? (
                        <>
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-foreground-subtle transition-colors group-hover:text-foreground">
                            <Icon className="size-4" aria-hidden="true" />
                          </span>
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <span className="block text-ui-base font-medium text-foreground">{card.title}</span>
                            <span className="block text-ui-sm leading-5 text-foreground-subtle">{description}</span>
                          </div>
                          <span className="hidden shrink-0 text-ui-sm text-foreground-subtlest sm:inline">{badge}</span>
                          <ChevronRightIcon className="size-4 shrink-0 text-foreground-subtle transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground" aria-hidden="true" />
                        </>
                      ) : (
                        <>
                          <div className="flex w-full items-center justify-between gap-2">
                            <span className="flex size-7 items-center justify-center rounded-lg border border-border bg-surface text-foreground-subtle transition-colors group-hover:text-foreground">
                              <Icon className="size-4" aria-hidden="true" />
                            </span>
                            {needsSetup ? (
                              <LockIcon className="size-3.5 shrink-0 text-foreground-subtlest" aria-hidden="true" />
                            ) : (
                              <ChevronRightIcon
                                className="size-4 shrink-0 text-foreground-subtle transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
                                aria-hidden="true"
                              />
                            )}
                          </div>
                          <div className="w-full flex-1 space-y-0.5">
                            <span className="block text-ui-base font-medium text-foreground">{card.title}</span>
                            <span className="block text-ui-sm leading-5 text-foreground-subtle">{description}</span>
                          </div>
                          <span className="pt-0.5 text-ui-xs text-foreground-subtlest">{badge}</span>
                        </>
                      )}
                    </button>
                  );
                })}
              </div>
              ) : null}
            </section>
          ))}

          {/* Recent Runs & Experiments */}
          {recentItems.length > 0 ? (
            <section className="space-y-2.5" aria-label="Recent runs">
              <div className="flex items-baseline justify-between gap-2">
                <h2 className="text-ui-lg font-medium text-foreground">Recent builds &amp; runs</h2>
                <span className="text-ui-sm tabular-nums text-foreground-subtle">
                  {state.jobs.filter((j) => j.kind !== "environment").length} total
                </span>
              </div>
              <div className="divide-y divide-border overflow-hidden rounded-xl border border-card-border bg-card">
                {recentItems.map((job) => (
                  <div key={job.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-ui-sm">
                    <div className="flex min-w-0 items-center gap-2.5">
                      {job.state === "completed" ? (
                        <CheckCircle2Icon className="size-3.5 shrink-0 text-success" aria-hidden="true" />
                      ) : job.state === "failed" ? (
                        <XCircleIcon className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
                      ) : (
                        <AlertTriangleIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
                      )}
                      <span className="truncate font-medium text-foreground">{job.name}</span>
                      <span className="rounded-md bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
                        {RECIPE_LABELS[job.kind] ?? job.kind}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 font-mono text-ui-xs tabular-nums text-foreground-subtle">
                      {job.peakMemoryBytes ? <span>{formatBytes(job.peakMemoryBytes)}</span> : null}
                      <span>{job.state}</span>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : null}
        </>
      ) : (
        <>
          <div className="space-y-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label="Choose a different outcome"
              onClick={handleBack}
              className="-ml-2 text-foreground-subtle hover:text-foreground"
            >
              <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
              {targetProjectId ? "Back to project" : "Studio"}
            </Button>
            <header className="space-y-0.5">
              <h1 className="text-ui-xl font-semibold text-foreground">{activeOutcome?.title ?? "Studio"}</h1>
              {activeOutcome ? (
                <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">{activeOutcome.description}</p>
              ) : null}
            </header>
          </div>

          {flow === "compare" ? (
            <StudioCompareFlow
              workspacePath={workspacePath}
              onOpenCompare={onOpenCompare}
              onOpenModels={onOpenModels}
              onBack={handleBack}
            />
          ) : flow === "better" ? (
            <StudioFineTuneFlow
              call={call}
              modelsList={modelsList}
              state={state}
              initial={initial}
              targetProjectId={targetProjectId}
              projects={projects}
              onStarted={onStarted}
              onOpenModels={onOpenModels}
              onOpenTrainTools={onOpenTrainTools}
              onBack={handleBack}
            />
          ) : (
            <StudioRecipeFlow
              recipe={outcomeRecipe(flow) as Exclude<import("./studioRecipes.js").StudioRecipeId, "better">}
              initial={initial}
              models={modelsList}
              adapters={adapters}
              state={state}
              call={call}
              targetProjectId={targetProjectId}
              projects={projects}
              onStarted={onStarted}
              onOpenModels={onOpenModels}
              onOpenTrainTools={onOpenTrainTools}
              onBack={handleBack}
            />
          )}
        </>
      )}
    </div>
  );
}
