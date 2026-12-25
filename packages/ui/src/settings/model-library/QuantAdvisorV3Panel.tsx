// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Quantization Advisors V3 UI badges and callouts (row 3274, specs/quantization-advisors-v3.md):
// Unsloth Dynamic V3.1 mixed-precision badges, Apple Silicon Q4_0/Q8_0 alignment hints, and MoE
// Over-Quantization Crossover Warnings inside Hub GGUF pickers and Model Library details.
import { AlertTriangleIcon, CheckCircle2Icon, CpuIcon, InfoIcon, LayersIcon } from "lucide-react";
import {
  adviseQuantizationV3,
  parseUnslothDynamicMetadata,
  type QuantAdvisorV3Input,
} from "@orvlet/shared/quant-advisor-v3";
import { Badge } from "@/components/ui/badge.js";

export function UnslothDynamicBadge({
  quantization,
  variantName,
  repositoryId,
  card,
  metadata,
}: {
  quantization?: string | null;
  variantName?: string | null;
  repositoryId?: string | null;
  card?: string | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}) {
  const parsed = parseUnslothDynamicMetadata({ quantization, variantName, repositoryId, card, metadata });
  if (!parsed) return null;
  return (
    <Badge
      variant="outline"
      className="border-border bg-accent text-ui-xs font-medium text-foreground"
      title={parsed.summary}
      data-testid="quant-v3-unsloth-badge"
      data-unsloth-version={parsed.version}
    >
      {parsed.badgeLabel}
    </Badge>
  );
}

export function QuantAdvisorV3Callouts(props: QuantAdvisorV3Input) {
  const result = adviseQuantizationV3(props);
  if (!result.unslothDynamic && !result.appleSiliconAlignment && !result.moeCrossoverWarning) {
    return null;
  }

  return (
    <div className="space-y-2" data-testid="quant-v3-callouts">
      {result.moeCrossoverWarning ? (
        <div
          role="alert"
          data-testid="quant-v3-moe-crossover-warning"
          data-severity={result.moeCrossoverWarning.severity}
          className="space-y-1 rounded-lg border border-[color-mix(in_srgb,var(--color-warning)_35%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_12%,transparent)] px-3 py-2 text-ui-xs text-foreground"
        >
          <div className="flex items-center gap-1.5 font-medium text-[var(--color-warning)]">
            <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{result.moeCrossoverWarning.headline}</span>
          </div>
          <p className="text-ui-xs leading-relaxed text-foreground">{result.moeCrossoverWarning.detail}</p>
        </div>
      ) : null}

      {result.unslothDynamic ? (
        <div
          data-testid="quant-v3-unsloth-card"
          className="space-y-1.5 rounded-lg border border-border bg-surface px-3 py-2 text-ui-xs text-foreground"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <LayersIcon className="size-3.5 text-foreground-subtle" aria-hidden="true" />
              {result.unslothDynamic.badgeLabel}
            </span>
            <span className="font-mono text-ui-xs text-foreground-subtle">
              {result.unslothDynamic.scheme} · ~{result.unslothDynamic.effectiveBpw.toFixed(2)} bpw
            </span>
          </div>
          <p className="text-ui-xs text-foreground-subtle">{result.unslothDynamic.summary}</p>
          {result.unslothDynamic.layerOverrides.length > 0 ? (
            <div className="flex flex-wrap gap-1.5 pt-0.5" data-testid="quant-v3-unsloth-overrides">
              {result.unslothDynamic.layerOverrides.slice(0, 6).map((override) => (
                <span
                  key={`${override.target}-${override.precision}`}
                  className="rounded-sm border border-border bg-background/70 px-1.5 py-0.5 font-mono text-ui-xs text-foreground-subtle"
                >
                  {override.target} -&gt; {override.precision}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {result.appleSiliconAlignment ? (
        <div
          data-testid="quant-v3-apple-alignment"
          data-alignment={result.appleSiliconAlignment.alignment}
          className="flex items-start gap-2 rounded-lg border border-border bg-background/60 px-3 py-2 text-ui-xs"
        >
          {result.appleSiliconAlignment.alignment === "aligned" ? (
            <CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0 text-[var(--color-success)]" aria-hidden="true" />
          ) : (
            <InfoIcon className="mt-0.5 size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
          )}
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
              <CpuIcon className="size-3.5 text-foreground-subtle" aria-hidden="true" />
              <span>{result.appleSiliconAlignment.headline}</span>
            </div>
            <p className="text-ui-xs text-foreground-subtle">{result.appleSiliconAlignment.detail}</p>
          </div>
        </div>
      ) : null}
    </div>
  );
}
