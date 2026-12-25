import { AccelerationBadges, AccelerationComponentInfo } from "./AccelerationComponentInfo.js";
/* oxlint-disable eslint(max-lines) -- Model updates (row 2666) add the update card to the library tab. */
import { InstalledQuantizationRecommendation } from "./InstalledQuantizationRecommendation.js";
import { RooflineSimulator } from "@/models/RooflineSimulator.js";
import type { MachineHardwareFacts } from "./compatibilityRankingShared.js";
import { ModelSignatureAction, ModelSignatureDialog } from "./ModelSignatureAction.js";
import { ModelLineageDialog } from "./ModelLineageDialog.js";
import { ModelUpdatesCard } from "./ModelUpdatesCard.js";
/**
 * Model library → Library: every model on this Mac the Orvlet Engine found, with its facts, fit and
 * license, and the actions its store allows (specs/orvlet-engine.md). Delete is offered only for
 * Orvlet's own models folder; other apps' models point to the app that manages them. Embedding
 * models offer Use for embeddings, the setting `/v1/embeddings` serves ("Embeddings").
 */
import { useMemo, useState } from "react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  FolderOpenIcon,
  GitBranchIcon,
  Loader2Icon,
  PackageIcon,
  PlayIcon,
  SearchIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import {
  formatModelDisplayName,
  type OrvletEngineModel,
  type OrvletEngineSupervisorState,
} from "@orvlet/shared";
import type { LocalRuntimeApp } from "@orvlet/services";
import { DECISION_BADGE_TITLE, modelAnswersDecisions, modelKindLabel } from "./modelKind.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Empty } from "@/components/ui/empty.js";
import { Input } from "@/components/ui/input.js";
import { ModelBrandTile, ProviderMark } from "@/components/ui/ModelMark.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  composerHandoffWorkspaceKey,
  requestComposerModelHandoff,
} from "@/lib/composerModelHandoff.js";
import { activateOrvletEngineModelForChat } from "@/lib/localModelHandoff.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { EstimateContextSelect } from "./EstimateContextSelect.js";
import { ModelEstimateRow } from "./ModelEstimateRow.js";
import { ModelFiveAxisStrip, type ModelRatingAxis } from "./ModelFiveAxisStrip.js";
import { ChatTemplateEditor } from "./ChatTemplateEditor.js";
import { nonChatModelNote } from "./libraryModelNote.js";
import { LinkedPapersLine, useResearchPaperLinks } from "./researchPaperLinks.js";
import type { ResearchPaperLinkIndexEntry } from "@orvlet/shared/train-and-export";
import {
  LibraryActiveFilterPills,
  LibraryFilterPanel,
  LibrarySortControls,
} from "./LibraryFilterPanel.js";
import {
  activeLibraryFilterPills,
  buildLibraryFacetCatalog,
  countActiveLibraryFilters,
  defaultLibrarySortDirection,
  EMPTY_LIBRARY_FILTERS,
  evaluateLibraryModels,
  hasActiveLibraryFilters,
  isRatingSortKey,
  matchesLibraryFilters,
  removeLibraryFilterPill,
  sortEvaluatedLibraryModels,
  type ActiveFilterPill,
  type EvaluatedLibraryModel,
  type LibraryFilterState,
  type LibrarySortDirection,
  type LibrarySortKey,
} from "./modelLibrarySortFilter.js";
import {
  capabilityLabels,
  type EstimateContext,
  formatBytes,
  formatLabel,
  formatTokens,
  libraryActions,
  licenseLabel,
  licenseTone,
  sourceLabel,
} from "./modelLibraryShared.js";

export function LibraryTab({
  models,
  logicalCoreCount,
  engine,
  memoryTotalBytes,
  hardware,
  apps,
  workspacePath,
  workspaceIdentity,
  onReturnToChat,
  onEngineChange,
  onModelsChange,
  onRefresh,
  onReveal,
  embeddingModel,
  onChooseEmbedding,
  imageModel,
  onChooseImage,
  estimateContext,
  onEstimateContextChange,
  onBrowse,
}: {
  models: readonly OrvletEngineModel[] | null;
  logicalCoreCount?: number;
  engine: OrvletEngineSupervisorState | undefined;
  memoryTotalBytes: number | undefined;
  hardware?: MachineHardwareFacts;
  apps: readonly LocalRuntimeApp[];
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  onReturnToChat?: () => void;
  onEngineChange: (state: OrvletEngineSupervisorState) => void;
  onModelsChange: (models: readonly OrvletEngineModel[]) => void;
  onRefresh: () => void;
  onReveal: (path: string) => void;
  /** The embedding model chosen in settings (`orvletEmbeddingModel`). */
  embeddingModel?: string;
  onChooseEmbedding?: (id: string | null) => Promise<void>;
  /** The image model chosen in settings (`orvletImageModel`, specs/orvlet-engine-images.md). */
  imageModel?: string;
  onChooseImage?: (id: string | null) => Promise<void>;
  /** Estimate at: the context memory estimates assume. */
  estimateContext: EstimateContext;
  onEstimateContextChange: (context: EstimateContext) => void;
  onBrowse?: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [sortKey, setSortKey] = useState<LibrarySortKey>("default");
  const [sortDirection, setSortDirection] = useState<LibrarySortDirection>("asc");
  const [filters, setFilters] = useState<LibraryFilterState>(EMPTY_LIBRARY_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  // Papers linked to each model (specs/model-lab-research-library.md), from Main's reverse index.
  const researchLinks = useResearchPaperLinks(models);
  const loadedId = engine?.process === "running" ? engine.status?.model?.id : undefined;
  const loadingId = engine?.process === "running" ? engine.status?.loadingModel : undefined;

  const evaluated = useMemo(
    () =>
      evaluateLibraryModels({
        models: models ?? [],
        memoryTotalBytes,
        estimateContext,
        loadedId,
      }),
    [models, memoryTotalBytes, estimateContext, loadedId],
  );
  const facetCatalog = useMemo(
    () => buildLibraryFacetCatalog(evaluated, { filters, searchQuery: filter }),
    [evaluated, filters, filter],
  );
  const activeFilterCount = useMemo(() => countActiveLibraryFilters(filters), [filters]);
  const activePills = useMemo(() => activeLibraryFilterPills(filters, facetCatalog), [filters, facetCatalog]);
  const anyFilterOrSearch = hasActiveLibraryFilters(filters, filter);
  const highlightAxis: ModelRatingAxis | null = isRatingSortKey(sortKey) ? sortKey : null;

  const visible = useMemo(() => {
    const matched = evaluated.filter((entry) => matchesLibraryFilters(entry, filters, filter));
    return sortEvaluatedLibraryModels(matched, sortKey, sortDirection);
  }, [evaluated, filters, filter, sortKey, sortDirection]);

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of visible) {
      const key = entry.displayName.trim().toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return new Set(
      Array.from(counts.entries())
        .filter(([, count]) => count > 1)
        .map(([key]) => key),
    );
  }, [visible]);

  const handleSortKeyChange = (nextKey: LibrarySortKey) => {
    setSortKey(nextKey);
    setSortDirection(defaultLibrarySortDirection(nextKey));
  };

  const handleToggleSortDirection = () => {
    if (sortKey === "default") return;
    setSortDirection((prev) => (prev === "desc" ? "asc" : "desc"));
  };

  const handleRemovePill = (pill: ActiveFilterPill) => {
    setFilters((prev) => removeLibraryFilterPill(prev, pill));
  };

  const clearFacetFilters = () => setFilters(EMPTY_LIBRARY_FILTERS);
  const resetAllFilters = () => {
    setFilter("");
    setFilters(EMPTY_LIBRARY_FILTERS);
  };

  if (models === null) {
    return (
      <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
        <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
        Looking for models on this Mac…
      </p>
    );
  }

  return (
    <div className="min-w-0 space-y-6" data-testid="model-library-library">
      {/* No closing hairline: the next group (Library & storage, or Quantization advice) opens with its own. */}
      {models.length === 0 ? (
        <div className="pb-5">
          <Empty
            icon={<PackageIcon aria-hidden="true" />}
            title="No models installed on this Mac"
            description="Download one from Browse, or install with LM Studio, Ollama or the Hugging Face command line."
            action={
              onBrowse ? (
                <Button type="button" size="lg" variant="default" onClick={onBrowse}>
                  Browse models
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : null}
      {models.length > 0 ? (
        <div className="min-w-0 space-y-2">
          <div className="relative space-y-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <div className="relative min-w-24 flex-1">
                <SearchIcon
                  className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-foreground-subtle"
                  aria-hidden="true"
                />
                <Input
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder="Search models…"
                  aria-label="Search models"
                  className="w-full min-w-0 max-w-full pl-8"
                  data-testid="model-library-filter"
                />
              </div>
              <LibrarySortControls
                sortKey={sortKey}
                direction={sortDirection}
                onSortKeyChange={handleSortKeyChange}
                onToggleDirection={handleToggleSortDirection}
              />
              <EstimateContextSelect
                value={estimateContext}
                onChange={onEstimateContextChange}
              />
              <Button
                type="button"
                size="default"
                variant={filtersOpen || activeFilterCount > 0 ? "selected" : "outline"}
                className="shrink-0 justify-center px-2.5"
                aria-expanded={filtersOpen}
                aria-controls="model-library-filters-panel"
                onClick={() => setFiltersOpen((open) => !open)}
                data-testid="model-library-filters-toggle"
              >
                <SlidersHorizontalIcon className="size-3.5" aria-hidden="true" />
                <span>Filters</span>
                {activeFilterCount > 0 ? (
                  <Badge variant="outline" className="h-5 border-border bg-card px-1.5 font-mono tabular-nums text-foreground" data-testid="model-library-filters-count">
                    {activeFilterCount}
                  </Badge>
                ) : null}
              </Button>
            </div>
            {anyFilterOrSearch || visible.length !== models.length || activePills.length > 0 ? (
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-ui-sm text-foreground-subtle">
                <span className="tabular-nums font-medium text-foreground" data-testid="model-library-count">
                  {`${visible.length} of ${models.length} models`}
                </span>
                {filtersOpen ? (
                  activePills.length > 0 ? (
                    <span
                      className="text-ui-sm text-foreground-subtle"
                      data-testid="model-library-active-filter-summary"
                    >
                      {`· ${activePills.map((pill) => pill.label).join(" · ")}`}
                    </span>
                  ) : null
                ) : (
                  <LibraryActiveFilterPills
                    pills={activePills}
                    showClearAll
                    onRemovePill={handleRemovePill}
                    onClearAll={clearFacetFilters}
                  />
                )}
              </div>
            ) : null}
            {filtersOpen ? (
              <LibraryFilterPanel
                filters={filters}
                catalog={facetCatalog}
                totalCount={models.length}
                activeCount={activeFilterCount}
                hasSearch={Boolean(filter.trim())}
                showClearAll={activeFilterCount > 0}
                onChange={setFilters}
                onClearAll={clearFacetFilters}
                onClose={() => setFiltersOpen(false)}
              />
            ) : null}
            {visible.length > 0 ? (
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pt-0.5 text-ui-xs text-foreground-subtle">
                <span className="shrink-0">Estimated ratings (0–100) from local model specs</span>
              </div>
            ) : null}
          </div>
          <SettingsGroupCard>
            {visible.length === 0 ? (
              <div className="py-6" data-testid="model-library-empty-filtered">
                <Empty
                  icon={<SlidersHorizontalIcon aria-hidden="true" />}
                  title="No models match these filters"
                  description={`Showing 0 of ${models.length} installed models. Adjust or reset filters to see your full library.`}
                  action={
                    <Button
                      type="button"
                      size="default"
                      variant="outline"
                      onClick={resetAllFilters}
                      data-testid="model-library-reset-filters"
                    >
                      Reset filters
                    </Button>
                  }
                />
              </div>
            ) : (
              visible.map((entry) => (
                <LibraryRow
                  key={entry.model.id}
                  evaluated={entry}
                  disambiguate={duplicateNames.has(entry.displayName.trim().toLowerCase())}
                  highlightAxis={highlightAxis}
                  engine={engine}
                  loaded={entry.loaded}
                  loading={entry.model.id === loadingId}
                  memoryTotalBytes={memoryTotalBytes}
                  apps={apps}
                  workspacePath={workspacePath}
                  workspaceIdentity={workspaceIdentity}
                  onReturnToChat={onReturnToChat}
                  onEngineChange={onEngineChange}
                  onModelsChange={onModelsChange}
                  onRefresh={onRefresh}
                  onReveal={onReveal}
                  researchLinks={researchLinks}
                  usedForEmbeddings={entry.model.id === embeddingModel}
                  {...(onChooseEmbedding ? { onChooseEmbedding } : {})}
                  usedForImages={entry.model.id === imageModel}
                  {...(onChooseImage ? { onChooseImage } : {})}
                />
              ))
            )}
          </SettingsGroupCard>
        </div>
      ) : null}
      {/* The group hides while its body renders nothing (no Orvlet Engine in this build), so an empty heading never
          sits between two hairlines. */}
      <div className="space-y-2 has-[[data-library-storage-body]:empty]:hidden" data-testid="model-library-storage">
        <h2 className="text-ui-lg font-medium text-foreground">Library &amp; storage</h2>
        <div className="space-y-4 border-t border-border pt-2" data-library-storage-body="">
          <ModelUpdatesCard models={models} onModelsChange={onModelsChange} onRefresh={onRefresh} />
        </div>
      </div>
      <InstalledQuantizationRecommendation
        {...{ models, memoryTotalBytes, logicalCoreCount, engine, estimateContext }}
        headerControl={
          models.length === 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <ModelSignatureAction onChanged={onRefresh} />
              <EstimateContextSelect
                value={estimateContext}
                onChange={onEstimateContextChange}
              />
            </div>
          ) : undefined
        }
      />
      <RooflineSimulator hardware={hardware} memoryTotalBytes={memoryTotalBytes} />
    </div>
  );
}

function LibraryRow({
  evaluated,
  disambiguate = false,
  highlightAxis,
  engine,
  loaded,
  loading,
  memoryTotalBytes,
  apps,
  workspacePath,
  workspaceIdentity,
  onReturnToChat,
  onEngineChange,
  onModelsChange,
  onRefresh,
  onReveal,
  usedForEmbeddings,
  onChooseEmbedding,
  usedForImages,
  onChooseImage,
  researchLinks,
}: {
  evaluated: EvaluatedLibraryModel;
  disambiguate?: boolean;
  highlightAxis: ModelRatingAxis | null;
  engine: OrvletEngineSupervisorState | undefined;
  researchLinks?: readonly ResearchPaperLinkIndexEntry[];
  loaded: boolean;
  loading: boolean;
  memoryTotalBytes: number | undefined;
  apps: readonly LocalRuntimeApp[];
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  onReturnToChat?: () => void;
  onEngineChange: (state: OrvletEngineSupervisorState) => void;
  onModelsChange: (models: readonly OrvletEngineModel[]) => void;
  onRefresh: () => void;
  onReveal: (path: string) => void;
  usedForEmbeddings: boolean;
  onChooseEmbedding?: (id: string | null) => Promise<void>;
  usedForImages: boolean;
  onChooseImage?: (id: string | null) => Promise<void>;
}) {
  const { model } = evaluated;
  const { providerSettingsService } = useServices();
  const { locale } = useOrvletIntl();
  const confirm = useConfirmDialog();
  const [busy, setBusy] = useState<
    "useInChat" | "load" | "unload" | "delete" | "open" | "embedding" | "image" | null
  >(null);
  const [activeDialog, setActiveDialog] = useState<"signature" | "chatTemplate" | "lineage" | null>(null);
  const [nonChatDetailsOpen, setNonChatDetailsOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const actions = libraryActions(model);
  const ownerApp = actions.ownerApp
    ? apps.find((app) => app.templateId === actions.ownerApp?.templateId)
    : undefined;
  const license = model.license;
  const displayName = formatModelDisplayName(model.name || model.id);
  const isRawModelIdentifier = !/\s/u.test(displayName) && /[-_/]/u.test(displayName);
  const disambiguatingOrigin = (() => {
    if (model.repository && model.repository !== displayName && !displayName.includes(model.repository)) {
      return model.repository;
    }
    if (model.id.startsWith("library/")) {
      const rest = model.id.slice("library/".length);
      const slash = rest.indexOf("/");
      if (slash > 0) return rest.slice(0, slash);
    }
    return null;
  })();

  const useInChat = () =>
    run("useInChat", async () => {
      const activated = await activateOrvletEngineModelForChat({
        service: providerSettingsService,
        modelId: model.id,
        engineModel: model,
        currentEngineState: engine,
        locale,
      });
      onEngineChange(activated.engineState);
      const workspaceKey = composerHandoffWorkspaceKey(workspacePath, workspaceIdentity);
      if (workspaceKey && onReturnToChat) {
        requestComposerModelHandoff({
          workspaceKey,
          providerId: activated.providerId,
          modelId: activated.modelId,
          label: displayName,
        });
        onReturnToChat();
      } else {
        toast(`Ready for chat: ${displayName}. Open a workspace to use it.`, {
          dedupeKey: "local-model-use-in-chat",
        });
      }
    });

  const run = async (label: NonNullable<typeof busy>, operation: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await operation();
    } catch (actionError) {
      logger.warn(`[ModelLibrary] ${label} failed`, actionError);
      setError(describe(actionError));
      onRefresh();
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    const accepted = await confirm({
      title: `Delete ${model.name}?`,
      description: `This permanently deletes it from Orvlet's models folder and frees ${formatBytes(model.sizeBytes)}. Downloading it again takes as long as the first time.`,
      confirmLabel: "Delete model",
      cancelLabel: "Cancel",
      confirmVariant: "destructive",
    });
    if (accepted) {
      await run("delete", async () =>
        onModelsChange(await providerSettingsService.deleteOrvletEngineModel(model.id)),
      );
    }
  };

  const caps = capabilityLabels(model.capabilities);
  const showChatEstimateRow = model.kind === "chat" && memoryTotalBytes !== undefined;
  const licenseAlert = licenseTone(license) === "amber" || licenseTone(license) === "red";
  const licenseChip = (
    <span
      className="inline-flex items-center gap-1"
      title={license?.summary ?? "The model card states no license."}
      data-testid="model-library-license"
    >
      {licenseAlert ? (
        <AlertTriangleIcon
          className={licenseTone(license) === "red" ? "size-3 shrink-0 text-destructive" : "size-3 shrink-0 text-warning"}
          aria-hidden="true"
        />
      ) : null}
      {licenseLabel(license)}
    </span>
  );
  const conciseOrigin = (() => {
    if (model.repository) {
      const slash = model.repository.indexOf("/");
      if (slash > 0) return model.repository.slice(0, slash);
      if (model.repository.toLowerCase() !== displayName.toLowerCase()) return model.repository;
    }
    if (model.path) {
      const parts = model.path.replace(/\/+$/u, "").split("/").filter(Boolean);
      const leaf = parts[parts.length - 1] ?? "";
      const doubleDash = leaf.indexOf("--");
      if (doubleDash > 0) return leaf.slice(0, doubleDash);
    }
    if (disambiguatingOrigin && disambiguatingOrigin.toLowerCase() !== displayName.toLowerCase()) {
      return disambiguatingOrigin;
    }
    if (model.path) {
      const parts = model.path.replace(/\/+$/u, "").split("/").filter(Boolean);
      const parent = parts.length >= 2 ? parts[parts.length - 2] : null;
      if (parent && parent.toLowerCase() !== displayName.toLowerCase()) return parent;
    }
    return sourceLabel(model.source);
  })();
  const hasNativeMtp =
    model.mtp === true ||
    Boolean(model.accelerationComponents?.some((component) => component.kind === "native-mtp"));
  const showOriginBadge = Boolean(
    conciseOrigin &&
      conciseOrigin.toLowerCase() !== displayName.toLowerCase() &&
      (disambiguate || model.source === "library" || model.source === "huggingface" || model.repository),
  );
  const coreSpecs = (
    <>
      <span>{formatLabel(model.format)}</span>
      {model.quantization ? (
        <>
          <span aria-hidden="true">·</span>
          <span>{model.quantization}</span>
        </>
      ) : null}
      {model.reducedQuality ? (
        <>
          <span aria-hidden="true">·</span>
          <span
            className="text-warning"
            title="The routed experts are quantized below the projection width, so answers are a reduced-quality variant of the model."
            data-testid="model-library-reduced-quality"
          >
            Reduced quality
          </span>
        </>
      ) : null}
      {hasNativeMtp ? (
        <>
          <span aria-hidden="true">·</span>
          <span
            className="font-mono"
            title="Fast decode (MTP): multi-token prediction for faster local generation"
            aria-label="Fast decode (MTP)"
            data-testid="model-library-row-mtp"
          >
            MTP
          </span>
        </>
      ) : null}
      <span aria-hidden="true">·</span>
      <span title="Size on disk">{formatBytes(model.sizeBytes)} disk</span>
      {model.contextTokens ? (
        <>
          <span aria-hidden="true">·</span>
          <span title="Trained maximum context window">
            {formatTokens(model.contextTokens)} max
          </span>
        </>
      ) : null}
    </>
  );

  return (
    <div
      className="flex min-w-0 items-start gap-3 border-t border-border py-3 first:border-t-0"
      data-testid="model-library-row"
      data-model-id={model.id}
      data-source={model.source}
    >
      <div className="pt-0.5">
        <ModelBrandTile label={model.name || model.id} size="sm" />
      </div>
      <div className="min-w-0 flex-1 space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <div className="flex min-w-0 flex-[1_1_16rem] items-center gap-2">
          <span
            className={
              isRawModelIdentifier
                ? "min-w-0 truncate font-mono text-ui-base font-medium text-foreground"
                : "min-w-0 truncate text-ui-base font-medium text-foreground"
            }
            title={model.id}
          >
            {displayName}
          </span>
          {showOriginBadge && conciseOrigin ? (
            <span
              className="inline-flex shrink-0 items-center rounded bg-surface px-1.5 py-0.5 text-ui-xs font-medium text-foreground-subtle"
              title={`Source: ${model.repository || model.path || model.id}`}
              data-testid="model-library-row-origin"
            >
              {conciseOrigin}
            </span>
          ) : null}
          {loaded ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-ui-xs font-medium text-success">
              <CheckCircle2Icon className="size-3.5 shrink-0" aria-hidden="true" />
              Loaded
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
          {actions.canLoad ? (
            <>
              {loaded ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="font-normal text-foreground-subtle hover:text-foreground"
                  disabled={busy !== null}
                  data-testid="model-library-unload"
                  onClick={() =>
                    void run("unload", async () =>
                      onEngineChange(await providerSettingsService.unloadOrvletEngineModel(model.id)),
                    )
                  }
                >
                  {busy === "unload" ? (
                    <Loader2Icon className="animate-spin" aria-hidden="true" />
                  ) : null}
                  Unload
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost-muted"
                  className="font-normal text-foreground-subtle hover:bg-hover hover:text-foreground"
                  disabled={busy !== null || loading}
                  data-testid="model-library-load"
                  onClick={() =>
                    void run("load", async () =>
                      onEngineChange(await providerSettingsService.loadOrvletEngineModel(model.id)),
                    )
                  }
                >
                  {busy === "load" || loading ? (
                    <Loader2Icon className="animate-spin" aria-hidden="true" />
                  ) : (
                    <PlayIcon className="size-3 shrink-0" aria-hidden="true" />
                  )}
                  Load in Engine
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant={loaded ? "default" : "outline"}
                className={loaded ? undefined : "font-medium text-foreground"}
                disabled={busy !== null || loading}
                data-testid="model-library-use-in-chat"
                onClick={() => void useInChat()}
              >
                {busy === "useInChat" ? (
                  <Loader2Icon className="animate-spin" aria-hidden="true" />
                ) : null}
                Use in chat
              </Button>
            </>
          ) : null}
          {model.kind === "embedding" && onChooseEmbedding ? (
            <Button
              type="button"
              size="sm"
              variant={usedForEmbeddings ? "default" : "outline"}
              className={usedForEmbeddings ? undefined : "font-medium text-foreground"}
              disabled={busy !== null}
              data-testid="model-library-use-for-embeddings"
              aria-pressed={usedForEmbeddings}
              onClick={() =>
                void run("embedding", () => onChooseEmbedding(usedForEmbeddings ? null : model.id))
              }
            >
              {busy === "embedding" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
              {usedForEmbeddings ? "Stop using for embeddings" : "Use for embeddings"}
            </Button>
          ) : null}
          {model.kind === "image" && onChooseImage ? (
            <Button
              type="button"
              size="sm"
              variant={usedForImages ? "default" : "outline"}
              className={usedForImages ? undefined : "font-medium text-foreground"}
              disabled={busy !== null}
              data-testid="model-library-use-for-images"
              aria-pressed={usedForImages}
              onClick={() =>
                void run("image", () => onChooseImage(usedForImages ? null : model.id))
              }
            >
              {busy === "image" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
              {usedForImages ? "Stop using for images" : "Use for images"}
            </Button>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost-muted"
                aria-label={`More actions for ${displayName}`}
                title="More actions"
                data-testid="model-library-row-more"
              >
                <EllipsisIcon aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem onSelect={() => setActiveDialog("signature")}>
                <ShieldCheckIcon aria-hidden="true" />
                Signature
              </DropdownMenuItem>
              <DropdownMenuItem
                data-testid="model-library-row-lineage"
                onSelect={() => setActiveDialog("lineage")}
              >
                <GitBranchIcon aria-hidden="true" />
                Lineage &amp; card
              </DropdownMenuItem>
              {model.kind === "chat" ? (
                <DropdownMenuItem onSelect={() => setActiveDialog("chatTemplate")}>
                  <FileCode2Icon aria-hidden="true" />
                  Edit chat template
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => onReveal(model.path)}>
                <FolderOpenIcon aria-hidden="true" />
                Show in Finder
              </DropdownMenuItem>
              {ownerApp ? (
                <DropdownMenuItem
                  disabled={busy !== null}
                  onSelect={() =>
                    void run("open", () =>
                      providerSettingsService.openLocalRuntimeApp(ownerApp.templateId),
                    )
                  }
                >
                  <ExternalLinkIcon aria-hidden="true" />
                  Open {ownerApp.name}
                </DropdownMenuItem>
              ) : null}
              {actions.canDelete ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={busy !== null || loaded}
                    className="text-destructive focus:text-destructive"
                    data-testid="model-library-delete"
                    title={loaded ? "Unload it before deleting it" : "Delete from Orvlet's models folder"}
                    onSelect={() => void remove()}
                  >
                    <Trash2Icon aria-hidden="true" />
                    Delete model
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {activeDialog === "signature" ? (
        <ModelSignatureDialog
          model={model.id}
          onClose={() => setActiveDialog(null)}
          onChanged={onRefresh}
        />
      ) : null}
      {activeDialog === "lineage" ? (
        <ModelLineageDialog
          model={model.id}
          onClose={() => setActiveDialog(null)}
          onChanged={onRefresh}
        />
      ) : null}
      {activeDialog === "chatTemplate" ? (
        <ChatTemplateEditor
          model={model}
          onClose={() => setActiveDialog(null)}
          onChanged={onRefresh}
        />
      ) : null}
      <div className="min-w-0 space-y-1">
        {showChatEstimateRow ? (
          <>
            <span className="sr-only" data-testid="model-library-kind">{modelKindLabel(model.kind)}</span>
            {!licenseAlert ? <span className="sr-only">{licenseChip}</span> : null}
          </>
        ) : (
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-ui-xs tabular-nums text-foreground-subtle">
            {model.kind !== "chat" ? (
              <>
                <span data-testid="model-library-kind">{modelKindLabel(model.kind)}</span>
                <span aria-hidden="true">·</span>
              </>
            ) : (
              <span className="sr-only" data-testid="model-library-kind">{modelKindLabel(model.kind)}</span>
            )}
            {coreSpecs}
            <span aria-hidden="true">·</span>
            {licenseChip}
            <AccelerationBadges model={model} />
          </div>
        )}
        <LinkedPapersLine links={researchLinks} targetKind="model" targetId={model.id} />
        {showChatEstimateRow ? (
          <ModelEstimateRow
            fit={evaluated.fitInput}
            headroomModel={model}
            scores={evaluated.scores}
            highlightAxis={highlightAxis}
            specSummary={
              <>
                {coreSpecs}
                {licenseAlert ? (
                  <>
                    <span aria-hidden="true">·</span>
                    {licenseChip}
                  </>
                ) : null}
              </>
            }
            extraDetails={
              <div className="space-y-1.5">
                <p className="flex flex-wrap items-center gap-1.5 text-ui-sm text-foreground-subtle" title={actions.removalHint ?? undefined}>
                  <span className="text-foreground-subtlest">Source:</span>
                  <span className="inline-flex items-center gap-1 text-foreground">
                    <ProviderMark label={sourceLabel(model.source)} className="size-3.5" />
                    {sourceLabel(model.source)}
                  </span>
                  {disambiguatingOrigin ? (
                    <span className="font-mono text-ui-xs text-foreground-subtle" title={model.path || model.id}>
                      · {disambiguatingOrigin}
                    </span>
                  ) : null}
                </p>
                <p className="flex flex-wrap items-center gap-1.5 text-ui-sm text-foreground-subtle">
                  <span className="text-foreground-subtlest">License:</span>
                  <span className="text-foreground">{licenseLabel(license)}</span>
                  <AccelerationBadges model={model} />
                </p>
                {caps.length > 0 || modelAnswersDecisions(model.kind) ? (
                  <p className="flex flex-wrap items-center gap-1.5 text-ui-sm text-foreground-subtle">
                    <span className="text-foreground-subtlest">Capabilities:</span>
                    {caps.length > 0 ? <span className="text-foreground">{caps.join(", ")}</span> : null}
                    {modelAnswersDecisions(model.kind) ? (
                      <span
                        className="rounded-md bg-surface px-1.5 py-0.5 text-ui-xs font-medium text-foreground-subtle"
                        title={DECISION_BADGE_TITLE}
                        data-testid="model-library-row-decisions"
                      >
                        Typed decisions
                      </span>
                    ) : null}
                  </p>
                ) : null}
                {model.accelerationComponents?.length ? (
                  <AccelerationComponentInfo model={model} hideDuplicateLicense />
                ) : null}
              </div>
            }
          />
        ) : (
          <>
            <AccelerationComponentInfo model={model} hideDuplicateLicense />
            {model.kind !== "chat" ? (
              <p className="text-ui-xs text-foreground-subtle">
                {nonChatModelNote(model, { usedForEmbeddings, usedForImages })}
              </p>
            ) : null}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1">
                <ModelFiveAxisStrip
                  fit={evaluated.fitInput}
                  estimate={evaluated.estimate}
                  model={model}
                  scores={evaluated.scores}
                  highlightAxis={highlightAxis}
                  mode="headline"
                  showMemorySummary={false}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="ghost-muted"
                  className="ml-auto h-6 shrink-0 gap-1 px-1 text-ui-xs font-normal text-foreground-subtle hover:text-foreground"
                  aria-expanded={nonChatDetailsOpen}
                  onClick={() => setNonChatDetailsOpen((value) => !value)}
                  data-testid="model-details-toggle"
                >
                  <ChevronRightIcon
                    className={`size-3.5 transition-transform ${nonChatDetailsOpen ? "rotate-90" : ""}`}
                    aria-hidden="true"
                  />
                  Details
                </Button>
              </div>
              {nonChatDetailsOpen ? (
                <div className="space-y-2 rounded-lg border border-border px-3 py-2" data-testid="model-details-panel">
                  <div className="space-y-1">
                    <p className="text-ui-sm font-medium text-foreground-subtle">Applicable rating axes (0–100)</p>
                    <ModelFiveAxisStrip
                      fit={evaluated.fitInput}
                      estimate={evaluated.estimate}
                      model={model}
                      scores={evaluated.scores}
                      highlightAxis={highlightAxis}
                      mode="full"
                      showMemorySummary={false}
                    />
                  </div>
                  <div className="space-y-1 border-t border-border pt-2">
                    <p className="flex flex-wrap items-center gap-1.5 text-ui-sm text-foreground-subtle" title={actions.removalHint ?? undefined}>
                      <span className="text-foreground-subtlest">Source:</span>
                      <span className="inline-flex items-center gap-1 text-foreground">
                        <ProviderMark label={sourceLabel(model.source)} className="size-3.5" />
                        {sourceLabel(model.source)}
                      </span>
                      {disambiguatingOrigin ? (
                        <span className="font-mono text-ui-xs text-foreground-subtle" title={model.path || model.id}>
                          · {disambiguatingOrigin}
                        </span>
                      ) : null}
                    </p>
                    <p className="flex flex-wrap items-center gap-1.5 text-ui-sm text-foreground-subtle">
                      <span className="text-foreground-subtlest">License:</span>
                      <span className="text-foreground">{licenseLabel(license)}</span>
                    </p>
                  </div>
                </div>
              ) : null}
            </div>
          </>
        )}
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      </div>
    </div>
  );
}
