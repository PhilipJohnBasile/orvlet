/**
 * Sticky live architecture inspector for the Scratch Model Builder. Visualizes the exact TinyGPT
 * transformer stack, parameter distribution, fp32 AdamW memory & token budget, and LR schedule.
 * Every number comes straight from `scratchArchitectModel.ts` (matching `orvlet_pretrain_row1564.py`).
 */
import { LayersIcon } from "lucide-react";
import { formatBytes } from "@/settings/model-library/modelLibraryShared.js";
import {
  computeTinyGptParams,
  estimateTinyGptMemory,
  formatCompactCount,
  type ScratchModelConfig,
} from "./scratchArchitectModel.js";
import { LrScheduleSparkline } from "./StudioTelemetryCharts.js";

export function ScratchArchitectureInspector({
  config,
  steps,
  batchSize,
  learningRate,
  warmupSteps,
  evalEvery,
  macMemoryBytes,
  chipName,
}: {
  config: ScratchModelConfig;
  steps: number;
  batchSize: number;
  learningRate: number;
  warmupSteps: number;
  evalEvery: number;
  macMemoryBytes?: number;
  chipName?: string;
}) {
  const params = computeTinyGptParams(config);
  const mem = estimateTinyGptMemory(config, { steps, batchSize });

  const shares = [
    { key: "emb", label: "Embeddings", value: params.embeddings, color: "bg-primary" },
    { key: "attn", label: "Attention", value: params.attention, color: "bg-primary/55" },
    { key: "ffn", label: "FFN", value: params.feedForward, color: "bg-foreground/45" },
    { key: "norm", label: "Norms", value: params.norms, color: "bg-foreground/20" },
  ];

  const fitsMac =
    macMemoryBytes === undefined
      ? undefined
      : mem.estimatedPeakTrainingBytes < macMemoryBytes * 0.7;

  return (
    <aside
      className="space-y-4 rounded-xl border border-card-border bg-card p-4 lg:sticky lg:top-4"
      aria-label="Model architecture blueprint"
      data-testid="scratch-architecture-inspector"
    >
      <div className="flex items-start justify-between gap-2 border-b border-border pb-3">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1.5 text-ui-sm font-medium text-foreground-subtle">
            <LayersIcon className="size-3.5 shrink-0" aria-hidden="true" />
            TinyGPT · fp32 MLX
          </div>
          <div className="font-mono text-ui-xl font-medium tabular-nums text-foreground" data-testid="scratch-param-count">
            {params.total.toLocaleString()}
            <span className="ml-1.5 font-sans text-ui-sm font-normal text-foreground-subtle">params</span>
          </div>
        </div>
        <span className="shrink-0 whitespace-nowrap rounded-md bg-surface px-2 py-0.5 text-ui-xs tabular-nums text-foreground-subtle">
          Head dim {params.headDim}
        </span>
      </div>

      {/* Live Transformer Block Blueprint */}
      <div className="space-y-1.5" aria-label="Transformer architecture diagram">
        <div className="rounded-lg bg-surface px-3 py-2">
          <div className="flex items-center justify-between gap-2 text-ui-xs">
            <span className="font-medium text-foreground">Token + pos embeddings</span>
            <span className="shrink-0 whitespace-nowrap font-mono tabular-nums text-foreground-subtle">
              {config.vocabSize}×{config.dModel} + {config.contextLength}×{config.dModel}
            </span>
          </div>
        </div>

        <div className="flex justify-center">
          <span className="h-2.5 w-px bg-border" aria-hidden="true" />
        </div>

        <div className="rounded-lg bg-surface px-3 py-2.5">
          <div className="mb-1.5 flex items-center justify-between gap-2 text-ui-xs">
            <span className="font-medium text-foreground">Transformer stack</span>
            <span className="shrink-0 whitespace-nowrap rounded-md bg-selected px-1.5 py-0.5 font-medium tabular-nums text-foreground">
              ×{config.layers} {config.layers === 1 ? "layer" : "layers"}
            </span>
          </div>
          <div className="divide-y divide-border">
            <div className="flex items-center justify-between gap-2 py-1.5 text-ui-xs">
              <span className="text-foreground">RMSNorm → Causal MHA</span>
              <span className="shrink-0 whitespace-nowrap font-mono tabular-nums text-foreground-subtle">
                {config.heads}h × {params.headDim}d
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 pt-1.5 text-ui-xs">
              <span className="text-foreground">RMSNorm → GELU FFN</span>
              <span className="shrink-0 whitespace-nowrap font-mono tabular-nums text-foreground-subtle">
                {config.dModel} → {config.feedForward} → {config.dModel}
              </span>
            </div>
          </div>
        </div>

        <div className="flex justify-center">
          <span className="h-2.5 w-px bg-border" aria-hidden="true" />
        </div>

        <div className="rounded-lg bg-surface px-3 py-2">
          <div className="flex items-center justify-between gap-2 text-ui-xs">
            <span className="font-medium text-foreground">RMSNorm → Tied LM head</span>
            <span className="shrink-0 whitespace-nowrap font-mono tabular-nums text-foreground-subtle">
              {config.dModel} → {config.vocabSize}
            </span>
          </div>
        </div>
      </div>

      {/* Parameter Distribution Bar */}
      <div className="space-y-2">
        <div className="flex items-center justify-between text-ui-sm">
          <span className="font-medium text-foreground">Parameter share</span>
          <span className="text-foreground-subtle">Weight-tied</span>
        </div>
        <div className="flex h-2 w-full overflow-hidden rounded-full bg-surface">
          {shares.map((part) => {
            const pct = params.total > 0 ? (part.value / params.total) * 100 : 0;
            if (pct <= 0) return null;
            return (
              <div
                key={part.key}
                className={`h-full ${part.color}`}
                style={{ width: `${Math.max(pct, 1.5)}%` }}
                title={`${part.label}: ${part.value.toLocaleString()} (${pct.toFixed(1)}%)`}
              />
            );
          })}
        </div>
        <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-ui-sm">
          {shares.map((part) => {
            const pct = params.total > 0 ? (part.value / params.total) * 100 : 0;
            return (
              <div key={part.key} className="flex items-center justify-between gap-1">
                <span className="inline-flex items-center gap-1.5 text-foreground-subtle">
                  <span className={`size-2 shrink-0 rounded-full ${part.color}`} />
                  {part.label}
                </span>
                <span className="font-mono text-ui-xs tabular-nums text-foreground">{pct.toFixed(0)}%</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Grounded Memory & Token Budget Ledger */}
      <dl className="space-y-1.5 border-t border-border pt-3 text-ui-sm">
        <div className="flex items-center justify-between gap-2">
          <dt className="text-foreground-subtle">AdamW fp32 state (16P)</dt>
          <dd className="font-mono text-ui-xs tabular-nums text-foreground">{formatBytes(mem.staticTrainingBytes)}</dd>
        </div>
        <div className="flex items-center justify-between gap-2">
          <dt className="text-foreground-subtle">Est. peak training RAM</dt>
          <dd className={`font-mono text-ui-xs font-medium tabular-nums ${fitsMac === false ? "text-[var(--color-warning)]" : "text-foreground"}`}>
            ~{formatBytes(mem.estimatedPeakTrainingBytes)}
          </dd>
        </div>
        {macMemoryBytes !== undefined ? (
          <div className="flex items-center justify-between gap-2">
            <dt className="text-foreground-subtle">{chipName ?? "This Mac"} memory</dt>
            <dd className="font-mono text-ui-xs tabular-nums text-foreground">
              {formatBytes(macMemoryBytes)}
            </dd>
          </div>
        ) : null}
        <div className="flex items-center justify-between gap-2">
          <dt className="text-foreground-subtle">Checkpoint on disk</dt>
          <dd className="font-mono text-ui-xs tabular-nums text-foreground">~{formatBytes(mem.checkpointDiskBytes)}</dd>
        </div>
        <div className="flex items-center justify-between gap-2">
          <dt className="text-foreground-subtle">Full-ctx KV cache</dt>
          <dd className="font-mono text-ui-xs tabular-nums text-foreground">{formatBytes(mem.kvCacheBytes)}</dd>
        </div>
        <div className="flex items-center justify-between gap-2">
          <dt className="text-foreground-subtle">Tokens seen</dt>
          <dd className="font-mono text-ui-xs tabular-nums text-foreground">
            {formatCompactCount(mem.tokensSeen)} ({mem.tokensPerParam.toFixed(1)}× params)
          </dd>
        </div>
      </dl>

      {/* Analytical LR Schedule */}
      <div className="border-t border-border pt-3">
        <LrScheduleSparkline
          steps={steps}
          warmupSteps={warmupSteps}
          peakLr={learningRate}
          evalEvery={evalEvery}
        />
      </div>
    </aside>
  );
}
