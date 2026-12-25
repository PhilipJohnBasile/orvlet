// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Top search bar, hub/runtime selectors, quick-explore chips, and filter bar for Model library → Browse.
 */
import { ArrowUpRightIcon, Loader2Icon, SearchIcon } from "lucide-react";
import type { OrvletEngineModelFormat, OrvletEngineModelHubSource } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { HubMark, ModelMark } from "@/components/ui/ModelMark.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { BrowseFiltersBar } from "./BrowseFiltersBar.js";
import {
  BROWSE_QUICK_SEARCHES,
  type BrowseQuickSearchPreset,
  type BrowseSortOrder,
  type BrowseTaskFilter,
} from "./browseDiscovery.js";
import type { EstimateContext, SizeFilter } from "./modelLibraryShared.js";

export type BrowseHubSelection = OrvletEngineModelHubSource | "both";

const HUB_OPTIONS: ReadonlyArray<{ value: BrowseHubSelection; label: string }> = [
  { value: "huggingface", label: "Hugging Face" },
  { value: "modelscope", label: "ModelScope" },
  { value: "both", label: "HF + ModelScope" },
];

const PRESET_BRAND_LABELS: Readonly<Record<string, string>> = {
  qwen3: "Qwen3",
  gemma3: "Gemma",
  llama3: "Llama",
  deepseek: "DeepSeek",
};

export function BrowseSearchHeader({
  query,
  onQueryChange,
  source,
  onSourceChange,
  format,
  onFormatChange,
  hubName,
  directRepo,
  onInspectDirectRepo,
  searching,
  onSubmit,
  activePresetId,
  onApplyPreset,
  author,
  onAuthorChange,
  task,
  onTaskChange,
  sort,
  onSortChange,
  size,
  onSizeChange,
  fitsOnly,
  onFitsOnlyChange,
  quantizedOnly,
  onQuantizedOnlyChange,
  recommended,
  onRecommendedChange,
  memoryTotalBytes,
  estimateContext,
  onEstimateContextChange,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  source: BrowseHubSelection;
  onSourceChange: (value: BrowseHubSelection) => void;
  format: OrvletEngineModelFormat;
  onFormatChange: (value: OrvletEngineModelFormat) => void;
  hubName: string;
  directRepo: string | undefined;
  onInspectDirectRepo: () => void;
  searching: boolean;
  onSubmit: () => void;
  activePresetId: string | null;
  onApplyPreset: (preset: BrowseQuickSearchPreset) => void;
  author: string;
  onAuthorChange: (value: string) => void;
  task: BrowseTaskFilter;
  onTaskChange: (value: BrowseTaskFilter) => void;
  sort: BrowseSortOrder;
  onSortChange: (value: BrowseSortOrder) => void;
  size: SizeFilter;
  onSizeChange: (value: SizeFilter) => void;
  fitsOnly: boolean;
  onFitsOnlyChange: (value: boolean) => void;
  quantizedOnly: boolean;
  onQuantizedOnlyChange: (value: boolean) => void;
  recommended: boolean;
  onRecommendedChange: (value: boolean) => void;
  memoryTotalBytes: number | undefined;
  estimateContext: EstimateContext;
  onEstimateContextChange: (context: EstimateContext) => void;
}) {
  return (
    <section className="@container/browse-search min-w-0 space-y-3 rounded-xl border border-card-border bg-card p-3.5">
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <Input
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder={`Search ${hubName} or paste owner/repo…`}
          aria-label="Search models"
          className="min-w-[min(13rem,100%)] flex-1"
          data-testid="model-library-search-input"
        />
        <Select value={source} onValueChange={(value) => onSourceChange(value as BrowseHubSelection)}>
          <SelectTrigger aria-label="Model source" className="w-44" data-testid="model-library-source" disabled={searching}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {HUB_OPTIONS.map((hub) => (
              <SelectItem key={hub.value} value={hub.value}>
                <span className="inline-flex items-center gap-1.5">
                  {hub.value === "both" ? (
                    <span className="inline-flex items-center -space-x-1">
                      <HubMark source="huggingface" className="size-3.5" />
                      <HubMark source="modelscope" className="size-3.5" />
                    </span>
                  ) : (
                    <HubMark source={hub.value} className="size-3.5" />
                  )}
                  <span>{hub.label}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={format} onValueChange={(value) => onFormatChange(value as OrvletEngineModelFormat)}>
          <SelectTrigger aria-label="Runtime" className="w-24" data-testid="model-library-format">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="mlx">MLX</SelectItem>
            <SelectItem value="gguf">GGUF</SelectItem>
          </SelectContent>
        </Select>
        {directRepo ? (
          <Button
            type="button"
            variant="outline"
            disabled={searching}
            data-testid="model-library-direct-inspect"
            onClick={onInspectDirectRepo}
          >
            Inspect repo
            <ArrowUpRightIcon aria-hidden="true" />
          </Button>
        ) : null}
        <Button type="submit" variant="secondary" disabled={searching} data-testid="model-library-search">
          {searching ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <SearchIcon aria-hidden="true" />}
          Search
        </Button>
      </form>

      <div className="flex flex-wrap items-center gap-1.5" data-testid="model-library-quick-searches">
        <span className="pr-1 text-ui-sm font-medium text-foreground-subtle">
          Explore
        </span>
        {BROWSE_QUICK_SEARCHES.map((preset) => {
          const brandLabel = PRESET_BRAND_LABELS[preset.id];
          const isActive = activePresetId === preset.id;
          return (
            <Button
              key={preset.id}
              type="button"
              size="sm"
              variant={isActive ? "selected" : "ghost"}
              disabled={searching}
              data-testid={`model-library-quick-${preset.id}`}
              className={
                isActive
                  ? "h-7 rounded-md px-2 text-ui-xs"
                  : "h-7 rounded-md border border-border/70 bg-surface px-2 text-ui-xs text-foreground-subtle hover:border-border-hover hover:bg-hover hover:text-foreground"
              }
              onClick={() => onApplyPreset(preset)}
            >
              {brandLabel ? <ModelMark label={brandLabel} className="size-3.5" /> : null}
              {preset.label}
            </Button>
          );
        })}
      </div>

      <BrowseFiltersBar
        author={author}
        onAuthorChange={onAuthorChange}
        task={task}
        onTaskChange={onTaskChange}
        sort={sort}
        onSortChange={onSortChange}
        size={size}
        onSizeChange={onSizeChange}
        fitsOnly={fitsOnly}
        onFitsOnlyChange={onFitsOnlyChange}
        quantizedOnly={quantizedOnly}
        onQuantizedOnlyChange={onQuantizedOnlyChange}
        recommended={recommended}
        onRecommendedChange={onRecommendedChange}
        memoryTotalBytes={memoryTotalBytes}
        estimateContext={estimateContext}
        onEstimateContextChange={onEstimateContextChange}
      />
    </section>
  );
}
