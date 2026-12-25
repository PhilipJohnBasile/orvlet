/**
 * Run & Experiment Observatory (specs/studio.md, S-2 and S-3):
 *   - Live running state: 6px progress bar, tabular step/throughput/memory metrics, mini loss curve
 *   - Completed state: status header, KPI strip, real SVG loss trajectory, 4-bar held-out baseline
 *     comparison for pretraining experiments, attestation badges, base-model comparison, and distinct
 *     real actions (Use it, Publish, Reveal folder, Verify, Fork).
 */
import { useState } from "react";
import {
  CheckCircle2Icon,
  FolderOpenIcon,
  GitForkIcon,
  Loader2Icon,
  ShieldCheckIcon,
  XCircleIcon,
} from "lucide-react";
import type {
  PretrainingExperimentView,
  TrainingJob,
  TrainingRequest,
  TrainingResult,
  TrainingStateView,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  composerHandoffWorkspaceKey,
  requestComposerModelHandoff,
} from "@/lib/composerModelHandoff.js";
import { activateStudioJobForChat } from "@/lib/localModelHandoff.js";
import { logger } from "@/logger.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { formatBytes } from "@/settings/model-library/modelLibraryShared.js";
import { StudioRunComparison } from "./StudioRunComparison.js";
import { BaselineComparisonChart, LossCurveChart, type LossPoint } from "./StudioTelemetryCharts.js";
import { recipeForJob } from "./studioRecipes.js";

export function latestFineTune(jobs: readonly TrainingJob[]): TrainingJob | undefined {
  return [...jobs].filter((job) => job.kind === "train").sort((a, b) => b.createdAt - a.createdAt)[0];
}

const KIND_LABELS: Record<string, string> = {
  train: "fine-tune",
  fuse: "merged model",
  quantize: "quantized or converted build",
  prune: "pruned model",
  gguf: "GGUF export",
  distill: "distilled adapter",
  pretrain: "model trained from scratch",
  vlm: "vision-language adapter",
  mtp: "MTP adapter",
};

function findPretrainingExperiment(
  job: TrainingJob,
  state: TrainingStateView,
): PretrainingExperimentView | undefined {
  if (job.kind !== "pretrain") return undefined;
  const list = state.pretraining ?? [];
  return (
    list.find((item) => job.outputPath && item.path === job.outputPath) ??
    list.find((item) => item.report.name === job.name)
  );
}

function resultLines(job: TrainingJob, state: TrainingStateView): string[] {
  if (job.kind === "fuse") {
    return [
      `Merged ${job.adapterId ?? "the adapter"} into ${job.baseModel ?? "its base model"}.`,
      "The adapter and base model are unchanged.",
    ];
  }
  if (job.kind === "quantize") {
    return [
      `${job.bits ?? "?"}-bit${job.groupSize ? `, group ${job.groupSize}` : ""} from ${job.baseModel ?? "the source model"}.`,
      job.baseModel?.toLowerCase().includes("gguf")
        ? "Converted from GGUF to an MLX build."
        : "The source model is unchanged.",
    ];
  }
  if (job.kind === "prune") {
    return [
      `Pruned ${job.baseModel ?? "the source model"} by removing a structural unit.`,
      "The source model is unchanged.",
    ];
  }
  if (job.kind === "gguf") {
    return [`GGUF ${job.quantization ?? ""} export of ${job.adapterId ?? job.baseModel ?? "the source"}.`.replace(/\s+/gu, " ")];
  }
  if (job.kind === "distill") {
    return [
      `Distilled into ${job.baseModel ?? "the student model"} over ${job.iterations ?? job.iteration ?? 0} iterations.`,
      "Both models stay as they are.",
    ];
  }
  if (job.kind === "pretrain") {
    return [
      `Trained from scratch on ${(job.datasetName ?? "your text").split("/").at(-1)}.`,
      "The license and frozen split report are saved in the experiment folder.",
    ];
  }
  const adapter = state.adapters.find((view) => view.record.id === job.adapterId || view.record.name === job.name);
  const valid = job.validLoss ?? [];
  const first = valid[0];
  const last = valid.at(-1);
  const moved =
    first && last && valid.length > 1 ? (last.loss < first.loss ? "improved" : "did not improve") : undefined;
  return [
    `${job.iterations ?? job.iteration ?? 0} iterations on ${adapter?.record.trainExamples ?? "your"} examples, base model ${adapter?.record.baseModel ?? job.baseModel ?? "as chosen"}.`,
    first && last && moved
      ? `Held-out loss ${first.loss.toFixed(3)} at step ${first.iteration} and ${last.loss.toFixed(3)} at step ${last.iteration}: it ${moved}.`
      : "Not enough held-out checks to say whether it improved.",
    `Saved in your adapter library as ${adapter?.record.id ?? job.name}.`,
  ];
}

export function StudioResultCard({
  job,
  state,
  call,
  workspacePath,
  workspaceIdentity,
  onOpenTrainTools,
  onOpenModels,
  onReturnToChat,
  onFork,
}: {
  job: TrainingJob;
  state: TrainingStateView;
  call: (request: TrainingRequest) => Promise<TrainingResult>;
  workspacePath?: string;
  workspaceIdentity?: string;
  onOpenTrainTools: () => void;
  onOpenModels?: () => void;
  onReturnToChat?: () => void;
  onFork?: (job: TrainingJob) => void;
}) {
  const platform = usePlatform();
  const localHostServices = useBaseWorkspaceServices();
  const { locale } = useOrvletIntl();
  const [verifying, setVerifying] = useState(false);
  const [activating, setActivating] = useState(false);

  const handleUseInChat = async () => {
    const fallbackOpen = onOpenModels ?? onOpenTrainTools;
    if (!onReturnToChat) {
      fallbackOpen();
      return;
    }
    setActivating(true);
    try {
      const activated = await activateStudioJobForChat({ service: localHostServices.providerSettingsService, job, state, locale });
      const workspaceKey = composerHandoffWorkspaceKey(workspacePath, workspaceIdentity);
      if (workspaceKey) {
        requestComposerModelHandoff({
          workspaceKey,
          providerId: activated.providerId,
          modelId: activated.modelId,
          label: activated.displayLabel,
          ...(activated.adapterId ? { adapterId: activated.adapterId } : {}),
        });
        onReturnToChat();
      } else {
        toast(`Loaded ${activated.displayLabel}. Open a workspace to chat with it.`, { dedupeKey: "studio-use-it" });
      }
    } catch (error) {
      logger.warn("[StudioResultCard] Direct Use it handoff failed", error);
      toast(describe(error), {
        variant: "warning",
        durationMs: 8_000,
        dedupeKey: "studio-use-it-fallback",
        actionLabel: onOpenModels ? "Open Models" : "Open Training & lab",
        onAction: fallbackOpen,
      });
    } finally {
      setActivating(false);
    }
  };

  if (job.state === "running" || job.state === "queued" || job.state === "paused" || job.state === "pausing") {
    const pct =
      job.iteration !== undefined && job.iterations && job.iterations > 0
        ? Math.min(100, Math.round((job.iteration / job.iterations) * 100))
        : undefined;
    const liveTrainPoints: LossPoint[] = (job.trainLoss ?? []).map((pt) => ({ step: pt.iteration, loss: pt.loss }));
    const liveValidPoints: LossPoint[] = (job.validLoss ?? []).map((pt) => ({ step: pt.iteration, loss: pt.loss }));

    return (
      <div
        className="space-y-3 rounded-xl border border-card-border bg-card p-4 text-ui-sm"
        data-testid="studio-progress"
        data-state={job.state}
        data-kind={job.kind}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-medium text-foreground">
            <Loader2Icon className="size-4 animate-spin text-primary" aria-hidden="true" />
            <span>
              {KIND_LABELS[job.kind] ?? "Run"} {job.name}: {job.state}
              {job.iteration !== undefined && job.iterations ? `, step ${job.iteration} of ${job.iterations}` : ""}.
            </span>
          </div>
          <div className="flex items-center gap-3 font-mono text-ui-xs tabular-nums text-foreground-subtle">
            {pct !== undefined ? <span>{pct}%</span> : null}
            {job.tokensPerSecond ? <span>{job.tokensPerSecond.toFixed(0)} tok/s</span> : null}
            {job.peakMemoryBytes ? <span>{formatBytes(job.peakMemoryBytes)}</span> : null}
          </div>
        </div>
        {pct !== undefined ? (
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface">
            <div className="h-full rounded-full bg-primary transition-all duration-300" style={{ width: `${Math.max(pct, 2)}%` }} />
          </div>
        ) : null}
        {liveTrainPoints.length + liveValidPoints.length >= 2 ? (
          <LossCurveChart trainPoints={liveTrainPoints} validationPoints={liveValidPoints} compact />
        ) : null}
      </div>
    );
  }

  if (job.state !== "completed") {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/40 bg-card p-4 text-ui-sm text-destructive"
        data-testid="studio-failed"
        data-kind={job.kind}
      >
        <div className="flex items-start gap-2">
          <XCircleIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span>
            {KIND_LABELS[job.kind] ?? "Run"} {job.name} {job.state}
            {job.detail ? `: ${job.detail.split("\n")[0]}` : ""}.
          </span>
        </div>
        {onFork && recipeForJob(job) ? (
          <Button type="button" size="sm" variant="outline" onClick={() => onFork(job)}>
            <GitForkIcon className="size-3.5" aria-hidden="true" />
            Fork &amp; retry
          </Button>
        ) : null}
      </div>
    );
  }

  const adapter = state.adapters.find((view) => view.record.id === job.adapterId || view.record.name === job.name);
  const experiment = findPretrainingExperiment(job, state);
  const lines = resultLines(job, state);

  const trainPoints: LossPoint[] =
    experiment?.report.training?.trainCurve ??
    (job.trainLoss ?? []).map((pt) => ({ step: pt.iteration, loss: pt.loss }));
  const validPoints: LossPoint[] =
    experiment?.report.training?.validationCurve ??
    (job.validLoss ?? []).map((pt) => ({ step: pt.iteration, loss: pt.loss }));
  const bestValid = experiment?.report.training?.bestValidationPoint;
  const heldOut = experiment?.report.heldOut;

  return (
    <div
      className="space-y-4 rounded-xl border border-card-border bg-card p-5"
      data-testid="studio-result"
      data-kind={job.kind}
      data-moved={
        job.kind === "train"
          ? job.validLoss?.length && job.validLoss.at(-1)!.loss < job.validLoss[0]!.loss
            ? "improved"
            : "did not improve"
          : "unmeasured"
      }
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <CheckCircle2Icon className="size-4 shrink-0 text-[var(--color-success)]" aria-hidden="true" />
          <div className="text-ui-base font-medium text-foreground">
            Made: {job.name} <span className="font-normal text-foreground-subtle">· {KIND_LABELS[job.kind] ?? "run"}</span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {experiment?.attested ? <Badge variant="outline">Artifacts attested</Badge> : null}
          {experiment?.report.architecture ? (
            <Badge variant="outline">{experiment.report.architecture.parameters.toLocaleString()} params</Badge>
          ) : null}
          {experiment?.report.license ? <Badge variant="outline">{experiment.report.license.spdxId}</Badge> : null}
        </div>
      </div>

      {heldOut || job.peakMemoryBytes || experiment?.report.training?.elapsedSeconds ? (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          {heldOut ? (
            <div className="rounded-lg border border-border bg-surface px-3 py-2">
              <div className="text-ui-xs text-foreground-subtle">Held-out loss</div>
              <div className="font-mono text-ui-base font-semibold tabular-nums text-foreground">
                {heldOut.validationLoss.toFixed(3)}
              </div>
            </div>
          ) : null}
          {heldOut ? (
            <div className="rounded-lg border border-border bg-surface px-3 py-2">
              <div className="text-ui-xs text-foreground-subtle">Perplexity</div>
              <div className="font-mono text-ui-base font-semibold tabular-nums text-foreground">
                {heldOut.validationPerplexity.toFixed(2)}
              </div>
            </div>
          ) : null}
          {job.peakMemoryBytes ? (
            <div className="rounded-lg border border-border bg-surface px-3 py-2">
              <div className="text-ui-xs text-foreground-subtle">Peak memory</div>
              <div className="font-mono text-ui-base font-semibold tabular-nums text-foreground">
                {formatBytes(job.peakMemoryBytes)}
              </div>
            </div>
          ) : null}
          {experiment?.report.training?.elapsedSeconds !== undefined ? (
            <div className="rounded-lg border border-border bg-surface px-3 py-2">
              <div className="text-ui-xs text-foreground-subtle">Duration</div>
              <div className="font-mono text-ui-base font-semibold tabular-nums text-foreground">
                {experiment.report.training.elapsedSeconds < 90
                  ? `${Math.round(experiment.report.training.elapsedSeconds)} s`
                  : `${Math.round(experiment.report.training.elapsedSeconds / 60)} min`}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {trainPoints.length + validPoints.length >= 2 ? (
        <LossCurveChart trainPoints={trainPoints} validationPoints={validPoints} bestPoint={bestValid} />
      ) : null}

      {heldOut ? (
        <BaselineComparisonChart
          uniformLoss={heldOut.baselines.uniformLoss}
          unigramLoss={heldOut.baselines.unigramLoss}
          untrainedLoss={heldOut.baselines.untrainedModelLoss}
          trainedLoss={heldOut.validationLoss}
        />
      ) : null}

      <ul className="space-y-1 text-ui-sm text-foreground">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
        {job.plan ? (
          <li data-testid="studio-result-plan" className="text-foreground-subtle">
            Plan: about {formatBytes(job.plan.predictedPeakBytes)} and{" "}
            {job.plan.predictedTotalSeconds < 90
              ? `${Math.round(job.plan.predictedTotalSeconds)} s`
              : `${Math.round(job.plan.predictedTotalSeconds / 60)} min`}
            .
          </li>
        ) : null}
        {job.outputPath ? (
          <li data-testid="studio-result-path" title={job.outputPath} className="text-foreground-subtle">
            Saved in …/{job.outputPath.split("/").filter(Boolean).slice(-2).join("/")}.
          </li>
        ) : null}
        {job.peakMemoryBytes ? (
          <li className="text-foreground-subtle">Peak memory {formatBytes(job.peakMemoryBytes)}.</li>
        ) : null}
      </ul>

      {job.kind === "train" && adapter ? <StudioRunComparison adapterId={adapter.record.id} call={call} /> : null}

      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <Button type="button" size="sm" variant="default" disabled={activating} data-testid="studio-result-use" onClick={() => void handleUseInChat()}>
          {activating ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" /> : null}
          {activating ? "Loading…" : "Use it"}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onOpenTrainTools}>
          Publish
        </Button>
        {job.outputPath ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void platform.openInFileManager(job.outputPath!)}
          >
            <FolderOpenIcon className="size-3.5" aria-hidden="true" />
            Reveal folder
          </Button>
        ) : null}
        {experiment && experiment.report.status === "completed" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={verifying}
            onClick={() => {
              setVerifying(true);
              void call({ op: "verifyPretraining", experimentId: experiment.id }).finally(() => setVerifying(false));
            }}
          >
            {verifying ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" /> : <ShieldCheckIcon className="size-3.5" aria-hidden="true" />}
            Verify
          </Button>
        ) : null}
        {onFork && recipeForJob(job) ? (
          <Button type="button" size="sm" variant="ghost" data-testid="studio-result-fork" onClick={() => onFork(job)}>
            <GitForkIcon className="size-3.5" aria-hidden="true" />
            Fork
          </Button>
        ) : null}
      </div>
    </div>
  );
}
