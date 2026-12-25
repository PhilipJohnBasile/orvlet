import { z } from "zod";
import type { TrainingJob } from "./jobs.js";
import type { ModelLabLifecycleView } from "./modelLabLifecyclePersistenceRows1614-1615.js";

/**
 * Model Studio workspace (row 2822, specs/model-studio-workspace-row2822.md): one project view over the records
 * Orvlet already keeps, grouped as Data, Runs, Models, Evals and Registry, each entry with its state and the next
 * sensible step, plus this Mac's memory and the engine's use beside them. Pure; Main supplies the resources.
 */

export const STUDIO_SECTIONS = ["data", "runs", "models", "evals", "registry"] as const;
export type StudioSectionId = (typeof STUDIO_SECTIONS)[number];

export interface StudioNextStep {
  readonly label: string;
  /** The `data-testid` of the Train card that performs the step; the page scrolls to it. */
  readonly anchor: string;
}

export interface StudioItem {
  readonly id: string;
  readonly label: string;
  readonly state: string;
  readonly detail?: string;
  readonly next?: StudioNextStep;
}

export interface StudioSection {
  readonly id: StudioSectionId;
  readonly title: string;
  readonly items: readonly StudioItem[];
}

export const studioResourcesSchema = z.object({
  totalMemoryBytes: z.number().nonnegative(),
  engine: z.object({ running: z.boolean(), model: z.string().max(2048).optional(), footprintBytes: z.number().nonnegative().optional() }),
  /** The running fine-tune's peak so far, when one is running. */
  trainingPeakBytes: z.number().nonnegative().optional(),
  trainingJob: z.string().max(200).optional(),
  freeDiskBytes: z.number().nonnegative().optional(),
});
export type StudioResources = z.infer<typeof studioResourcesSchema>;

const KIND_LABEL: Record<string, string> = {
  train: "Fine-tune",
  fuse: "Fuse",
  gguf: "GGUF export",
  quantize: "Quantize",
  palettize: "Core ML palettize",
  prune: "Prune",
  pretrain: "Pretrain",
  distill: "Distill",
  mtp: "MTP adapter",
  vlm: "Vision-language",
  diffusion: "Diffusion adapter",
  drafter: "Drafter",
  environment: "Environment",
};

const stateLabel = (job: TrainingJob) => (job.stopReason === "earlyStop" && job.state === "completed" ? "completed (stopped early)" : job.state);

function jobNext(job: TrainingJob): StudioNextStep | undefined {
  if (job.state === "completed" && job.kind === "train") return { label: "Evaluate or export the adapter", anchor: "train-adapter" };
  if (job.state === "completed" && job.kind === "fuse") return { label: "Quantize the fused model", anchor: "train-quantize-mlx" };
  if (job.state === "failed" || job.state === "interrupted") return { label: "Start a new job", anchor: "train-new" };
  if (job.state === "paused") return { label: "Resume the job", anchor: "train-job" };
  return undefined;
}

/** The part of the Train state the workspace reads (structural, so this module does not import the protocol). */
export interface StudioWorkspaceState {
  readonly jobs: readonly TrainingJob[];
  readonly adapters: readonly { readonly record: { readonly id: string; readonly name: string; readonly baseModel: string; readonly finalValidLoss: number | null }; readonly evaluationReports?: readonly unknown[] }[];
  readonly mtpAdapters?: readonly { readonly record: { readonly id: string; readonly name: string; readonly baseModel: string } }[];
  readonly distillations?: readonly { readonly id: string; readonly attested: boolean }[];
  readonly pretraining?: readonly { readonly id: string; readonly attested: boolean }[];
  readonly lifecycle?: ModelLabLifecycleView;
}

export function buildStudioWorkspace(state: StudioWorkspaceState): StudioSection[] {
  const data = new Map<string, StudioItem>();
  for (const job of state.jobs) {
    if (!job.datasetSHA256) continue;
    const entry = data.get(job.datasetSHA256);
    const uses = (entry ? Number(entry.detail?.match(/\d+/u)?.[0] ?? 1) : 0) + 1;
    data.set(job.datasetSHA256, {
      id: job.datasetSHA256,
      label: job.datasetName ?? "dataset",
      state: "used",
      detail: `${uses} job${uses === 1 ? "" : "s"} · SHA-256 ${job.datasetSHA256.slice(0, 12)}`,
      next: { label: "Check token counts", anchor: "train-new" },
    });
  }
  const runs: StudioItem[] = [...state.jobs]
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    .map((job) => ({ id: job.id, label: job.name, state: stateLabel(job), detail: `${KIND_LABEL[job.kind] ?? job.kind}${job.iteration !== undefined && job.iterations ? ` · ${job.iteration}/${job.iterations}` : ""}`, ...(jobNext(job) ? { next: jobNext(job)! } : {}) }));
  const models: StudioItem[] = [
    ...state.adapters.map((view) => ({
      id: view.record.id,
      label: view.record.name,
      state: "adapter",
      detail: `on ${view.record.baseModel}${view.record.finalValidLoss !== null ? ` · held-out loss ${view.record.finalValidLoss.toFixed(3)}` : ""}`,
      next: { label: view.evaluationReports?.length ? "Export a bundle" : "Evaluate it", anchor: "train-adapter" },
    })),
    ...(state.mtpAdapters ?? []).map((view) => ({ id: `mtp:${view.record.id}`, label: view.record.name, state: "MTP adapter", detail: `on ${view.record.baseModel}` })),
    ...state.jobs
      .filter((job) => ["fuse", "quantize", "gguf", "palettize", "prune"].includes(job.kind) && job.state === "completed")
      .map((job) => ({ id: `derived:${job.id}`, label: job.name, state: KIND_LABEL[job.kind] ?? job.kind, ...(job.outputPath ? { detail: job.outputPath } : {}) })),
    ...(state.pretraining ?? []).map((view) => ({ id: `pretrain:${view.id}`, label: view.id, state: "pretrained", detail: view.attested ? "attested" : "not attested" })),
    ...(state.distillations ?? []).map((view) => ({ id: `distill:${view.id}`, label: view.id, state: "distilled", detail: view.attested ? "attested" : "not attested" })),
  ];
  const evals: StudioItem[] = [
    ...state.adapters.flatMap((view) => (view.evaluationReports ?? []).map((report, index) => ({ id: `${view.record.id}:report:${index}`, label: `${view.record.name} report`, state: "report", detail: "paired held-out evaluation" }))),
    ...(state.lifecycle?.evaluationRecords ?? []).map((record) => ({
      id: record.id,
      label: `${record.metricName} on ${record.evaluationSetVersion}`,
      state: record.metric.status === "measured" ? "measured" : "missing",
      detail: `${record.artifactId}${record.metric.status === "measured" ? ` · ${record.metric.value}` : ""}`,
    })),
  ];
  const registry: StudioItem[] = (state.lifecycle?.stageRecords ?? []).map((record, index) => ({ id: `${record.artifactId}:${index}`, label: record.artifactId, state: record.stage, detail: record.reason, next: { label: "Open the registry", anchor: "train-registry" } }));
  return [
    { id: "data", title: "Data", items: [...data.values()] },
    { id: "runs", title: "Runs", items: runs },
    { id: "models", title: "Models", items: models },
    { id: "evals", title: "Evals", items: evals },
    { id: "registry", title: "Registry", items: registry },
  ];
}

/** Plain sentence for the resources strip: memory in use beside what is available. */
export function describeStudioResources(resources: StudioResources): string[] {
  const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  const lines = [`This Mac has ${gib(resources.totalMemoryBytes)} of memory.`];
  lines.push(
    resources.engine.running
      ? `The Orvlet Engine is running${resources.engine.model ? ` with ${resources.engine.model}` : ""}${resources.engine.footprintBytes ? ` and uses ${gib(resources.engine.footprintBytes)}` : ""}.`
      : "The Orvlet Engine is not running.",
  );
  if (resources.trainingPeakBytes !== undefined) lines.push(`${resources.trainingJob ?? "A fine-tune"} has peaked at ${gib(resources.trainingPeakBytes)}.`);
  if (resources.freeDiskBytes !== undefined) lines.push(`${gib(resources.freeDiskBytes)} of disk is free.`);
  return lines;
}

export const studioRequestSchemas = [z.object({ op: z.literal("studioResources") })] as const;
