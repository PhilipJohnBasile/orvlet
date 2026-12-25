/**
 * Pure helpers for Model library → Train (specs/train-and-export.md): labels, the hyperparameter
 * form, the loss chart path and which models can be fine-tuned or quantized.
 */
import {
  compareTrainingMemory,
  comparePlanWithRun,
  measuredTrainingSeconds,
  FINE_TUNE_TYPE_LABELS,
  OPTIMIZER_LABELS,
  TRAINING_PRESETS,
  trainingHyperparametersSchema,
  type OrvletEngineModel,
  type TrainingHyperparameters,
  type TrainingJob,
  type TrainingPresetId,
} from "@orvlet/shared";
import { formatBytes } from "./modelLibraryShared.js";
import { useState } from "react";

export const JOB_STATE_LABELS: Record<TrainingJob["state"], string> = {
  queued: "Starting",
  running: "Running",
  pausing: "Pausing after this step",
  paused: "Paused",
  stopping: "Stopping",
  stopped: "Stopped",
  restarting: "Restarting",
  interrupted: "Interrupted",
  completed: "Done",
  failed: "Failed",
};

export const JOB_KIND_LABELS: Record<TrainingJob["kind"], string> = {
  train: "Fine-tune",
  fuse: "Fuse",
  gguf: "GGUF export",
  quantize: "Quantize",
  palettize: "Core ML palettization",
  environment: "Python environment",
  download: "Gated model download",
  diffusion: "Image adapter",
  vlm: "Vision-language adapter",
  prune: "Structured prune",
  pretrain: "Pretraining experiment",
  distill: "Distillation",
  mtp: "MTP head adapter",
  drafter: "Speculative drafter",
  surgery: "Model surgery",
};

/** Safetensors sentence encoders the Core ML palettizer accepts (specs/coreml-palettization-row-1185.md). */
export function coremlPalettizableModels(models: readonly OrvletEngineModel[]): OrvletEngineModel[] {
  return models.filter((model) => model.kind === "embedding" && model.format === "safetensors").sort((a, b) => a.id.localeCompare(b.id));
}

/** Busy, error and note state of one card action (Adapters and export, Core ML palettization). */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const run = async (label: string, work: () => Promise<string | void>) => {
    setBusy(label);
    setError(null);
    setNote(null);
    try {
      const message = await work();
      if (message) setNote(message);
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError));
    } finally {
      setBusy(null);
    }
  };
  return { busy, error, note, run };
}

/**
 * Chat models the add-on's mlx-lm can fine-tune, sorted by name: quantized MLX folders (`mlx`) and
 * unquantized safetensors folders (`safetensors`, which the engine reports for every model without a
 * quantization entry). Full fine-tuning (row 1555) needs the latter; the architecture check still
 * happens in Main.
 */
export function trainableModels(models: readonly OrvletEngineModel[]): OrvletEngineModel[] {
  return models.filter((model) => model.kind === "chat" && (model.format === "mlx" || model.format === "safetensors")).sort((a, b) => a.id.localeCompare(b.id));
}

/** MLX chat models the engine can quantize (text models; the engine refuses vision models). */
export function mlxQuantizableModels(models: readonly OrvletEngineModel[]): OrvletEngineModel[] {
  return models.filter((model) => model.kind === "chat" && model.format === "mlx").sort((a, b) => a.id.localeCompare(b.id));
}

/** GGUF chat models the engine may convert to MLX; it refuses unreviewed architectures itself. */
export function ggufConvertibleModels(models: readonly OrvletEngineModel[]): OrvletEngineModel[] {
  return models.filter((model) => model.kind === "chat" && model.format === "gguf").sort((a, b) => a.id.localeCompare(b.id));
}

/** Unquantized (`safetensors`) or MLX chat folders; pruning refuses quantized weights itself. */
export function prunableModels(models: readonly OrvletEngineModel[]): OrvletEngineModel[] {
  return models
    .filter((model) => model.kind === "chat" && (model.format === "safetensors" || model.format === "mlx"))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** GGUF models that can be quantized by the engine alone: 16- or 32-bit ones (or unknown precision). */
export function quantizableModels(models: readonly OrvletEngineModel[]): OrvletEngineModel[] {
  return models.filter((model) => {
    if (model.format !== "gguf" || model.kind !== "chat") return false;
    const quantization = (model.quantization ?? "").toUpperCase();
    return !quantization || quantization === "F16" || quantization === "BF16" || quantization === "F32";
  });
}

/** `dtLoraStableRank` blank means plain LoRA (row 2003); the object form of `dtLora` is built at parse time. */
export type HyperparameterForm = Omit<Record<keyof TrainingHyperparameters, string | boolean>, "dtLora" | "pretrain" | "qat"> & {
  dtLoraStableRank?: string;
  dtLoraStableFraction?: string;
  /** Row 2802: blank means no quantization-aware training. */
  qatBits?: string;
  qatGroupSize?: string;
  /** Row 2795: blank means the built-in exact-match reward; otherwise a .py file inside the dataset folder. */
  grpoVerifier?: string;
  /** Row 2801: defined only while the data kind is raw text. */
  pretrainReplayShare?: string;
  pretrainReplayFile?: string;
  pretrainHeldOutShare?: string;
};
const EXTRA_FORM_KEYS = new Set(["dtLoraStableRank", "dtLoraStableFraction", "dtLora", "qatBits", "qatGroupSize", "grpoVerifier", "pretrainReplayShare", "pretrainReplayFile", "pretrainHeldOutShare"]);

export function presetForm(id: TrainingPresetId): HyperparameterForm {
  const values = TRAINING_PRESETS[id].hyperparameters;
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, typeof value === "boolean" ? value : String(value)]),
  ) as HyperparameterForm;
}

export const HYPERPARAMETER_FIELDS: readonly { key: Exclude<keyof TrainingHyperparameters, "dtLora" | "pretrain" | "qat">; label: string; hint: string; method?: TrainingHyperparameters["method"] }[] = [
  { key: "decisionBrierCoefficient", label: "Decision Brier λ", hint: "Weight of the Brier term next to log loss, 0–2", method: "decision" },
  { key: "dpoBeta", label: "DPO β", hint: "Preference strength, 0.01–1", method: "dpo" },
  { key: "grpoGroupSize", label: "GRPO group size", hint: "Sampled answers per prompt, 2–8", method: "grpo" },
  { key: "grpoTemperature", label: "GRPO temperature", hint: "Sampling temperature, 0.1–2", method: "grpo" },
  { key: "grpoClipEpsilon", label: "GRPO clip ε", hint: "Policy ratio clip, 0.05–0.4", method: "grpo" },
  { key: "grpoKlCoefficient", label: "GRPO KL β", hint: "Frozen-base KL penalty, 0–1", method: "grpo" },
  { key: "grpoEpochs", label: "GRPO epochs", hint: "Optimizer passes over each rollout group, 1–4", method: "grpo" },
  { key: "grpoUniformBatchLimit", label: "GRPO stop after uniform batches", hint: "Stop early after this many batches in a row where every answer group scored the same, 1–64", method: "grpo" },
  { key: "iterations", label: "Iterations", hint: "Training steps" },
  { key: "batchSize", label: "Batch size", hint: "Packed rows per step when sequence packing is enabled" },
  { key: "learningRate", label: "Learning rate", hint: "For example 0.0001" },
  { key: "numLayers", label: "Layers", hint: "Last N layers; -1 for all" },
  { key: "rank", label: "LoRA rank", hint: "1–256; DoRA uses it too, full fine-tuning does not" },
  { key: "scale", label: "LoRA scale", hint: "For example 20; DoRA uses it too, full fine-tuning does not" },
  { key: "dropout", label: "Dropout", hint: "0–0.5" },
  { key: "maxSequenceLength", label: "Max sequence length", hint: "Tokens; longer examples are cut" },
  { key: "stepsPerEval", label: "Validate every", hint: "Steps" },
  { key: "validationBatches", label: "Validation batches", hint: "-1 for all" },
  { key: "earlyStopPatience", label: "Stop early after", hint: "Stop after this many validations in a row without better held-out loss; 0 is off" },
  { key: "earlyStopMinDelta", label: "Early-stop minimum gain", hint: "Smallest held-out loss drop that counts as better, 0–10" },
  { key: "saveEvery", label: "Checkpoint every", hint: "Steps" },
  { key: "seed", label: "Seed", hint: "0 or more" },
];

/** The settings a form describes, or the first problem. */
export function parseHyperparameters(form: HyperparameterForm): { value: TrainingHyperparameters } | { error: string } {
  const candidate: Record<string, string | number | boolean> = {};
  for (const [key, raw] of Object.entries(form)) {
    if (EXTRA_FORM_KEYS.has(key) || raw === undefined) continue;
    if (key === "method" || key === "fineTuneType" || key === "optimizer" || key === "preferenceObjective" || key === "grpoVariant") { candidate[key] = raw; continue; }
    if (typeof raw === "boolean") {
      candidate[key] = raw;
      continue;
    }
    const value = Number(raw.trim());
    const label = HYPERPARAMETER_FIELDS.find((field) => field.key === key)?.label ?? key;
    if (!raw.trim() || !Number.isFinite(value)) return { error: `${label} must be a number.` };
    candidate[key] = value;
  }
  const dtLoraAdmitted = form.method === "sft" && form.fineTuneType === "lora" && form.sequencePacking !== true;
  const stableRank = dtLoraAdmitted ? form.dtLoraStableRank?.trim() : "";
  if (stableRank) {
    const stableFraction = (form.dtLoraStableFraction ?? "0.5").trim();
    if (!Number.isFinite(Number(stableRank)) || !Number.isFinite(Number(stableFraction)) || !stableFraction) {
      return { error: "DT-LoRA stable rank and stable fraction must be numbers." };
    }
    (candidate as Record<string, unknown>).dtLora = { stableRank: Number(stableRank), stableFraction: Number(stableFraction) };
  }
  const qatBits = form.qatBits?.trim();
  if (qatBits) (candidate as Record<string, unknown>).qat = { bits: Number(qatBits), groupSize: Number(form.qatGroupSize ?? "64") };
  const grpoVerifier = form.grpoVerifier?.trim();
  if (grpoVerifier) (candidate as Record<string, unknown>).grpoVerifier = grpoVerifier;
  if (form.pretrainReplayShare !== undefined) {
    const replayFile = form.pretrainReplayFile?.trim();
    (candidate as Record<string, unknown>).pretrain = {
      replayShare: Number(form.pretrainReplayShare),
      heldOutShare: Number(form.pretrainHeldOutShare ?? "0.1"),
      ...(replayFile ? { replayFile } : {}),
    };
  }
  const parsed = trainingHyperparametersSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const label = HYPERPARAMETER_FIELDS.find((field) => field.key === issue?.path[0])?.label ?? String(issue?.path[0] ?? "A setting");
    return { error: `${label}: ${issue?.message ?? "invalid value"}` };
  }
  return { value: parsed.data };
}

/** An SVG polyline for a loss series in a `width` × `height` box (empty when fewer than 2 points). */
export function lossPath(points: readonly { iteration: number; loss: number }[], width: number, height: number, bounds?: { min: number; max: number; last: number }): string {
  if (points.length < 2) return "";
  const first = points[0]!.iteration;
  const last = bounds?.last ?? points[points.length - 1]!.iteration;
  const min = bounds?.min ?? Math.min(...points.map((point) => point.loss));
  const max = bounds?.max ?? Math.max(...points.map((point) => point.loss));
  const spanX = Math.max(1, last - first);
  const spanY = max - min || 1;
  return points
    .map((point) => {
      const x = ((point.iteration - first) / spanX) * width;
      const y = height - ((point.loss - min) / spanY) * height;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

/** "Iteration 120 of 600 · loss 1.234 · 3,900 tokens/s · peak 2.1 GB". */
export function jobProgressText(job: TrainingJob): string {
  const parts: string[] = [];
  if ((job.kind === "train" || job.kind === "vlm") && job.iteration !== undefined && job.iterations) parts.push(`Iteration ${job.iteration} of ${job.iterations}`);
  const loss = job.trainLoss?.at(-1)?.loss;
  if (loss !== undefined) parts.push(`loss ${loss.toFixed(3)}`);
  const valid = job.validLoss?.at(-1)?.loss;
  if (valid !== undefined) parts.push(`validation ${valid.toFixed(3)}`);
  if (job.tokensPerSecond) parts.push(`${Math.round(job.tokensPerSecond).toLocaleString("en-US")} tokens/s`);
  if (job.activeMemoryBytes && job.state === "running") parts.push(`memory ${formatBytes(job.activeMemoryBytes)} now`);
  if (job.peakMemoryBytes) {
    parts.push(`peak ${formatBytes(job.peakMemoryBytes)}${job.estimatedMemoryBytes ? ` (estimated ${formatBytes(job.estimatedMemoryBytes)})` : ""}`);
  }
  if (job.gpuUtilization !== undefined) parts.push(`GPU ${Math.round(job.gpuUtilization)}%`);
  if (job.step && job.kind !== "train") parts.push(job.step);
  return parts.join(" · ");
}

/**
 * The early-stopping line of a fine-tune (row 2811): why a run ended before its iterations, or what
 * the rule is watching while it runs. Undefined when early stopping is off and nothing stopped it.
 */
export function jobEarlyStopLine(job: TrainingJob): string | undefined {
  if (job.kind !== "train") return undefined;
  if (job.stopReason === "validationNoImprovement") return job.detail ?? "Stopped early: held-out loss stopped improving.";
  const patience = job.hyperparameters?.earlyStopPatience ?? 0;
  if (patience <= 0) return undefined;
  const points = job.validLoss ?? [];
  if (!points.length) return `Early stopping on: stops after ${patience} validations in a row without better held-out loss.`;
  let best = points[0]!;
  let stale = 0;
  const minDelta = job.hyperparameters?.earlyStopMinDelta ?? 0;
  for (const point of points.slice(1)) {
    if (point.loss < best.loss - minDelta) {
      best = point;
      stale = 0;
    } else stale += 1;
  }
  return `Early stopping on: best held-out loss ${best.loss.toFixed(3)} at iteration ${best.iteration}; ${stale} of ${patience} validations without improvement.`;
}

/** "DoRA · AdamW · 2.9M of 135.0M parameters trainable (2.1%) · 168 adapter layers" from the worker's own count. */
export function jobTrainingModeLine(job: TrainingJob): string | undefined {
  const mode = job.trainingMode;
  if (job.kind !== "train" || !mode) return undefined;
  const millions = (value: number) => `${(value / 1e6).toFixed(value >= 1e7 ? 0 : 1)}M`;
  const share = ((mode.trainableParameters / mode.totalParameters) * 100).toFixed(
    mode.trainableParameters / mode.totalParameters < 0.1 ? 1 : 0,
  );
  const parts = [
    `${FINE_TUNE_TYPE_LABELS[mode.fineTuneType]}${mode.quantizedBase && mode.fineTuneType !== "full" ? " on a quantized base (QLoRA)" : ""}`,
    OPTIMIZER_LABELS[mode.optimizer],
    `${millions(mode.trainableParameters)} of ${millions(mode.totalParameters)} parameters trainable (${share}%)`,
  ];
  if (mode.fineTuneType !== "full") parts.push(`${mode.adapterModules} adapter layers`);
  else parts.push(`${mode.trainedLayers} layers trained in place`);
  if (mode.qat) parts.push(`QAT ${mode.qat.bits}-bit, group ${mode.qat.groupSize} (${mode.qat.wrappedLayers} layers fake-quantized, ${mode.qat.skippedLayers} skipped)`);
  return parts.join(" · ");
}

/** The adapter type of a saved adapter; older records name LoRA. */
export function adapterTypeLabel(hyperparameters: {
  readonly fineTuneType?: TrainingHyperparameters["fineTuneType"];
  readonly rank?: number;
}): string {
  const type = hyperparameters.fineTuneType ?? "lora";
  if (type === "full") return "Full fine-tune";
  return `${FINE_TUNE_TYPE_LABELS[type]}${hyperparameters.rank ? ` rank ${hyperparameters.rank}` : ""}`;
}

const PROBE_NAMES = { backend: "backend", gpu: "GPU utilization", inference: "inference memory", pressure: "memory pressure" } as const;
const PRESSURE_NAMES = ["normal", "warning", "critical"] as const;
const secondsText = (value: number) => `${value < 10 ? value.toFixed(1) : Math.round(value).toLocaleString("en-US")} s`;

/**
 * The saved memory profile of a fine-tune (specs/train-and-export.md, "Memory profiler", row 1108):
 * the backend it trained on, phase timings, training and inference memory each measured against its
 * own estimate, the two together, system pressure and every reading that failed. Empty for other jobs.
 */
export function jobMemoryProfileLines(job: TrainingJob): string[] {
  if (job.kind !== "train") return [];
  const profile = job.memoryProfile;
  const lines: string[] = [];
  const backend = profile?.backend;
  if (backend) {
    const details = [backend.deviceName, backend.mlx ? `MLX ${backend.mlx}` : undefined, backend.mlxLm ? `mlx-lm ${backend.mlxLm}` : undefined].filter(Boolean);
    lines.push(`Backend: ${backend.device}${backend.metal ? " (Metal)" : " (no Metal)"}${details.length ? ` · ${details.join(" · ")}` : ""}`);
  }
  const phases = profile?.phases;
  if (phases) {
    const parts = (["imports", "load", "dataset", "train", "save"] as const)
      .filter((name) => phases[name] !== undefined)
      .map((name) => `${name === "load" ? "model load" : name} ${secondsText(phases[name]!)}`);
    if (parts.length) lines.push(`Phases: ${parts.join(" · ")}`);
  }
  for (const row of compareTrainingMemory(job)) {
    if (row.measuredBytes === undefined) continue;
    if (row.sampled) {
      // Saved by an older build: a sampled total of active memory, not a peak (no estimate, no ratio).
      lines.push(
        `Training and inference together: highest sampled total ${formatBytes(row.measuredBytes)} (training active memory plus engine footprint at the same 5 s reading; not a peak)`,
      );
      continue;
    }
    const estimate = row.estimatedBytes !== undefined ? ` vs ${formatBytes(row.estimatedBytes)} ${row.label === "Inference" ? "reserved by the engine" : "estimated"}` : " (no estimate)";
    const ratio = row.ratio !== undefined ? ` (${Math.round(row.ratio * 100)}%)` : "";
    const extra =
      row.label === "Inference"
        ? ` · Orvlet Engine${profile?.inference?.model ? ` with ${profile.inference.model}` : ""}, ${profile?.inference?.overlapSamples} ${profile?.inference?.overlapSamples === 1 ? "reading" : "readings"} during the fine-tune`
        : "";
    lines.push(`${row.label === "Both together" ? "Training and inference together" : `${row.label} memory`}: peak ${formatBytes(row.measuredBytes)} measured${estimate}${ratio}${extra}`);
  }
  if (job.plan && (job.state === "completed" || job.state === "stopped")) {
    // Row 2808: what the plan predicted before the run, against what the run measured. A job record
    // without trainedSeconds falls back to the memory profile's phase timings.
    const phases = measuredTrainingSeconds(job);
    for (const row of comparePlanWithRun(job.plan, {
      peakMemoryBytes: job.peakMemoryBytes,
      trainedSeconds: job.trainedSeconds ?? phases.loopSeconds,
      ...(phases.totalSeconds !== undefined ? { totalSeconds: phases.totalSeconds } : {}),
      iterations: job.iteration ?? job.iterations,
    })) {
      if (row.measured === undefined) continue;
      const show = (value: number) => (row.unit === "bytes" ? formatBytes(value) : value < 90 ? `${value.toFixed(1)} s` : `${(value / 60).toFixed(1)} min`);
      lines.push(`Plan vs run, ${row.label.toLowerCase()}: predicted ${show(row.predicted)}, measured ${show(row.measured)}${row.ratio !== undefined ? ` (${Math.round(row.ratio * 100)}%)` : ""}`);
    }
  }
  if (profile?.inference && !profile.inference.overlapSamples) lines.push("Inference memory: no model was loaded in the Orvlet Engine during the fine-tune");
  const pressure = profile?.pressure;
  if (pressure?.samples) {
    const parts = [
      pressure.worstLevel !== undefined ? `worst ${PRESSURE_NAMES[pressure.worstLevel]}` : undefined,
      pressure.lowestAvailablePercent !== undefined ? `lowest ${pressure.lowestAvailablePercent}% available` : undefined,
    ].filter(Boolean);
    if (parts.length) lines.push(`Memory pressure: ${parts.join(" · ")}`);
  }
  for (const failure of profile?.failures ?? []) {
    lines.push(`Profiler failure (${PROBE_NAMES[failure.probe]}${failure.count > 1 ? `, ${failure.count} times` : ""}): ${failure.message}`);
  }
  return lines;
}

export function jobPercent(job: TrainingJob): number | undefined {
  if ((job.kind !== "train" && job.kind !== "vlm") || !job.iterations) return undefined;
  return Math.min(100, Math.round(((job.iteration ?? 0) / job.iterations) * 100));
}
