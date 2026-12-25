/**
 * Settings > Local models: the runtimes serving models on this Mac and what they hold.
 *
 * Opening the section (and each Refresh) probes the default loopback ports of the local runtimes
 * Orvlet knows, plus the base URLs of saved local providers; so does a state change of the Ollama
 * server Orvlet started (specs/ollama-server-limits-row-626.md). Downloading, loading, unloading and
 * deleting models are separate explicit clicks, offered where the runtime's API supports them
 * (Ollama, mlx-serve, LM Studio, a llama.cpp router). Nothing here runs at startup or on a timer.
 */
import { Empty } from "@/components/ui/empty.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CloudIcon, CpuIcon, DownloadIcon, Loader2Icon, RefreshCwIcon } from "lucide-react";
import type {
  DiscoveredModel,
  DiscoveredRuntimeKind,
  LocalModelPullState,
  LocalRuntimeApp,
  LocalRuntimeStatus,
} from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useModelProviders } from "@/hooks/useModelProviders.js";
import { ServiceProvider, useServices } from "@/hooks/useServices.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  composerHandoffWorkspaceKey,
  requestComposerModelHandoff,
} from "@/lib/composerModelHandoff.js";
import { logger } from "@/logger.js";
import { ProviderModelDiscoveryDialog } from "@/settings/model-provider-section/ProviderModelDiscoveryDialog.js";
import { SettingsPageHeaderActions } from "@/settings/SettingsPageHeaderActions.js";
import { LocalModelsStartHints } from "./local-models/LocalModelsStartHints.js";
import { LocalRuntimeCard } from "./local-models/LocalRuntimeCard.js";
import { OrvletEngineCard } from "./local-models/OrvletEngineCard.js";
import { SpeedQualityFrontier } from "./local-models/SpeedQualityFrontier.js";
import { KeepEngineRunningGroup } from "./local-models/KeepEngineRunningGroup.js";
import { MemoryLeaseBrokerGroup } from "./local-models/MemoryLeaseBrokerGroup.js";
import { ManagedEnginesGroup } from "./local-models/ManagedEnginesGroup.js";
import { useManagedEngines } from "./local-models/useManagedEngines.js";
import { AccelerationComponentsGroup } from "./local-models/AccelerationComponentsGroup.js";
import { useAccelerationComponents } from "./local-models/useAccelerationComponents.js";
import { OllamaServerLimitsDialogHost } from "./local-models/OllamaManagedServerControls.js";
import { useOllamaManagedServer, useOllamaServerSettledChange } from "./local-models/useOllamaManagedServer.js";
import { ORVLET_ENGINE_TEMPLATE_ID } from "@orvlet/shared";
import {
  describe,
  detectedRuntimeProviderName,
  isLocalUrl,
  openProvider,
  RUNTIME_START_HINTS,
  sameServer,
} from "./local-models/localModelsShared.js";

/**
 * Where the page's links lead (specs/settings-structure.md, "Local models"): Model library, Engine,
 * or Model providers to add a cloud provider.
 */
export type LocalModelsTargetView = "library" | "engine" | "providers";

type ScanState =
  | { readonly status: "scanning"; readonly runtimes?: readonly LocalRuntimeStatus[] }
  | { readonly status: "done"; readonly runtimes: readonly LocalRuntimeStatus[] }
  | { readonly status: "failed"; readonly message: string };

export function LocalModelsSection(
  props: {
    workspacePath?: string | null;
    workspaceIdentity?: string | null;
    onReturnToChat?: () => void;
    onOpenModelView?: (view: LocalModelsTargetView) => void;
    isNativeMacShell?: boolean;
  } = {},
) {
  // Local runtimes live on this Mac, so the section always talks to the local Host, even when the
  // active workspace is remote.
  const localHostServices = useBaseWorkspaceServices();
  return (
    <ServiceProvider services={localHostServices}>
      <LocalModelsContent
        workspacePath={props.workspacePath ?? null}
        workspaceIdentity={props.workspaceIdentity ?? null}
        onReturnToChat={props.onReturnToChat}
        onOpenModelView={props.onOpenModelView}
        isNativeMacShell={props.isNativeMacShell ?? false}
      />
    </ServiceProvider>
  );
}

function LocalModelsContent({
  workspacePath,
  workspaceIdentity,
  onReturnToChat,
  onOpenModelView,
  isNativeMacShell,
}: {
  workspacePath: string | null;
  workspaceIdentity: string | null;
  onReturnToChat?: () => void;
  onOpenModelView?: (view: LocalModelsTargetView) => void;
  isNativeMacShell: boolean;
}) {
  const { providerSettingsService } = useServices();
  const { locale, intl } = useOrvletIntl();
  const providers = useModelProviders({ workspacePath: "" });
  const [scan, setScan] = useState<ScanState>({ status: "scanning" });
  const [pulls, setPulls] = useState<ReadonlyMap<string, LocalModelPullState>>(new Map());
  const [discoveryTarget, setDiscoveryTarget] = useState<{ providerId: string; name: string } | null>(null);
  const [creatingFor, setCreatingFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [apps, setApps] = useState<readonly LocalRuntimeApp[]>([]);
  // This Mac's physical memory for the "Fits this Mac" badges (read by the Host, no network).
  const [memoryTotalBytes, setMemoryTotalBytes] = useState<number | undefined>(undefined);
  const scanRef = useRef(0);
  // The Ollama server Orvlet starts with chosen limits; Main owns it (specs/ollama-server-limits-row-626.md).
  const ollamaServer = useOllamaManagedServer();
  const refreshOllamaServer = ollamaServer?.refresh;
  // Engines Orvlet installs from pinned revisions; Main owns them (specs/managed-engine-installs-row-1631.md).
  const managedEngines = useManagedEngines();
  const refreshManagedEngines = managedEngines?.refresh;
  // Model acceleration components (specs/acceleration-component-provenance-row3250.md); Main owns them.
  const accelerationComponents = useAccelerationComponents();
  const refreshAccelerationComponents = accelerationComponents?.refresh;
  // Bumped by Refresh and after adding models, so the engine card reads Main's state again.
  const [engineRefreshKey, setEngineRefreshKey] = useState(0);

  // Orvlet Engine providers have no fixed address (their requests follow the running engine), so
  // they are shown on the engine's card and never probed.
  const engineProviders = useMemo(
    () => providers.modelProviders.filter((provider) => provider.templateId === ORVLET_ENGINE_TEMPLATE_ID),
    [providers.modelProviders],
  );
  const localProviders = useMemo(
    () =>
      providers.modelProviders.filter(
        (provider) =>
          provider.templateId !== ORVLET_ENGINE_TEMPLATE_ID && isLocalUrl(provider.config.api?.baseUrl),
      ),
    [providers.modelProviders],
  );
  const providerBaseUrlsKey = localProviders
    .map((provider) => provider.config.api?.baseUrl ?? "")
    .sort()
    .join("\n");

  const refresh = useCallback(async () => {
    const request = ++scanRef.current;
    setEngineRefreshKey((key) => key + 1);
    // Main's state only (an executable check and the login-shell environment, no network): a newly
    // installed ollama or edited OLLAMA_* variables show up.
    refreshOllamaServer?.();
    refreshManagedEngines?.();
    refreshAccelerationComponents?.();
    setScan((previous) => ({
      status: "scanning",
      ...(previous.status === "done" ? { runtimes: previous.runtimes } : {}),
    }));
    // Installed runtime apps are looked up with each scan so "Open <app>" appears only for apps
    // that are actually installed (a local file check; nothing is started).
    void providerSettingsService
      .listLocalRuntimeApps()
      .then((installed) => {
        if (request === scanRef.current) setApps(installed);
      })
      .catch((appsError: unknown) => {
        logger.warn("[LocalModelsSection] Looking for runtime apps failed", appsError);
        if (request === scanRef.current) setApps([]);
      });
    try {
      const extra = providerBaseUrlsKey ? providerBaseUrlsKey.split("\n").filter(Boolean) : [];
      const runtimes = await providerSettingsService.listLocalRuntimes(extra);
      if (request === scanRef.current) setScan({ status: "done", runtimes });
    } catch (scanError) {
      logger.error("[LocalModelsSection] Listing local runtimes failed", scanError);
      if (request === scanRef.current) setScan({ status: "failed", message: describe(scanError) });
    }
  }, [providerSettingsService, providerBaseUrlsKey, refreshOllamaServer, refreshManagedEngines, refreshAccelerationComponents]);

  // Opening this page is the request to look; it probes loopback ports only.
  useEffect(() => {
    void refresh();
  }, [refresh]);
  // Look again when Orvlet's Ollama server starts, stops, fails or exits (in any window), so no
  // card shows a server that is gone and the failure appears under Not running without Refresh.
  useOllamaServerSettledChange(ollamaServer, () => void refresh());
  // The same for a managed engine Orvlet started or stopped (it serves on a detected port).
  useOllamaServerSettledChange(managedEngines, () => void refresh());
  useEffect(() => {
    let disposed = false;
    void providerSettingsService
      .getLocalMachineMemory()
      .then((memory) => {
        if (!disposed) setMemoryTotalBytes(memory.totalBytes);
      })
      .catch((memoryError: unknown) => logger.warn("[LocalModelsSection] Reading this Mac's memory failed", memoryError));
    return () => {
      disposed = true;
    };
  }, [providerSettingsService]);
  useEffect(
    () => () => {
      scanRef.current += 1;
    },
    [],
  );

  useEffect(() => {
    let disposed = false;
    const subscription = providerSettingsService.onDidChangeLocalModelPull((state) => {
      setPulls((previous) => new Map(previous).set(state.pullId, state));
      if (state.state === "succeeded") void refresh();
    });
    void providerSettingsService
      .listLocalModelPulls()
      .then((existing) => {
        if (disposed) return;
        setPulls((previous) => {
          const next = new Map(previous);
          for (const state of existing) if (!next.has(state.pullId)) next.set(state.pullId, state);
          return next;
        });
      })
      .catch((pullsError: unknown) => logger.warn("[LocalModelsSection] Reading downloads failed", pullsError));
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [providerSettingsService, refresh]);

  const addAsProvider = async (runtime: LocalRuntimeStatus) => {
    setCreatingFor(runtime.baseUrl);
    setError(null);
    try {
      const templateBaseUrl = providers.providerTemplates.find(
        (template) => template.templateId === runtime.templateId,
      )?.config.api?.baseUrl;
      const providerName = detectedRuntimeProviderName(runtime, templateBaseUrl);
      const created = await providers.createPersonalProvider({
        templateId: runtime.templateId,
        ...(providerName ? { providerName } : {}),
        locale,
      });
      if (templateBaseUrl !== runtime.baseUrl) {
        await providers.setProviderBaseUrl(created.providerId, runtime.baseUrl);
      }
      if (!runtime.requiresApiKey) setDiscoveryTarget({ providerId: created.providerId, name: runtime.name });
      else openProvider(created.providerId);
    } catch (createError) {
      logger.error("[LocalModelsSection] Adding provider failed", createError);
      setError(`Could not add ${runtime.name} as a provider: ${describe(createError)}`);
    } finally {
      setCreatingFor(null);
    }
  };

  const addEngineAsProvider = async () => {
    setCreatingFor(ORVLET_ENGINE_TEMPLATE_ID);
    setError(null);
    try {
      const created = await providers.createPersonalProvider({ templateId: ORVLET_ENGINE_TEMPLATE_ID, locale });
      setDiscoveryTarget({ providerId: created.providerId, name: "Orvlet Engine" });
    } catch (createError) {
      logger.error("[LocalModelsSection] Adding the Orvlet Engine provider failed", createError);
      setError(`Could not add the Orvlet Engine as a provider: ${describe(createError)}`);
    } finally {
      setCreatingFor(null);
    }
  };

  const handleUseInChat = useCallback(
    (providerId: string, modelId: string, label: string) => {
      const workspaceKey = composerHandoffWorkspaceKey(workspacePath, workspaceIdentity);
      if (workspaceKey && onReturnToChat) {
        requestComposerModelHandoff({ workspaceKey, providerId, modelId, label });
        onReturnToChat();
      } else {
        toast(`Ready for chat: ${label}. Open a workspace to use it.`, {
          dedupeKey: "local-model-use-in-chat",
        });
      }
    },
    [onReturnToChat, workspaceIdentity, workspacePath],
  );

  const runtimes = scan.status === "failed" ? [] : (scan.runtimes ?? []);
  const scanning = scan.status === "scanning";
  const missing = RUNTIME_START_HINTS.filter(
    (hint) => !runtimes.some((runtime) => sameServer(runtime.baseUrl, hint.baseUrl)),
  );

  return (
    <div className="min-w-0 space-y-4" data-testid="local-models-section">
      <div className="-mt-5 flex flex-wrap items-start justify-between gap-4">
        <p className="max-w-[38rem] text-ui-base leading-6 text-foreground-subtle">
          Model servers on this Mac. Orvlet checks their default ports when you open this page or press
          Refresh, and downloads or loads only when you ask.
        </p>
        <SettingsPageHeaderActions>
          {onOpenModelView ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="local-models-get-model"
                onClick={() => onOpenModelView("library")}
              >
                <DownloadIcon data-icon="inline-start" aria-hidden="true" />
                {intl.formatMessage({ id: "settingsTrust.localModels.getModel" })}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="local-models-add-cloud-provider"
                onClick={() => onOpenModelView("providers")}
              >
                <CloudIcon data-icon="inline-start" aria-hidden="true" />
                {intl.formatMessage({ id: "settingsTrust.localModels.addCloudProvider" })}
              </Button>
            </>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={scanning}
            data-testid="local-models-refresh"
            onClick={() => void refresh()}
          >
            {scanning ? (
              <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
            )}
            Refresh
          </Button>
        </SettingsPageHeaderActions>
      </div>

      {error ? (
        <p role="alert" className="text-ui-base text-destructive">
          {error}
        </p>
      ) : null}

      <OrvletEngineCard
        refreshKey={engineRefreshKey}
        providers={engineProviders}
        creating={creatingFor === ORVLET_ENGINE_TEMPLATE_ID}
        onAddAsProvider={() => void addEngineAsProvider()}
        onUseInChat={handleUseInChat}
        onError={setError}
        showFrontier={false}
        isNativeMacShell={isNativeMacShell}
        {...(memoryTotalBytes !== undefined ? { memoryTotalBytes } : {})}
      />
      <KeepEngineRunningGroup />

      {scan.status === "failed" ? (
        <p role="alert" className="text-ui-base text-destructive">
          Could not check local runtimes: {scan.message}
        </p>
      ) : null}

      {scanning && runtimes.length === 0 ? (
        <p role="status" className="text-ui-base text-foreground-subtle">
          Looking for local runtimes…
        </p>
      ) : null}

      {runtimes.map((runtime) => (
        <LocalRuntimeCard
          key={runtime.baseUrl}
          runtime={runtime}
          disambiguateRuntimeTestId={runtimes.filter((entry) => entry.runtime === runtime.runtime).length > 1}
          disambiguateTemplateTestId={runtimes.filter((entry) => entry.templateId === runtime.templateId).length > 1}
          providers={localProviders.filter((provider) => sameServer(provider.config.api?.baseUrl, runtime.baseUrl))}
          pulls={[...pulls.values()].filter((pull) => pull.baseUrl === runtime.baseUrl)}
          creating={creatingFor === runtime.baseUrl}
          onAddAsProvider={() => void addAsProvider(runtime)}
          onSetModelEnabled={async (providerId, modelId, enabled) => {
            await providers.setPersonalModelEnabled(providerId, modelId, enabled);
          }}
          onUseInChat={handleUseInChat}
          onChanged={() => void refresh()}
          app={apps.find((app) => app.templateId === runtime.templateId)}
          onError={setError}
          {...(memoryTotalBytes !== undefined ? { memoryTotalBytes } : {})}
          ollamaServer={ollamaServer}
        />
      ))}

      {scan.status === "done" && runtimes.length === 0 ? (
        <Empty
          icon={<CpuIcon aria-hidden="true" />}
          title="No local model server is running"
          description={intl.formatMessage({ id: "settingsTrust.localModels.emptyDescription" })}
          className="py-4"
        />
      ) : null}

      {scan.status !== "scanning" || runtimes.length > 0 ? (
        <LocalModelsStartHints
          hints={missing}
          apps={apps}
          onError={setError}
          ollamaServer={ollamaServer}
          managedEngines={managedEngines}
          hideHeader={scan.status === "done" && runtimes.length === 0}
        />
      ) : null}
      {/* specs/speed-quality-frontier-row-2926.md: placed after live local runtime status so detected servers stay first. */}
      <SpeedQualityFrontier />
      {ollamaServer ? <OllamaServerLimitsDialogHost controller={ollamaServer} /> : null}
      <ManagedEnginesGroup controller={managedEngines} />
      <AccelerationComponentsGroup controller={accelerationComponents} onOpenModelView={onOpenModelView} />
      <MemoryLeaseBrokerGroup runtimes={runtimes} />

      {discoveryTarget ? (
        <ProviderModelDiscoveryDialog
          providerId={discoveryTarget.providerId}
          providerName={discoveryTarget.name}
          open
          onOpenChange={(open) => {
            if (!open) {
              setDiscoveryTarget(null);
              setEngineRefreshKey((key) => key + 1);
            }
          }}
          onAddModels={async (runtime: DiscoveredRuntimeKind, models: readonly DiscoveredModel[]) => {
            await providers.addDiscoveredModels(discoveryTarget.providerId, runtime, models);
          }}
        />
      ) : null}
    </div>
  );
}
