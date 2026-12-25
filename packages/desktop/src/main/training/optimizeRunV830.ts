import { randomUUID } from "node:crypto";
import {
  OPTIMIZE_NOT_RUN,
  OPTIMIZE_VARIANTS,
  ORIGINAL_VARIANT,
  chooseOptimized,
  type OptimizeMeasure,
  type OptimizeRecord,
  type OptimizeVariantId,
} from "@orvlet/shared/train-and-export";

export interface OptimizeDeps {
  readonly originalPath: string;
  readonly modelId: string;
  /** Starts a quantize job for one variant and resolves when it ends. */
  buildVariant(variant: OptimizeVariantId, folderName: string): Promise<{ readonly path?: string; readonly error?: string }>;
  measure(targets: readonly { variant: string; modelPath: string }[]): Promise<readonly { variant: string; correct: number; total: number; tokensPerSecond: number; prefillTokensPerSecond?: number; peakMemoryBytes: number; folderBytes: number }[]>;
  removeFolder(path: string): Promise<void>;
  now(): number;
  chip: string;
  signal?: AbortSignal;
}

/**
 * Builds each variant, measures the original and every variant that built on the same rows, keeps the fastest that
 * matches the original and deletes the rejected folders this run created (unless asked to keep them).
 */
export async function runOptimize(
  input: { name: string; benchmark: OptimizeRecord["benchmark"]; margin: number; variants: readonly OptimizeVariantId[]; keepRejected: boolean },
  deps: OptimizeDeps,
): Promise<OptimizeRecord> {
  const built: { variant: OptimizeVariantId; label: string; path?: string; error?: string }[] = [];
  for (const variant of input.variants) {
    if (deps.signal?.aborted) throw new Error("The Optimize run was cancelled.");
    const spec = OPTIMIZE_VARIANTS[variant];
    const result = await deps.buildVariant(variant, `${input.name}-${variant}`);
    built.push({ variant, label: spec.label, ...(result.path ? { path: result.path } : {}), ...(result.error ? { error: result.error } : {}) });
  }
  const targets = [{ variant: ORIGINAL_VARIANT, modelPath: deps.originalPath }, ...built.filter((item) => item.path).map((item) => ({ variant: item.variant as string, modelPath: item.path! }))];
  const scored = await deps.measure(targets);
  const rows = scored[0]?.total ?? 0;
  const measures: OptimizeMeasure[] = [
    { variant: ORIGINAL_VARIANT, label: "Original", ...pick(scored, ORIGINAL_VARIANT), path: deps.originalPath },
    ...built.map((item): OptimizeMeasure => ({ variant: item.variant, label: item.label, ...(item.path ? { path: item.path } : {}), ...(item.error ? { error: item.error } : pick(scored, item.variant)) })),
  ];
  const choice = chooseOptimized(measures, input.margin);
  const removed: string[] = [];
  for (const item of built) {
    if (item.path && item.variant !== choice.winner && !input.keepRejected) {
      await deps.removeFolder(item.path);
      removed.push(item.path);
    }
  }
  return {
    id: randomUUID(),
    at: deps.now(),
    model: deps.modelId,
    benchmark: input.benchmark,
    rows,
    margin: input.margin,
    chip: deps.chip,
    measures: measures.map((item) => ({ ...item, ...choice.verdicts[item.variant]! })),
    winner: choice.winner,
    summary: choice.summary,
    removed,
    notRun: [...OPTIMIZE_NOT_RUN],
  };
}

function pick(scored: Awaited<ReturnType<OptimizeDeps["measure"]>>, variant: string) {
  const item = scored.find((entry) => entry.variant === variant);
  return item ? { correct: item.correct, total: item.total, tokensPerSecond: item.tokensPerSecond, ...(item.prefillTokensPerSecond !== undefined ? { prefillTokensPerSecond: item.prefillTokensPerSecond } : {}), peakMemoryBytes: item.peakMemoryBytes, folderBytes: item.folderBytes } : {};
}
