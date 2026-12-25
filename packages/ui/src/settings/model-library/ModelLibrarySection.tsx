/* eslint-disable max-lines -- The model library owns fourteen views plus the shared folder and vault controls; splitting the container would scatter their state. */
/**
 * Settings → Model library (specs/orvlet-engine.md, "Model library, Browse and Downloads"): the
 * models on this Mac, Hugging Face search and the Orvlet Engine's downloads.
 *
 * The engine does the work (discovery, search, downloads); this page only shows it. Opening the
 * page starts the engine, which loads no model and makes no network request by starting. Browse
 * reaches Hugging Face only when the user presses Search or opens a model's details.
 */
import { OptionalEngineNotice, formatEngineUnavailableText, isEngineMissingFromBuild, useOptionalEngineNotice } from "@/settings/OptionalEngineNotice.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderOpenIcon, RefreshCwIcon } from "lucide-react";
import {
  findMissingLibraryFolderRegistrations,
  isOrvletEngineDownloadActive,
  ORVLET_ENGINE_TEMPLATE_ID,
  readEngineImageOptions,
  type OrvletEngineDownload,
  type OrvletEngineModel,
  type OrvletEngineSupervisorState,
} from "@orvlet/shared";
import type { LocalRuntimeApp } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { ServiceProvider, useServices } from "@/hooks/useServices.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsPageHeaderActions } from "@/settings/SettingsPageHeaderActions.js";
import { ReopenModelSetupCard } from "./ReopenModelSetupCard.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { BrowseTab } from "./BrowseTab.js";
import { DownloadsTab } from "./DownloadsTab.js";
import { EngineMonitorTab } from "./EngineMonitorTab.js";
import { ImagesTab } from "./ImagesTab.js";
import { Scenes3dTab } from "./Scenes3dTab.js";
import { ImageAnalysisTab } from "./ImageAnalysisTab.js";
import { RelevanceTab } from "./RelevanceTab.js";
import { TextAnalysisTab } from "./TextAnalysisTab.js";
import { SpecialistsTab } from "./SpecialistsTab.js";
import { LibraryTab } from "./LibraryTab.js";
import { ModelSignatureAction } from "./ModelSignatureAction.js";
import { ModelLibraryFolders } from "./ModelLibraryFolders.js";
import { EncryptedModelVaults } from "./EncryptedModelVaultsCard.js";
import { TrainTab } from "./TrainTab.js";
import { FamilyHealthTab } from "./FamilyHealthTab.js";
import { ResearchPapersTab } from "./ResearchPapersTab.js";
import { EngineBuildsTab } from "./EngineBuildsTab.js";
import { DEFAULT_ESTIMATE_CONTEXT, type EstimateContext } from "./modelLibraryShared.js";
import type { MachineHardwareFacts } from "./compatibilityRankingShared.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import {
  groupForModelLibraryTab,
  MODEL_LIBRARY_GROUP_TABS,
  onModelLibraryTabRequest,
  requestModelLibraryTab,
  sectionForModelLibraryTab,
  takeModelLibraryTabRequest,
  type ModelLibraryGroup,
  type ModelLibraryTabId,
} from "./modelLibraryTabRequest.js";

type TabId = ModelLibraryTabId;

const GROUP_COPY: Record<ModelLibraryGroup, { ariaLabel: string; description: string }> = {
  library: {
    ariaLabel: "Model library",
    description:
      "Models on this Mac: Orvlet's folder, the Hugging Face cache, LM Studio and Ollama. Downloads are verified first. Browse searches only when you do.",
  },
  engine: {
    ariaLabel: "Engine",
    description:
      "Inspect the local Orvlet Engine, manage builds, and check model-family health.",
  },
  media: {
    ariaLabel: "Media & analysis",
    description:
      "Generate images and 3D scenes locally, and configure on-device image and text analysis models.",
  },
  lab: {
    ariaLabel: "Training & lab",
    description:
      "Fine-tune adapters on this Mac, manage specialist models, track research papers, and tune retrieval relevance.",
  },
};

export function ModelLibrarySection(
  props: {
    group?: ModelLibraryGroup;
    workspacePath?: string | null;
    workspaceIdentity?: string | null;
    onReturnToChat?: () => void;
    isNativeMacShell?: boolean;
  } = {},
) {
  // Models live on this Mac, so the section always talks to the local Host.
  const localHostServices = useBaseWorkspaceServices();
  return (
    <ServiceProvider services={localHostServices}>
      <ModelLibraryContent
        group={props.group ?? "library"}
        workspacePath={props.workspacePath ?? null}
        workspaceIdentity={props.workspaceIdentity ?? null}
        onReturnToChat={props.onReturnToChat}
        isNativeMacShell={props.isNativeMacShell ?? false}
      />
    </ServiceProvider>
  );
}

function ModelLibraryContent({
  group,
  workspacePath,
  workspaceIdentity,
  onReturnToChat,
  isNativeMacShell,
}: {
  group: ModelLibraryGroup;
  workspacePath: string | null;
  workspaceIdentity: string | null;
  onReturnToChat?: () => void;
  isNativeMacShell: boolean;
}) {
  const { providerSettingsService } = useServices();
  const platform = usePlatform();
  const { settings, update } = useSettings();
  const groupTabs = MODEL_LIBRARY_GROUP_TABS[group];
  const defaultTab = groupTabs[0]!;
  // Callers outside the page (Engine Monitor…, Studio Train…) may ask for a tab before or while mounted.
  const [tab, setTab] = useState<TabId>(defaultTab);
  useEffect(() => {
    const requested = takeModelLibraryTabRequest(group);
    setTab((current) => requested ?? (groupForModelLibraryTab(current) === group ? current : defaultTab));
  }, [group, defaultTab]);
  useEffect(
    () =>
      onModelLibraryTabRequest((requested) => {
        if (groupForModelLibraryTab(requested) !== group) return;
        takeModelLibraryTabRequest(group);
        setTab(requested);
      }),
    [group],
  );
  const navigateToTab = useCallback(
    (target: TabId) => {
      if (groupForModelLibraryTab(target) === group) {
        setTab(target);
        return;
      }
      requestModelLibraryTab(target);
      setPendingSettingsSectionIntent(sectionForModelLibraryTab(target));
    },
    [group],
  );
  const [engine, setEngine] = useState<OrvletEngineSupervisorState | undefined>(undefined);
  const [models, setModels] = useState<readonly OrvletEngineModel[] | null>(null);
  const [downloads, setDownloads] = useState<readonly OrvletEngineDownload[]>([]);
  const [memoryTotalBytes, setMemoryTotalBytes] = useState<number | undefined>(undefined);
  const [freeDiskBytes, setFreeDiskBytes] = useState<number | undefined>(undefined);
  const [logicalCoreCount, setLogicalCoreCount] = useState<number | undefined>(undefined);
  const [hardware, setHardware] = useState<MachineHardwareFacts | undefined>(undefined);
  const [apps, setApps] = useState<readonly LocalRuntimeApp[]>([]);
  const [savedEngineModelIds, setSavedEngineModelIds] = useState<readonly string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [estimateContext, setEstimateContext] = useState<EstimateContext>(DEFAULT_ESTIMATE_CONTEXT);
  const [engineRefreshNonce, setEngineRefreshNonce] = useState(0);
  // Completed downloads seen so far; null until the first read (which triggers no refresh).
  const completedRef = useRef<Set<string> | null>(null);
  const refreshRevision = useRef(0);

  const refreshLibrary = useCallback(async () => {
    const revision = ++refreshRevision.current;
    setScanning(true);
    // Read engine status immediately so Library folders and Models folder never flash a false
    // "Engine stopped" banner while the model scan runs.
    const initialStatePromise = providerSettingsService
      .getOrvletEngineState()
      .then((state) => {
        if (revision === refreshRevision.current) setEngine(state);
        return state;
      })
      .catch(() => undefined);
    try {
      const listed = await providerSettingsService.listOrvletEngineModels(true);
      const state = await providerSettingsService.getOrvletEngineState().catch(() => initialStatePromise);
      if (revision !== refreshRevision.current) return true;
      setModels(listed);
      if (state) setEngine(state);
      setError(null);
      return true;
    } catch (libraryError) {
      if (revision !== refreshRevision.current) return true;
      logger.warn("[ModelLibrary] Listing models failed", libraryError);
      setError(describe(libraryError));
      setModels((previous) => previous ?? []);
      const state = await providerSettingsService.getOrvletEngineState().catch(() => initialStatePromise);
      if (revision === refreshRevision.current && state) setEngine(state);
      return false;
    } finally {
      if (revision === refreshRevision.current) setScanning(false);
    }
  }, [providerSettingsService]);

  const refreshDownloads = useCallback(async () => {
    try {
      const listed = await providerSettingsService.listOrvletEngineDownloads();
      setDownloads(listed);
      // A download that just finished installs a model: list the Library again.
      const finished = listed
        .filter((download) => download.phase === "completed")
        .map((download) => download.id);
      const known = completedRef.current;
      completedRef.current = new Set(finished);
      if (known && finished.some((id) => !known.has(id))) void refreshLibrary();
    } catch (downloadsError) {
      logger.warn("[ModelLibrary] Reading downloads failed", downloadsError);
    }
  }, [providerSettingsService, refreshLibrary]);

  useEffect(() => {
    void refreshLibrary().then(() => refreshDownloads());
    let disposed = false;
    void providerSettingsService
      .getLocalMachineMemory()
      .then((memory) => {
        if (!disposed) {
          setMemoryTotalBytes(memory.totalBytes);
          setFreeDiskBytes(memory.freeDiskBytes);
          setLogicalCoreCount(memory.logicalCoreCount);
          setHardware({ platform: memory.platform, architecture: memory.architecture, chipName: memory.chipName });
        }
      })
      .catch((memoryError: unknown) =>
        logger.warn("[ModelLibrary] Reading this Mac's memory failed", memoryError),
      );
    void providerSettingsService
      .listLocalRuntimeApps()
      .then((installed) => {
        if (!disposed) setApps(installed);
      })
      .catch((appsError: unknown) =>
        logger.warn("[ModelLibrary] Looking for runtime apps failed", appsError),
      );
    void providerSettingsService
      .getView()
      .then((view) => {
        if (disposed) return;
        const ids = view.providers
          .filter((provider) => provider.templateId === ORVLET_ENGINE_TEMPLATE_ID)
          .flatMap((provider) => provider.models.map((model) => model.modelId));
        setSavedEngineModelIds(ids);
      })
      .catch((viewError: unknown) =>
        logger.warn("[ModelLibrary] Reading saved provider models failed", viewError),
      );
    return () => {
      disposed = true;
    };
  }, [providerSettingsService, refreshLibrary, refreshDownloads]);

  // While a download moves, read the list once a second (the engine keeps it; nothing is fetched).
  const anyActive = downloads.some(isOrvletEngineDownloadActive);
  useEffect(() => {
    if (!anyActive) return;
    const timer = setInterval(() => void refreshDownloads(), 1_000);
    return () => clearInterval(timer);
  }, [anyActive, refreshDownloads]);

  const modelsDirectory = engine?.status?.modelsDirectory ?? undefined;
  const chooseFolder = async () => {
    const chosen = await platform.selectDirectory();
    if (!chosen) return;
    await update({ orvletModelsDirectory: chosen });
    await refreshLibrary();
  };
  const resetFolder = async () => {
    await update({ orvletModelsDirectory: "" });
    await refreshLibrary();
  };
  const reveal = async (path: string) => {
    const result = await platform.openInFileManager(path);
    if (!result.success)
      setError(`Could not show ${path} in Finder: ${result.error ?? "unknown error"}`);
  };

  const activeCount = downloads.filter(isOrvletEngineDownloadActive).length;
  const engineUnavailable = engine?.process === "unavailable";
  const unavailableText = engine?.detail ?? "The Orvlet Engine is not included in this build.";
  const missingFromBuildNotice = engineUnavailable && tab !== "engine" && isEngineMissingFromBuild(unavailableText);
  const showOptionalNotice = useOptionalEngineNotice("model-library", missingFromBuildNotice);
  const libraryCount = useMemo(() => (models ?? []).length, [models]);
  const missingLibraryFolders = useMemo(
    () =>
      findMissingLibraryFolderRegistrations(
        savedEngineModelIds,
        settings?.orvletModelLibraryFolders ?? [],
      ),
    [savedEngineModelIds, settings?.orvletModelLibraryFolders],
  );

  const groupCopy = GROUP_COPY[group];
  const tabLabel = (id: TabId): string => {
    switch (id) {
      case "library":
        return `Library${models ? ` (${libraryCount})` : ""}`;
      case "browse":
        return "Browse";
      case "downloads":
        return `Downloads${activeCount > 0 ? ` (${activeCount})` : ""}`;
      case "engine":
        return "Monitor";
      case "engine-builds":
        return "Builds";
      case "family-health":
        return "Family health";
      case "images":
        return "Images";
      case "scenes3d":
        return "3D";
      case "image-analysis":
        return "Image analysis";
      case "text-analysis":
        return "Text analysis";
      case "train":
        return "Train";
      case "specialists":
        return "Specialists";
      case "papers":
        return "Papers";
      case "relevance":
        return "Relevance";
    }
  };

  return (
    <div className="min-w-0 space-y-3" data-testid="model-library-section" data-settings-page-index-skip="">
      <div className="-mt-5 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="max-w-[38rem] text-ui-base leading-6 text-foreground-subtle">
            {groupCopy.description}
          </p>
        </div>
        <SettingsPageHeaderActions>
          {tab === "library" ? (
            <ModelSignatureAction variant="ghost" size="sm" onChanged={() => void refreshLibrary()} />
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={tab === "engine" ? false : scanning}
            data-testid="model-library-refresh"
            onClick={() => {
              if (tab === "engine") {
                setEngineRefreshNonce((value) => value + 1);
                return;
              }
              void refreshLibrary();
              void refreshDownloads();
            }}
          >
            <RefreshCwIcon className={tab !== "engine" && scanning ? "animate-spin" : undefined} aria-hidden="true" />
            Refresh
          </Button>
        </SettingsPageHeaderActions>
      </div>

      {/* One notice: an engine that is not in this build reports the same text as the listing error,
          and the Engine tab already explains it, so it is shown once here and not on that tab. */}
      {engineUnavailable && tab !== "engine" ? (
        isEngineMissingFromBuild(unavailableText) ? (
          // The optional-engine warning is shown once per page group: another Models page may already own it.
          showOptionalNotice ? (
            <div data-testid="model-library-unavailable">
              <OptionalEngineNotice
                action={tab !== "engine-builds"}
                onAction={() => navigateToTab("engine-builds")}
              />
            </div>
          ) : null
        ) : (
          <p className="text-ui-sm text-foreground-subtle" data-testid="model-library-unavailable">
            {formatEngineUnavailableText(unavailableText, { isNativeMacShell })}
          </p>
        )
      ) : null}
      {error && !(engineUnavailable && (error.includes(unavailableText) || unavailableText.includes(error))) ? (
        <p role="alert" className="text-ui-base text-destructive" data-testid="model-library-error">
          {formatEngineUnavailableText(error, { isNativeMacShell })}
        </p>
      ) : null}

      <Tabs
        value={tab}
        onValueChange={(value) => setTab(value as TabId)}
        className="min-w-0 gap-3"
      >
        <TabsList
          aria-label={groupCopy.ariaLabel}
          className="w-full max-w-full flex-wrap items-center justify-start gap-1 rounded-none border-b border-border bg-transparent p-0 pb-2.5 group-data-horizontal/tabs:h-auto [&_[role=tab]]:h-7 [&_[role=tab]]:flex-none [&_[role=tab]]:rounded-lg [&_[role=tab]]:border [&_[role=tab]]:border-transparent [&_[role=tab]]:bg-transparent [&_[role=tab]]:px-2.5 [&_[role=tab]]:text-ui-base [&_[role=tab]]:font-normal [&_[role=tab]]:after:hidden [&_[role=tab]]:hover:bg-surface-hover [&_[role=tab]]:hover:text-foreground [&_[role=tab][data-state=active]]:border-input-border [&_[role=tab][data-state=active]]:bg-card-selected [&_[role=tab][data-state=active]]:font-semibold [&_[role=tab][data-state=active]]:text-foreground dark:[&_[role=tab][data-state=active]]:border-input-border dark:[&_[role=tab][data-state=active]]:bg-card-selected"
        >
          {groupTabs.map((tabId) => (
            <TabsTrigger key={tabId} value={tabId} data-testid={`model-library-tab-${tabId}`}>
              {tabLabel(tabId)}
            </TabsTrigger>
          ))}
        </TabsList>
        <div className="min-w-0">
        <TabsContent value="library">
          <LibraryTab
            models={models}
            logicalCoreCount={logicalCoreCount}
            engine={engine}
            memoryTotalBytes={memoryTotalBytes}
            hardware={hardware}
            apps={apps}
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            onReturnToChat={onReturnToChat}
            onEngineChange={setEngine}
            onModelsChange={setModels}
            onRefresh={() => void refreshLibrary()}
            onReveal={(path) => void reveal(path)}
            embeddingModel={settings?.orvletEmbeddingModel?.trim() || undefined}
            onChooseEmbedding={(id) => update({ orvletEmbeddingModel: id ?? "" })}
            imageModel={settings?.orvletImageModel?.trim() || undefined}
            onChooseImage={(id) => update({ orvletImageModel: id ?? "" })}
            estimateContext={estimateContext}
            onEstimateContextChange={setEstimateContext}
            onBrowse={() => navigateToTab("browse")}
          />
        </TabsContent>
        <TabsContent value="browse">
          <BrowseTab
            models={models ?? []}
            downloads={downloads}
            memoryTotalBytes={memoryTotalBytes}
            freeDiskBytes={freeDiskBytes}
            logicalCoreCount={logicalCoreCount}
            engine={engine}
            hardware={hardware}
            estimateContext={estimateContext}
            onEstimateContextChange={setEstimateContext}
            onDownloadStarted={() => {
              void refreshDownloads();
              navigateToTab("downloads");
            }}
          />
        </TabsContent>
        <TabsContent value="downloads">
          <DownloadsTab
            downloads={downloads}
            onChange={setDownloads}
            onRefresh={() => void refreshDownloads()}
            onReveal={(path) => void reveal(path)}
            onBrowse={() => navigateToTab("browse")}
          />
        </TabsContent>
        <TabsContent value="images">
          <ImagesTab
            imageModel={settings?.orvletImageModel?.trim() || undefined}
            imageOptions={readEngineImageOptions((models ?? []).find((model) => model.id === settings?.orvletImageModel?.trim()))}
            controlModels={(models ?? []).filter((model) => model.kind === "image-control")}
            libraryModels={models ?? []}
            onUseModel={(id) => update({ orvletImageModel: id })}
            memoryTotalBytes={memoryTotalBytes}
            onOpenLibrary={() => navigateToTab("library")}
          />
        </TabsContent>
        <TabsContent value="scenes3d">
          <Scenes3dTab />
        </TabsContent>
        <TabsContent value="image-analysis">
          <ImageAnalysisTab
            model={settings?.orvletEmbeddingModel?.trim() || undefined}
            onOpenLibrary={() => navigateToTab("library")}
          />
        </TabsContent>
        <TabsContent value="train">
          <TrainTab
            workspacePath={workspacePath}
            active={tab === "train"}
            models={models ?? []}
            onLibraryChanged={() => void refreshLibrary()}
            onReveal={(path) => void reveal(path)}
          />
        </TabsContent>
        <TabsContent value="family-health"><FamilyHealthTab active={tab === "family-health"} /></TabsContent>
        <TabsContent value="papers">
          <ResearchPapersTab models={models ?? []} onReveal={(path) => void reveal(path)} />
        </TabsContent>
        <TabsContent value="engine-builds">
          <EngineBuildsTab workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} onReveal={(path) => void reveal(path)} />
        </TabsContent>
        <TabsContent value="relevance">
          <RelevanceTab
            model={settings?.orvletRerankModel || undefined}
            onChooseModel={(model) => update({ orvletRerankModel: model })}
          />
        </TabsContent>
        <TabsContent value="engine">
          <EngineMonitorTab
            active={tab === "engine"}
            refreshNonce={engineRefreshNonce}
            onReveal={(path) => void reveal(path)}
          />
        </TabsContent>
        <TabsContent value="specialists">
          <SpecialistsTab workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />
        </TabsContent>
        <TabsContent value="text-analysis">
          <TextAnalysisTab
            model={settings?.orvletBertTaskModel || undefined}
            onChooseModel={(model) => update({ orvletBertTaskModel: model })}
            t5Model={settings?.orvletT5TaskModel || undefined}
            onChooseT5Model={(model) => update({ orvletT5TaskModel: model })}
          />
        </TabsContent>
        </div>
      </Tabs>

      {/* The folders belong to the Library tab, not to every tab. */}
      {tab === "library" ? (
        <>
      <ModelLibraryFolders
        folders={settings?.orvletModelLibraryFolders ?? []}
        status={engine?.status?.libraryFolderStatus ?? []}
        missingFolders={missingLibraryFolders}
        supported={engine?.status?.libraryFolders !== undefined}
        scanning={scanning}
        onChoose={() => platform.selectDirectory()}
        onSave={async (folders) => {
          await update({ orvletModelLibraryFolders: folders });
          if (!(await refreshLibrary()))
            throw new Error(
              "Folders were saved, but the Engine could not apply and scan them. Refresh to retry.",
            );
        }}
        onReveal={reveal}
      />

      <ReopenModelSetupCard />

      <EncryptedModelVaults onLibraryChanged={refreshLibrary} onReveal={reveal} />

      <SettingsGroupCard>
        <SettingsRow
          label="Models folder"
          controlLayout="wide"
          description={
            modelsDirectory ? (
              <span className="break-all font-mono text-ui-sm" data-testid="model-library-folder">
                {modelsDirectory}
              </span>
            ) : (
              <span className="text-ui-sm text-foreground-subtle" data-testid="model-library-folder">
                {scanning ? "Reading Models folder…" : "Shown once the Orvlet Engine is running."}
              </span>
            )
          }
          control={
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => void chooseFolder()}>
                Change…
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => void resetFolder()}>
                Use default
              </Button>
              {modelsDirectory ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label="Show the models folder in Finder"
                  onClick={() => void reveal(modelsDirectory)}
                >
                  <FolderOpenIcon aria-hidden="true" />
                </Button>
              ) : null}
            </div>
          }
        />
      </SettingsGroupCard>
        </>
      ) : null}
    </div>
  );
}
