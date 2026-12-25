// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// GGUF variant radio list and Quantization Advisors V3 callouts for ModelDetailsDialog.
import type { OrvletEngineGgufVariant, OrvletEngineModelDetails } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { formatBytes } from "./modelLibraryShared.js";
import type { DetailsQuantizationRecommendation } from "./modelQuantizationRecommendation-v153-row-1241.js";
import { QuantAdvisorV3Callouts, UnslothDynamicBadge } from "./QuantAdvisorV3Panel.js";

export function ModelDetailsVariantList({
  details,
  variant,
  chosen,
  advice,
  fallbackArchitecture,
  fallbackParameterCount,
  memoryTotalBytes,
  onSelectVariant,
}: {
  details: OrvletEngineModelDetails;
  variant: string | null;
  chosen: OrvletEngineGgufVariant | undefined;
  advice: DetailsQuantizationRecommendation | undefined;
  fallbackArchitecture?: string | null;
  fallbackParameterCount?: number | null;
  memoryTotalBytes: number | undefined;
  onSelectVariant: (name: string) => void;
}) {
  return (
    <div className="space-y-2.5">
      <fieldset className="space-y-1" aria-label="Variant">
        <legend className="text-ui-base font-medium text-foreground">Variant</legend>
        {details.variants.map((entry) => (
          <label
            key={entry.name}
            className="flex items-center justify-between gap-3 rounded-md px-2 py-1 text-ui-sm hover:bg-surface"
          >
            <span className="flex min-w-0 flex-wrap items-center gap-2">
              <input
                type="radio"
                name="gguf-variant"
                value={entry.name}
                checked={variant === entry.name}
                disabled={Boolean(entry.unavailableReason)}
                onChange={() => onSelectVariant(entry.name)}
              />
              <span className="truncate font-mono">{entry.name}</span>
              <UnslothDynamicBadge
                quantization={entry.quantization}
                variantName={entry.name}
                repositoryId={details.id}
                card={details.card}
              />
              {advice?.variant?.name === entry.name ? (
                <Badge variant="secondary" data-testid="model-library-recommended-variant">
                  Recommended for this Mac
                </Badge>
              ) : null}
            </span>
            <span className="shrink-0 text-foreground-subtle">
              {entry.unavailableReason ??
                `${formatBytes(entry.totalBytes)}${entry.files.length > 1 ? ` in ${entry.files.length} files` : ""}`}
            </span>
          </label>
        ))}
      </fieldset>
      <QuantAdvisorV3Callouts
        repositoryId={details.id}
        variantName={chosen?.name}
        quantization={chosen?.quantization}
        architecture={details.architecture ?? fallbackArchitecture}
        parameterCount={details.parameterCount ?? fallbackParameterCount}
        variantBytes={chosen?.totalBytes}
        totalMemoryBytes={memoryTotalBytes}
        card={details.card}
        availableVariants={details.variants}
      />
    </div>
  );
}
