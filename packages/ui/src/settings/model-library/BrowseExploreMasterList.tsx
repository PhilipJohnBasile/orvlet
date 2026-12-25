// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Left master-list pane for Model library → Browse Explore: shows either zero-network curated
 * staff picks (before any search) or live Hugging Face / ModelScope search results.
 */
import { RefreshCwIcon } from "lucide-react";
import type {
  OrvletEngineDownload,
  OrvletEngineModel,
  OrvletEngineModelFormat,
  OrvletEngineSearchResult,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { BrowseExploreCuratedRow, BrowseExploreSearchRow } from "./BrowseExploreListRow.js";
import type { BrowseHubSelection } from "./BrowseSearchHeader.js";
import type { CuratedExploreEntry } from "./curatedExploreEntries.js";
import {
  libraryHasRepository,
  type EstimateContext,
  type SizeFilter,
} from "./modelLibraryShared.js";

export interface BrowseExploreMasterListProps {
  results: readonly OrvletEngineSearchResult[] | null;
  visible: readonly OrvletEngineSearchResult[];
  curatedEntries: readonly CuratedExploreEntry[];
  activeCurated: CuratedExploreEntry | null;
  selectedResult: OrvletEngineSearchResult | null;
  activeSearchResult: OrvletEngineSearchResult | null;
  source: BrowseHubSelection;
  format: OrvletEngineModelFormat;
  hubName: string;
  searching: boolean;
  fitsOnly: boolean;
  quantizedOnly: boolean;
  size: SizeFilter;
  models: readonly OrvletEngineModel[];
  downloads: readonly OrvletEngineDownload[];
  memoryTotalBytes: number | undefined;
  estimateContext: EstimateContext;
  onUnlockContext: (context: EstimateContext) => void;
  onRefreshSearch: () => void;
  onShowAllResults: () => void;
  onSelectCurated: (entry: CuratedExploreEntry) => void;
  onSelectResult: (result: OrvletEngineSearchResult) => void;
}

export function BrowseExploreMasterList({
  results,
  visible,
  curatedEntries,
  activeCurated,
  selectedResult,
  activeSearchResult,
  source,
  format,
  hubName,
  searching,
  fitsOnly,
  quantizedOnly,
  size,
  models,
  downloads,
  memoryTotalBytes,
  estimateContext,
  onUnlockContext,
  onRefreshSearch,
  onShowAllResults,
  onSelectCurated,
  onSelectResult,
}: BrowseExploreMasterListProps) {
  return (
    <aside className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-card-border bg-card">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-ui-sm">
        <span className="font-medium text-foreground">
          {results === null
            ? "Staff picks"
            : `${visible.length} of ${results.length} · ${hubName}`}
        </span>
        <div className="flex items-center gap-1.5">
          {results !== null && visible.length < results.length ? (
            <button
              type="button"
              data-testid="model-library-show-all-results"
              className="text-ui-sm text-brand underline decoration-brand/40 underline-offset-2 hover:decoration-brand"
              onClick={onShowAllResults}
            >
              Show all
            </button>
          ) : null}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            disabled={searching}
            className="size-7 text-foreground-subtle hover:text-foreground"
            aria-label={`Search live on ${hubName}`}
            title={`Search live on ${hubName}`}
            onClick={onRefreshSearch}
          >
            <RefreshCwIcon className={searching ? "size-3.5 animate-spin" : "size-3.5"} aria-hidden="true" />
          </Button>
        </div>
      </div>

      <div className="max-h-[46rem] space-y-1 overflow-y-auto p-1.5">
        {results === null ? (
          curatedEntries.map((entry) => (
            <BrowseExploreCuratedRow
              key={entry.id}
              entry={entry}
              selected={!selectedResult && activeCurated?.id === entry.id}
              onThisMac={libraryHasRepository(models, entry.id, entry.source)}
              onSelect={() => onSelectCurated(entry)}
            />
          ))
        ) : visible.length === 0 ? (
          <div className="space-y-2.5 p-3 text-ui-sm text-foreground-subtle">
            <p>
              {results.length === 0
                ? `No ${format.toUpperCase()} models matched on ${hubName}. Try another keyword or switch MLX / GGUF.`
                : `Found ${results.length} models on ${hubName}, but none passed the active memory-fit or size filters.`}
            </p>
            {results.length > 0 && (fitsOnly || quantizedOnly || size !== "any") ? (
              <Button type="button" size="xs" variant="outline" onClick={onShowAllResults}>
                Show all {results.length} results
              </Button>
            ) : null}
          </div>
        ) : (
          visible.map((result) => (
            <BrowseExploreSearchRow
              key={`${result.source ?? "huggingface"}:${result.id}`}
              result={result}
              selected={
                activeSearchResult?.id === result.id &&
                (activeSearchResult.source ?? "huggingface") === (result.source ?? "huggingface")
              }
              showSourceTag={source === "both"}
              onThisMac={libraryHasRepository(models, result.id, result.source ?? "huggingface")}
              downloading={downloads.some(
                (download) =>
                  (download.source ?? "huggingface") === (result.source ?? "huggingface") &&
                  download.repository === result.id &&
                  download.phase !== "completed" &&
                  download.phase !== "cancelled",
              )}
              memoryTotalBytes={memoryTotalBytes}
              estimateContext={estimateContext}
              onUnlockContext={onUnlockContext}
              onSelect={() => onSelectResult(result)}
            />
          ))
        )}
      </div>
    </aside>
  );
}
