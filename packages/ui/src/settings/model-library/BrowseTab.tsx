// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Model library → Browse: Rich master-detail Hugging Face & ModelScope model explorer
 * (specs/model-library-multi-hub.md). Opening Browse makes zero network calls; searching queries
 * Hugging Face, ModelScope, or both hubs, and selecting a model loads its live README, commit
 * metadata, GGUF/MLX quantization variants, unified-memory offload fit, and verified download flow.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  OrvletEngineDownload,
  OrvletEngineModel,
  OrvletEngineModelDetails,
  OrvletEngineModelFormat,
  OrvletEngineModelHubSource,
  OrvletEngineSearchResult,
  OrvletEngineSupervisorState,
} from "@orvlet/shared";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalSettingsSnapshot, useOptionalSettingsUpdate } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { BrowseCuratedCollections } from "./BrowseCuratedCollections.js";
import { BrowseExploreMasterList } from "./BrowseExploreMasterList.js";
import { BrowseModelInspectorPane } from "./BrowseModelInspectorPane.js";
import { BrowseSearchHeader, type BrowseHubSelection } from "./BrowseSearchHeader.js";
import { ModelCompatibilityRanking } from "./ModelCompatibilityRanking.js";
import { ModelRecommendationChips } from "./ModelRecommendationChips-v153-row-592.js";
import type { MachineHardwareFacts } from "./compatibilityRankingShared.js";
import {
  parseHubQueryInput,
  type BrowseQuickSearchPreset,
  type BrowseSortOrder,
  type BrowseTaskFilter,
} from "./browseDiscovery.js";
import { buildCuratedExploreEntries } from "./curatedExploreEntries.js";
import {
  buildSyntheticDirectRepoResult,
  detailsCacheKey,
  executeHubSearch,
} from "./browseSearchClient.js";
import {
  filterSearchResults,
  type EstimateContext,
  type SizeFilter,
} from "./modelLibraryShared.js";

export function BrowseTab({
  models,
  downloads,
  memoryTotalBytes,
  freeDiskBytes,
  logicalCoreCount,
  engine,
  hardware,
  onDownloadStarted,
  estimateContext,
  onEstimateContextChange,
}: {
  models: readonly OrvletEngineModel[];
  downloads: readonly OrvletEngineDownload[];
  memoryTotalBytes: number | undefined;
  freeDiskBytes?: number;
  logicalCoreCount?: number;
  engine?: OrvletEngineSupervisorState;
  hardware?: MachineHardwareFacts;
  onDownloadStarted: () => void;
  estimateContext: EstimateContext;
  onEstimateContextChange: (context: EstimateContext) => void;
}) {
  const { providerSettingsService } = useServices();
  const settings = useOptionalSettingsSnapshot();
  const updateSettings = useOptionalSettingsUpdate();

  const [source, setSource] = useState<BrowseHubSelection>("huggingface");
  const [query, setQuery] = useState("");
  const [localFormat, setLocalFormat] = useState<OrvletEngineModelFormat | null>(null);
  const format: OrvletEngineModelFormat = localFormat ?? settings?.orvletModelRuntimePreference ?? "mlx";
  const setFormat = (value: OrvletEngineModelFormat) => {
    setLocalFormat(value);
    updateSettings({ orvletModelRuntimePreference: value }).catch((saveError: unknown) => {
      logger.warn("[ModelLibrary] Saving the runtime preference failed", saveError);
    });
  };
  const [author, setAuthor] = useState("");
  const [task, setTask] = useState<BrowseTaskFilter>("text-generation");
  const [sort, setSort] = useState<BrowseSortOrder>("downloads");
  const [size, setSize] = useState<SizeFilter>("any");
  const [fitsOnly, setFitsOnly] = useState(true);
  const [recommended, setRecommended] = useState(true);
  const [quantizedOnly, setQuantizedOnly] = useState(true);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);

  const [results, setResults] = useState<readonly OrvletEngineSearchResult[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const curatedEntries = useMemo(() => buildCuratedExploreEntries(), []);
  const [selectedCuratedId, setSelectedCuratedId] = useState<string>(() => curatedEntries[0]?.id ?? "");
  const [selectedResult, setSelectedResult] = useState<OrvletEngineSearchResult | null>(null);

  const [detailsCache, setDetailsCache] = useState<Readonly<Record<string, OrvletEngineModelDetails>>>({});
  const detailsCacheRef = useRef<Readonly<Record<string, OrvletEngineModelDetails>>>({});
  const inFlightDetailsRef = useRef<Set<string>>(new Set());
  const [loadingDetailsKeys, setLoadingDetailsKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [detailsErrorByKey, setDetailsErrorByKey] = useState<Readonly<Record<string, string>>>({});

  const parsedInput = useMemo(() => parseHubQueryInput(query), [query]);

  const cacheDetails = useCallback((key: string, next: OrvletEngineModelDetails) => {
    const updated = { ...detailsCacheRef.current, [key]: next };
    detailsCacheRef.current = updated;
    setDetailsCache(updated);
  }, []);

  const fetchLiveDetails = useCallback(
    async (target: OrvletEngineSearchResult) => {
      const targetSource = target.source ?? "huggingface";
      const key = detailsCacheKey(targetSource, target.format, target.id);
      if (detailsCacheRef.current[key] || inFlightDetailsRef.current.has(key)) return;
      inFlightDetailsRef.current.add(key);
      setLoadingDetailsKeys((prev) => new Set(prev).add(key));
      setDetailsErrorByKey((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      try {
        const loaded = await providerSettingsService.getOrvletEngineModelDetails(
          target.id,
          target.format,
          targetSource,
        );
        if ((loaded.source ?? "huggingface") !== targetSource) {
          throw new Error("The selected model source changed while its details were loading.");
        }
        cacheDetails(key, loaded);
      } catch (detailsError) {
        logger.warn("[ModelLibrary] Loading model details failed", detailsError);
        setDetailsErrorByKey((prev) => ({ ...prev, [key]: describe(detailsError) }));
      } finally {
        inFlightDetailsRef.current.delete(key);
        setLoadingDetailsKeys((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [cacheDetails, providerSettingsService],
  );

  const selectAndInspectResult = useCallback(
    (target: OrvletEngineSearchResult) => {
      setSelectedResult(target);
      void fetchLiveDetails(target);
    },
    [fetchLiveDetails],
  );

  useEffect(() => {
    if (!selectedResult) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        setSelectedResult(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedResult]);

  const runSearch = async (overrides?: {
    source?: BrowseHubSelection;
    query?: string;
    task?: BrowseTaskFilter;
    sort?: BrowseSortOrder;
  }) => {
    const rawQuery = overrides?.query ?? query;
    const parsed = parseHubQueryInput(rawQuery);
    const nextSource: BrowseHubSelection = overrides?.source ?? parsed.source ?? source;
    const nextTask = overrides?.task ?? task;
    const nextSort = overrides?.sort ?? sort;
    if (parsed.source && parsed.source !== source) setSource(parsed.source);
    if (parsed.query !== rawQuery && rawQuery.trim().startsWith("http")) setQuery(parsed.query);
    setSearching(true);
    setError(null);
    setSelectedResult(null);
    try {
      const outcome = await executeHubSearch(providerSettingsService, {
        source: nextSource,
        query: parsed.query,
        format,
        author,
        task: nextTask,
        sort: nextSort,
      });
      if (outcome.warning) setError(outcome.warning);
      setResults(outcome.results);
    } catch (searchError) {
      logger.warn("[ModelLibrary] Search failed", searchError);
      setError(describe(searchError));
    } finally {
      setSearching(false);
    }
  };

  const applyQuickSearch = (preset: BrowseQuickSearchPreset) => {
    setActivePresetId(preset.id);
    setQuery(preset.query);
    setTask(preset.task);
    setSort(preset.sort);
    setSize(preset.size);
    void runSearch({ query: preset.query, task: preset.task, sort: preset.sort });
  };

  const inspectDirectRepo = (
    repoId?: string,
    targetSourceOverride?: OrvletEngineModelHubSource,
    targetFormatOverride?: OrvletEngineModelFormat,
  ) => {
    const id = repoId ?? parsedInput.directRepo;
    if (!id) return;
    const targetSource: OrvletEngineModelHubSource =
      targetSourceOverride ?? parsedInput.source ?? (source === "both" ? "huggingface" : source);
    if (!repoId && parsedInput.source && parsedInput.source !== source) setSource(parsedInput.source);
    selectAndInspectResult(buildSyntheticDirectRepoResult(id, targetSource, targetFormatOverride ?? format));
  };

  const visible = useMemo(
    () =>
      filterSearchResults(
        results ?? [],
        { size, fitsOnly, recommended, quantizedOnly, context: estimateContext },
        memoryTotalBytes,
      ),
    [results, size, fitsOnly, recommended, quantizedOnly, estimateContext, memoryTotalBytes],
  );

  // Active preview in the right pane: explicit selection first, then top visible search result
  // (preview-only without auto-fetching details), or selected curated pick before any search.
  const activeSearchResult = selectedResult ?? (results !== null ? visible[0] ?? null : null);
  const activeCurated = useMemo(
    () => curatedEntries.find((entry) => entry.id === selectedCuratedId) ?? curatedEntries[0] ?? null,
    [curatedEntries, selectedCuratedId],
  );
  const activeInspectorKey = activeSearchResult
    ? detailsCacheKey(activeSearchResult.source ?? "huggingface", activeSearchResult.format, activeSearchResult.id)
    : null;
  const activeDetails = activeInspectorKey ? detailsCache[activeInspectorKey] ?? null : null;
  const activeDetailsLoading = Boolean(activeInspectorKey && loadingDetailsKeys.has(activeInspectorKey));
  const activeDetailsError = activeInspectorKey ? detailsErrorByKey[activeInspectorKey] ?? null : null;

  const hubName =
    source === "both" ? "Hugging Face & ModelScope" : source === "modelscope" ? "ModelScope" : "Hugging Face";

  return (
    <div className="space-y-4" data-testid="model-library-browse">
      <BrowseSearchHeader
        query={query}
        onQueryChange={(value) => {
          setQuery(value);
          setActivePresetId(null);
          const parsed = parseHubQueryInput(value);
          if (parsed.source && parsed.source !== source) setSource(parsed.source);
        }}
        source={source}
        onSourceChange={(value) => {
          setSource(value);
          setResults(null);
          setSelectedResult(null);
          setError(null);
        }}
        format={format}
        onFormatChange={setFormat}
        hubName={hubName}
        directRepo={parsedInput.directRepo}
        onInspectDirectRepo={() => inspectDirectRepo()}
        searching={searching}
        onSubmit={() => {
          setActivePresetId(null);
          void runSearch();
        }}
        activePresetId={activePresetId}
        onApplyPreset={applyQuickSearch}
        author={author}
        onAuthorChange={setAuthor}
        task={task}
        onTaskChange={setTask}
        sort={sort}
        onSortChange={setSort}
        size={size}
        onSizeChange={setSize}
        fitsOnly={fitsOnly}
        onFitsOnlyChange={setFitsOnly}
        quantizedOnly={quantizedOnly}
        onQuantizedOnlyChange={setQuantizedOnly}
        recommended={recommended}
        onRecommendedChange={setRecommended}
        memoryTotalBytes={memoryTotalBytes}
        estimateContext={estimateContext}
        onEstimateContextChange={onEstimateContextChange}
      />

      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}

      {/* Master-Detail Explore Split-Pane */}
      <div className="@container/browse-split min-w-0">
      <div
        className="grid grid-cols-1 items-start gap-4 @3xl/browse-split:grid-cols-[minmax(288px,348px)_minmax(0,1fr)]"
        data-testid="model-explore-split"
      >
        <BrowseExploreMasterList
          results={results}
          visible={visible}
          curatedEntries={curatedEntries}
          activeCurated={activeCurated}
          selectedResult={selectedResult}
          activeSearchResult={activeSearchResult}
          source={source}
          format={format}
          hubName={hubName}
          searching={searching}
          fitsOnly={fitsOnly}
          quantizedOnly={quantizedOnly}
          size={size}
          models={models}
          downloads={downloads}
          memoryTotalBytes={memoryTotalBytes}
          estimateContext={estimateContext}
          onUnlockContext={onEstimateContextChange}
          onRefreshSearch={() => void runSearch()}
          onShowAllResults={() => {
            setFitsOnly(false);
            setQuantizedOnly(false);
            setSize("any");
          }}
          onSelectCurated={(entry) => {
            setSelectedResult(null);
            setSelectedCuratedId(entry.id);
          }}
          onSelectResult={selectAndInspectResult}
        />

        {/* Right Live Model Inspector */}
        <BrowseModelInspectorPane
          result={activeSearchResult}
          curated={activeSearchResult ? null : activeCurated}
          details={activeDetails}
          loadingDetails={activeDetailsLoading}
          detailsError={activeDetailsError}
          models={models}
          memoryTotalBytes={memoryTotalBytes}
          freeDiskBytes={freeDiskBytes}
          logicalCoreCount={logicalCoreCount}
          engine={engine}
          estimateContext={estimateContext}
          onDetailsUpdated={(next) => {
            const key = detailsCacheKey(next.source ?? "huggingface", next.format, next.id);
            cacheDetails(key, next);
          }}
          onRequestLiveDetails={() => {
            if (activeSearchResult) void fetchLiveDetails(activeSearchResult);
          }}
          onInspectCuratedOnHub={(id, hubSource, hubFormat) => inspectDirectRepo(id, hubSource, hubFormat)}
          onDownloadStarted={onDownloadStarted}
        />
      </div>
      </div>

      {/* Recommendations, Compatibility Ranking & Curated Shelves */}
      <ModelRecommendationChips
        results={visible}
        memoryTotalBytes={memoryTotalBytes}
        estimateContext={estimateContext}
        onSelect={selectAndInspectResult}
      />

      <ModelCompatibilityRanking
        models={models}
        results={results}
        hub={source === "modelscope" ? "modelscope" : "huggingface"}
        memoryTotalBytes={memoryTotalBytes}
        hardware={hardware}
        engine={engine}
        estimateContext={estimateContext}
        browseTask={task === "any" ? undefined : task}
        onOpenDetails={selectAndInspectResult}
      />

      <BrowseCuratedCollections
        models={models}
        downloads={downloads}
        memoryTotalBytes={memoryTotalBytes}
        freeDiskBytes={freeDiskBytes}
        hardware={hardware}
        onDownloadStarted={onDownloadStarted}
      />
    </div>
  );
}
