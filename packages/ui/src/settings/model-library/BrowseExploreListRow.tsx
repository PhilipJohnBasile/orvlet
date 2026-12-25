// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Master-list row for Model library → Browse Explore (live Hugging Face / ModelScope results and
 * zero-network curated showcase picks). Compact, scannable, with emblem tile, verified mark,
 * capability icons, relative update age, and hardware-fit indicator.
 */
import { BadgeCheckIcon } from "lucide-react";
import { estimateModelFit, formatModelDisplayName, type OrvletEngineSearchResult } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { HubMark, ModelBrandTile } from "@/components/ui/ModelMark.js";
import { cn } from "@/components/lib/utils.js";
import type { CuratedExploreEntry } from "./curatedExploreEntries.js";
import { hf2000QualificationForRepository } from "./hf2000Qualification.js";
import { formatBytes, formatCount, searchFitInput, type EstimateContext } from "./modelLibraryShared.js";
import { unlockSetting } from "./modelUnlockRow2454.js";
import {
  formatRelativeAge,
  isVerifiedPublisher,
  synthesizeSearchSummary,
} from "./exploreModelMeta.js";

function fitDotClass(level: string): string {
  return level === "fits"
    ? "bg-[var(--color-success)]"
    : level === "tight"
      ? "bg-[var(--color-warning)]"
      : level === "too-large"
        ? "bg-destructive"
        : "bg-foreground-subtle/50";
}

export function BrowseExploreSearchRow({
  result,
  selected,
  showSourceTag,
  onThisMac,
  downloading,
  memoryTotalBytes,
  estimateContext,
  onUnlockContext,
  onSelect,
}: {
  result: OrvletEngineSearchResult;
  selected: boolean;
  showSourceTag: boolean;
  onThisMac: boolean;
  downloading: boolean;
  memoryTotalBytes: number | undefined;
  estimateContext: EstimateContext;
  onUnlockContext: (context: number) => void;
  onSelect: () => void;
}) {
  const displayName = formatModelDisplayName(result.id);
  const verified = isVerifiedPublisher(result.author, result.id);
  const relativeAge = formatRelativeAge(result.lastModified);
  const summary = synthesizeSearchSummary(result);
  const fitInput = searchFitInput(result, memoryTotalBytes, estimateContext);
  const fitEstimate = estimateModelFit(fitInput);
  const unlock = unlockSetting(result, memoryTotalBytes, estimateContext);
  const qualification =
    (result.source ?? "huggingface") === "huggingface"
      ? hf2000QualificationForRepository(result.id)
      : undefined;
  const chipBg = selected ? "bg-card" : "bg-surface";

  return (
    <div
      data-testid="model-library-result"
      data-repository={result.id}
      data-selected={selected ? "true" : "false"}
      className={cn(
        "group relative rounded-lg px-2.5 py-2.5 text-foreground transition-colors",
        selected ? "bg-selected" : "hover:bg-hover/75",
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        data-testid="model-library-details"
        className="flex w-full items-start gap-2.5 rounded-md text-left focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ModelBrandTile label={result.id} size="md" selected={selected} className="mt-0.5" />

        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1">
              <span className="truncate text-ui-base font-medium leading-tight text-foreground">
                {displayName}
              </span>
              {verified ? (
                <BadgeCheckIcon
                  className="size-3.5 shrink-0 text-brand"
                  aria-label="Verified publisher"
                />
              ) : null}
            </span>
            <span className="shrink-0 whitespace-nowrap text-ui-sm tabular-nums text-foreground-subtle">
              {relativeAge ?? `${formatCount(result.downloads)} dl`}
            </span>
          </span>

          <span className="block truncate text-ui-sm leading-snug text-foreground-subtle">
            {summary}
          </span>

          <span className="flex flex-wrap items-center gap-1.5 pt-0.5 text-ui-xs">
            <span
              data-testid="model-fit-badge"
              data-fit={fitEstimate.level}
              className={cn("inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-foreground-subtle", chipBg)}
            >
              <span className={cn("size-1.5 rounded-full", fitDotClass(fitEstimate.level))} aria-hidden="true" />
              {result.weightBytes ? formatBytes(result.weightBytes) : result.format.toUpperCase()}
              {result.quantization ? ` · ${result.quantization}` : ""}
            </span>
            {showSourceTag ? (
              <span className={cn("inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-foreground-subtle", chipBg)}>
                <HubMark source={result.source === "modelscope" ? "modelscope" : "huggingface"} className="size-3" />
                {result.source === "modelscope" ? "ModelScope" : "Hugging Face"}
              </span>
            ) : null}
            {onThisMac ? (
              <span className="rounded-md bg-[color-mix(in_srgb,var(--color-success)_14%,transparent)] px-1.5 py-0.5 font-medium text-[var(--color-success)]">
                Installed
              </span>
            ) : null}
            {downloading ? (
              <span className="rounded-md bg-[color-mix(in_srgb,var(--color-brand)_14%,transparent)] px-1.5 py-0.5 font-medium text-brand">
                Downloading
              </span>
            ) : null}
            {result.gated !== "false" ? (
              <span className="rounded-md bg-[color-mix(in_srgb,var(--color-warning)_14%,transparent)] px-1.5 py-0.5 font-medium text-[var(--color-warning)]">
                Gated
              </span>
            ) : null}
            {qualification ? (
              <Badge
                variant={qualification.state === "not-verified" ? "secondary" : "outline"}
                title={qualification.reason}
                data-testid="model-library-qualification"
                className="rounded-md px-1.5 text-ui-xs"
              >
                HF2000 rank {qualification.rank}: {qualification.stateLabel}
              </Badge>
            ) : null}
          </span>
        </span>
      </button>

      {unlock ? (
        <div
          className="mt-1.5 flex flex-wrap items-center gap-2 pl-11 text-ui-sm text-foreground-subtle"
          data-testid="model-library-unlock"
        >
          <span>{unlock.label}</span>
          {unlock.context !== undefined ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="model-library-unlock-apply"
              onClick={() => onUnlockContext(unlock.context!)}
            >
              Apply
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function BrowseExploreCuratedRow({
  entry,
  selected,
  onThisMac,
  onSelect,
}: {
  entry: CuratedExploreEntry;
  selected: boolean;
  onThisMac: boolean;
  onSelect: () => void;
}) {
  const chipBg = selected ? "bg-card" : "bg-surface";
  return (
    <button
      type="button"
      onClick={onSelect}
      data-testid="model-explore-curated-item"
      data-repository={entry.id}
      data-selected={selected ? "true" : "false"}
      className={cn(
        "flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2.5 text-left text-foreground transition-colors focus-visible:ring-2 focus-visible:ring-ring",
        selected ? "bg-selected" : "hover:bg-hover/75",
      )}
    >
      <ModelBrandTile label={entry.id} size="md" selected={selected} className="mt-0.5" />

      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="flex items-center justify-between gap-2">
          <span className="truncate text-ui-base font-medium leading-tight text-foreground">
            {entry.displayName}
          </span>
          <span className="shrink-0 whitespace-nowrap font-mono text-ui-sm tabular-nums text-foreground-subtle">
            {formatBytes(entry.approxBytes)}
          </span>
        </span>

        <span className="block truncate text-ui-sm leading-snug text-foreground-subtle">
          {entry.summary}
        </span>

        <span className="flex flex-wrap items-center gap-1.5 pt-0.5 text-ui-xs">
          <span className={cn("rounded-md px-1.5 py-0.5 font-medium text-foreground-subtle", chipBg)}>
            {entry.roleBadge}
          </span>
          <span className={cn("inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-foreground-subtle", chipBg)}>
            <HubMark source={entry.source === "modelscope" ? "modelscope" : "huggingface"} className="size-3" />
            {entry.source === "modelscope" ? "ModelScope" : "Hugging Face"}
          </span>
          {onThisMac ? (
            <span className="rounded-md bg-[color-mix(in_srgb,var(--color-success)_14%,transparent)] px-1.5 py-0.5 font-medium text-[var(--color-success)]">
              Installed
            </span>
          ) : null}
        </span>
      </span>
    </button>
  );
}
