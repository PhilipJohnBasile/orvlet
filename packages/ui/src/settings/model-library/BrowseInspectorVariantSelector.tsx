// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Variant / package selector and Quantization Advisors V3 callouts for BrowseInspectorDownloadCard.
import {
  formatModelDisplayName,
  type OrvletEngineGgufVariant,
  type OrvletEngineModelDetails,
  type OrvletEngineModelFormat,
} from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { formatBytes } from "./modelLibraryShared.js";
import type { DetailsQuantizationRecommendation } from "./modelQuantizationRecommendation-v153-row-1241.js";
import { QuantAdvisorV3Callouts, UnslothDynamicBadge } from "./QuantAdvisorV3Panel.js";

export function BrowseInspectorVariantSelector({
  repositoryId,
  format,
  details,
  variant,
  chosen,
  advice,
  displayQuant,
  downloadBytes,
  isRecommendedFit,
  parameterCount,
  memoryTotalBytes,
  onSelectVariant,
}: {
  repositoryId: string;
  format: OrvletEngineModelFormat;
  details: OrvletEngineModelDetails | null;
  variant: string | null;
  chosen: OrvletEngineGgufVariant | undefined;
  advice: DetailsQuantizationRecommendation | undefined;
  displayQuant: string;
  downloadBytes: number;
  isRecommendedFit: boolean;
  parameterCount?: number | null;
  memoryTotalBytes: number | undefined;
  onSelectVariant: (value: string) => void;
}) {
  const effectiveParamCount = details?.parameterCount ?? parameterCount;
  const activeQuant = details?.format === "gguf" ? chosen?.quantization : details?.quantization ?? displayQuant;

  return (
    <div className="space-y-2.5">
      {details?.format === "gguf" && details.variants.length > 0 ? (
        <Select value={variant ?? ""} onValueChange={onSelectVariant}>
          <SelectTrigger
            aria-label="Quantization variant"
            data-testid="model-explore-variant-select"
            className="h-10 w-full justify-between rounded-lg bg-surface px-3"
          >
            <SelectValue placeholder="Choose a GGUF variant" />
          </SelectTrigger>
          <SelectContent>
            {details.variants.map((entry) => (
              <SelectItem
                key={entry.name}
                value={entry.name}
                disabled={Boolean(entry.unavailableReason)}
              >
                <span className="flex flex-wrap items-center gap-2">
                  <span className="rounded-md bg-surface px-1.5 py-0.5 font-mono text-ui-xs font-medium">
                    GGUF
                  </span>
                  <span className="font-mono text-ui-sm">{entry.name}</span>
                  {entry.quantization ? (
                    <span className="text-ui-sm text-foreground-subtle">{entry.quantization}</span>
                  ) : null}
                  <UnslothDynamicBadge
                    quantization={entry.quantization}
                    variantName={entry.name}
                    repositoryId={repositoryId}
                    card={details.card}
                  />
                  <span className="text-ui-sm tabular-nums text-foreground-subtle">
                    {entry.unavailableReason ?? formatBytes(entry.totalBytes)}
                  </span>
                  {advice?.variant?.name === entry.name ? (
                    <span className="rounded-md bg-primary/15 px-1.5 py-0.5 text-ui-xs font-medium text-primary">
                      Recommended
                    </span>
                  ) : null}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-surface px-3 py-2 text-ui-sm">
          <span className="rounded-md bg-card px-1.5 py-0.5 font-mono text-ui-xs font-medium text-foreground">
            {format === "gguf" ? "GGUF" : "MLX"}
          </span>
          <span className="font-medium text-foreground">{formatModelDisplayName(repositoryId)}</span>
          {displayQuant ? (
            <span className="rounded-md bg-card px-1.5 py-0.5 font-mono text-ui-xs text-foreground-subtle">
              {displayQuant}
            </span>
          ) : null}
          <UnslothDynamicBadge quantization={displayQuant} repositoryId={repositoryId} card={details?.card} />
          {downloadBytes > 0 ? (
            <span className="font-mono text-ui-sm tabular-nums text-foreground-subtle">
              {formatBytes(downloadBytes)}
            </span>
          ) : null}
          {isRecommendedFit ? (
            <span className="rounded-md bg-card px-1.5 py-0.5 text-ui-xs font-medium text-foreground-subtle">
              Recommended
            </span>
          ) : null}
          {details ? (
            <span className="ml-auto font-mono text-ui-xs text-foreground-subtle">
              {details.files.length} files
            </span>
          ) : null}
        </div>
      )}

      {format === "gguf" || details?.format === "gguf" ? (
        <QuantAdvisorV3Callouts
          repositoryId={repositoryId}
          variantName={chosen?.name}
          quantization={activeQuant}
          architecture={details?.architecture}
          parameterCount={effectiveParamCount}
          variantBytes={chosen?.totalBytes ?? (downloadBytes > 0 ? downloadBytes : undefined)}
          totalMemoryBytes={memoryTotalBytes}
          card={details?.card}
          availableVariants={details?.variants}
        />
      ) : null}
    </div>
  );
}
