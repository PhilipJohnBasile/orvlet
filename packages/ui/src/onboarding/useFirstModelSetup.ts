// First-run model download (specs/ui-redesign.md, rows P1-2 and P1-3): reads this Mac's memory locally, recommends a build,
// downloads it through the Orvlet Engine on one click with progress and cancel, and prepares the downloaded model for composer handoff.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { modelTrioEngineModelId, modelTrioFolderName, ORVLET_ENGINE_TEMPLATE_ID } from "@orvlet/shared";
import {
  isOrvletEngineDownloadActive,
  type OrvletEngineDownload,
  type OrvletEngineModel,
} from "@orvlet/shared/orvlet-engine";
import {
  recommendFirstModel,
  type FirstModelEntry,
  type FirstModelRecommendation,
} from "@orvlet/shared/first-model-recommendation";
import type { ProviderTemplateLocale } from "@orvlet/provider";
import type { IProviderSettingsService } from "@orvlet/services";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalOrvletIntl } from "@/i18n/IntlProvider.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { ensureLocalRuntimeProviderModelReady, ensureOrvletEngineProviderModelReady } from "@/lib/localModelHandoff.js";
import { logger } from "@/logger.js";
import {
  describeFirstModelFailure,
  FIRST_MODEL_MISSING_POLLS,
  FIRST_MODEL_REMOVED_MESSAGE,
  type FirstModelDownloadStatus,
} from "@/onboarding/firstModelDownloadText.js";
import {
  findReadyLocalModels,
  type FirstModelLocalChoice,
  type FirstModelLocalChoicesStatus,
} from "@/onboarding/firstModelLocalChoices.js";
import { firstRunText } from "@/onboarding/firstRunText.js";

export type FirstModelPhase = "idle" | "starting" | "downloading" | "paused" | "ready" | "failed" | "cancelled";

export interface FirstModelReadyTarget {
  readonly providerId: string;
  readonly modelId: string;
  readonly label: string;
}

export interface FirstModelSetupOptions {
  /** False for a remote workspace: the local Host's models are never offered there. Default true. */
  readonly localHost?: boolean;
  /** Work offline is on: the loopback runtime probe is skipped. */
  readonly offline?: boolean;
  /** Download poll interval; tests shorten it. Default 1000 ms. */
  readonly pollIntervalMs?: number;
}

/** The local machine read: `pending` until it answers, `failed` only after it was rejected. */
export type FirstModelMachineStatus = "pending" | "ok" | "failed";

export interface FirstModelSetup {
  recommendation: FirstModelRecommendation;
  /** This Mac as read locally: the chip's own name, the memory size and free disk, or null before the read. */
  machine: string | null;
  /** Absent in older callers: treated as `ok`. */
  machineStatus?: FirstModelMachineStatus;
  /** Whether the built-in Orvlet Engine is available in this host/build (null while checking). */
  engineAvailable?: boolean | null;
  phase: FirstModelPhase;
  /** 0..1, or null before the size is known. */
  progress: number | null;
  /** Sizes, rate and engine phase of the current download, or null before the first record. */
  downloadStatus?: FirstModelDownloadStatus | null;
  error: string | null;
  /** Provider/model identity prepared for composer handoff once the user-initiated download finishes. */
  readyModel?: FirstModelReadyTarget | null;
  /** Starts the download of the recommendation, or of one of its alternatives (any other entry is ignored). */
  start: (entry?: FirstModelEntry) => Promise<void>;
  /** The entry whose download was started last, or null before one. */
  activeEntry?: FirstModelEntry | null;
  /** The licence the engine resolved for the running download, or null before its record arrives. */
  downloadLicense?: OrvletEngineDownload["license"] | null;
  cancel: () => Promise<void>;
  /** Resumes a paused download through the engine's own resume control. */
  resume?: () => Promise<void>;
  /** Models already on this Mac, found after Continue (local Host only). */
  localChoices?: readonly FirstModelLocalChoice[];
  localChoicesStatus?: FirstModelLocalChoicesStatus;
  /** Key of the choice being prepared after "Use this", or null. */
  choosingLocalKey?: string | null;
  /**
   * Adds or enables the local provider entry and model for a choice (a settings write) and returns the
   * composer target, or null when it failed (the error is in `error`).
   */
  chooseLocal?: (key: string) => Promise<FirstModelReadyTarget | null>;
}

function findDownloadedEngineModel(
  models: readonly OrvletEngineModel[],
  repository: string,
  installedModelId?: string | null,
): OrvletEngineModel | undefined {
  const explicitId = installedModelId?.trim();
  if (explicitId) {
    const exact = models.find((candidate) => candidate.id === explicitId);
    if (exact) return exact;
  }
  const expectedId = modelTrioEngineModelId(repository);
  const folder = modelTrioFolderName(repository);
  return models.find(
    (candidate) =>
      candidate.id === expectedId ||
      candidate.id.startsWith(`${expectedId}/`) ||
      candidate.id.startsWith(`${expectedId}--`) ||
      (candidate.id.startsWith("library/") && candidate.id.endsWith(`/${folder}`)),
  );
}

/**
 * Ensures a finished first-run Orvlet Engine download is registered and enabled on the Orvlet
 * Engine provider so `requestComposerModelHandoff` can select it in the composer immediately.
 */
export async function prepareFirstModelForComposer(params: {
  service: Partial<IProviderSettingsService>;
  download: Pick<OrvletEngineDownload, "repository" | "displayName" | "installedModelId">;
  label?: string;
  locale?: ProviderTemplateLocale;
}): Promise<FirstModelReadyTarget> {
  const { service, download, locale } = params;
  const fallbackModelId = download.installedModelId?.trim() || modelTrioEngineModelId(download.repository);
  const label = params.label?.trim() || download.displayName?.trim() || fallbackModelId;

  let engineModel: OrvletEngineModel | undefined;
  if (typeof service.listOrvletEngineModels === "function") {
    try {
      const listed = await service.listOrvletEngineModels(true);
      engineModel = findDownloadedEngineModel(listed, download.repository, download.installedModelId);
    } catch (listError) {
      logger.debug("[first-model] listing engine models after download failed", listError);
    }
  }

  const modelId = engineModel?.id ?? fallbackModelId;
  const canEnsureProvider =
    typeof service.getView === "function" &&
    typeof service.createPersonalProvider === "function" &&
    typeof service.savePersonalProviderOverlay === "function" &&
    typeof service.addDiscoveredModels === "function" &&
    typeof service.addPersonalModel === "function" &&
    typeof service.setPersonalModelEnabled === "function";

  if (!canEnsureProvider) {
    return { providerId: ORVLET_ENGINE_TEMPLATE_ID, modelId, label };
  }

  try {
    const ready = await ensureOrvletEngineProviderModelReady({
      service: service as Parameters<typeof ensureOrvletEngineProviderModelReady>[0]["service"],
      modelId,
      ...(engineModel ? { engineModel } : {}),
      ...(locale ? { locale } : {}),
    });
    return { providerId: ready.providerId, modelId: ready.modelId, label };
  } catch (ensureError) {
    logger.warn("[first-model] preparing Orvlet Engine provider for handoff failed", {
      modelId,
      error: getErrorMessage(ensureError),
    });
    return { providerId: ORVLET_ENGINE_TEMPLATE_ID, modelId, label };
  }
}

export function useFirstModelSetup(options: FirstModelSetupOptions = {}): FirstModelSetup {
  const { providerSettingsService } = useServices();
  const localHost = options.localHost !== false;
  const offline = options.offline === true;
  const [localChoices, setLocalChoices] = useState<readonly FirstModelLocalChoice[]>([]);
  const [localChoicesStatus, setLocalChoicesStatus] = useState<FirstModelLocalChoicesStatus>(localHost ? "checking" : "off");
  const [choosingLocalKey, setChoosingLocalKey] = useState<string | null>(null);
  const locale = useOptionalOrvletIntl()?.locale ?? "en-US";
  const [machineRead, setMachineRead] = useState<{
    status: FirstModelMachineStatus;
    totalBytes?: number;
    chipName?: string;
    freeDiskBytes?: number;
  }>({ status: "pending" });
  const [engineAvailable, setEngineAvailable] = useState<boolean | null>(null);
  const [phase, setPhase] = useState<FirstModelPhase>("idle");
  const [download, setDownload] = useState<OrvletEngineDownload | null>(null);
  const [readyModel, setReadyModel] = useState<FirstModelReadyTarget | null>(null);
  const [activeEntry, setActiveEntry] = useState<FirstModelEntry | null>(null);
  const [error, setError] = useState<string | null>(null);
  const downloadId = useRef<string | null>(null);
  const completingDownloadId = useRef<string | null>(null);
  const missingPolls = useRef(0);
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const recommendation = useMemo(
    () =>
      recommendFirstModel({
        ...(machineRead.totalBytes !== undefined ? { totalMemoryBytes: machineRead.totalBytes } : {}),
        ...(machineRead.chipName ? { machineName: machineRead.chipName } : {}),
        ...(machineRead.freeDiskBytes !== undefined ? { freeDiskBytes: machineRead.freeDiskBytes } : {}),
      }),
    [machineRead.totalBytes, machineRead.chipName, machineRead.freeDiskBytes],
  );
  const machine = useMemo(() => {
    if (machineRead.totalBytes === undefined) return null;
    const gigabytes = (bytes: number) => Math.round((bytes / 1000 ** 3) * 10) / 10;
    const parts = [
      ...(machineRead.chipName ? [machineRead.chipName] : []),
      `${gigabytes(machineRead.totalBytes)} GB of memory`,
      ...(machineRead.freeDiskBytes !== undefined ? [`${gigabytes(machineRead.freeDiskBytes)} GB free on disk`] : []),
    ];
    return parts.join(", ");
  }, [machineRead]);

  useEffect(() => {
    let disposed = false;
    void providerSettingsService
      .getLocalMachineMemory()
      .then((value) => {
        if (disposed) return;
        setMachineRead({
          status: "ok",
          totalBytes: value.totalBytes,
          ...(value.chipName ? { chipName: value.chipName } : {}),
          ...(typeof value.freeDiskBytes === "number" ? { freeDiskBytes: value.freeDiskBytes } : {}),
        });
      })
      .catch((reason: unknown) => {
        logger.debug("[first-model] reading memory failed", reason);
        if (!disposed) setMachineRead({ status: "failed" });
      });
    if (typeof providerSettingsService.getOrvletEngineState === "function") {
      void providerSettingsService
        .getOrvletEngineState()
        .then((state) => {
          if (!disposed) setEngineAvailable(state.process !== "unavailable");
        })
        .catch((reason: unknown) => {
          logger.debug("[first-model] checking engine availability failed", reason);
          if (!disposed) setEngineAvailable(false);
        });
    } else {
      setEngineAvailable(false);
    }
    return () => {
      disposed = true;
    };
  }, [providerSettingsService]);

  // "Ready now on this Mac": runs when the Your Mac step mounts (after Continue), local Host only.
  useEffect(() => {
    if (!localHost) {
      setLocalChoices([]);
      setLocalChoicesStatus("off");
      return undefined;
    }
    let disposed = false;
    setLocalChoicesStatus("checking");
    void findReadyLocalModels(providerSettingsService, { offline }).then((found) => {
      if (disposed) return;
      setLocalChoices(found);
      setLocalChoicesStatus("done");
    });
    return () => {
      disposed = true;
    };
  }, [localHost, offline, providerSettingsService]);

  const activeLabel = activeEntry?.name ?? recommendation.entry?.name;
  useEffect(() => {
    // A paused download keeps being read, so a resume from Models → Downloads shows here too.
    if (phase !== "downloading" && phase !== "paused") return undefined;
    let disposed = false;
    const timer = setInterval(() => {
      void providerSettingsService
        .listOrvletEngineDownloads()
        .then(async (all) => {
          if (disposed) return;
          const mine = all.find((entry) => entry.id === downloadId.current);
          if (!mine) {
            missingPolls.current += 1;
            if (missingPolls.current >= FIRST_MODEL_MISSING_POLLS) {
              setPhase("failed");
              setError(FIRST_MODEL_REMOVED_MESSAGE);
            }
            return;
          }
          missingPolls.current = 0;
          setDownload(mine);
          if (mine.phase === "completed") {
            if (completingDownloadId.current === mine.id) return;
            completingDownloadId.current = mine.id;
            const prepared = await prepareFirstModelForComposer({
              service: providerSettingsService,
              download: mine,
              ...(activeLabel ? { label: activeLabel } : {}),
              locale,
            });
            if (disposed) return;
            setReadyModel(prepared);
            setPhase("ready");
          } else if (mine.phase === "failed") {
            setPhase("failed");
            setError(describeFirstModelFailure(firstRunText("firstRun.download.failed"), mine.error));
          } else if (mine.phase === "paused") {
            setPhase("paused");
            if (mine.error?.trim()) setError(describeFirstModelFailure(firstRunText("firstRun.download.pausedLead"), mine.error));
          } else if (mine.phase === "cancelled") setPhase("cancelled");
          else if (!isOrvletEngineDownloadActive(mine)) {
            setPhase("failed");
            setError(describeFirstModelFailure(firstRunText("firstRun.download.stopped"), mine.error));
          } else {
            // Resumed elsewhere (Models → Downloads) while the card showed it paused.
            setPhase((current) => (current === "paused" ? "downloading" : current));
          }
        })
        .catch((reason: unknown) => logger.debug("[first-model] listing downloads failed", reason));
    }, pollIntervalMs);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [activeLabel, locale, phase, pollIntervalMs, providerSettingsService]);

  const start = useCallback(async (choice?: FirstModelEntry) => {
    // Only the recommendation or one of its alternatives (both fit this Mac) can be started.
    const offered = [recommendation.entry, ...recommendation.alternatives].filter((item): item is FirstModelEntry => Boolean(item));
    const entry = choice ? offered.find((item) => item.repositoryId === choice.repositoryId) : recommendation.entry;
    if (!entry || engineAvailable === false) return;
    setActiveEntry(entry);
    setPhase("starting");
    setReadyModel(null);
    completingDownloadId.current = null;
    missingPolls.current = 0;
    setError(null);
    try {
      const started = await providerSettingsService.startOrvletEngineDownload({ source: "huggingface", repository: entry.repositoryId, format: "mlx" });
      downloadId.current = started.id;
      setDownload(started);
      setPhase("downloading");
    } catch (reason) {
      logger.warn("[first-model] starting the download failed", { error: getErrorMessage(reason) });
      setError(describeFirstModelFailure(firstRunText("firstRun.download.couldNotStart"), getErrorMessage(reason)));
      setPhase("failed");
    }
  }, [engineAvailable, providerSettingsService, recommendation.alternatives, recommendation.entry]);

  const cancel = useCallback(async () => {
    if (!downloadId.current) return;
    try {
      await providerSettingsService.controlOrvletEngineDownload("cancel", downloadId.current);
    } catch (reason) {
      logger.warn("[first-model] cancelling failed", { error: getErrorMessage(reason) });
    }
    completingDownloadId.current = null;
    setReadyModel(null);
    setPhase("cancelled");
  }, [providerSettingsService]);

  const resume = useCallback(async () => {
    const id = downloadId.current;
    if (!id) return;
    setError(null);
    try {
      const resumed = await providerSettingsService.controlOrvletEngineDownload("resume", id);
      setDownload(resumed);
      missingPolls.current = 0;
      setPhase(resumed.phase === "paused" ? "paused" : "downloading");
    } catch (reason) {
      logger.warn("[first-model] resuming failed", { error: getErrorMessage(reason) });
      setError(describeFirstModelFailure(firstRunText("firstRun.download.couldNotResume"), getErrorMessage(reason)));
    }
  }, [providerSettingsService]);

  const chooseLocal = useCallback(
    async (key: string): Promise<FirstModelReadyTarget | null> => {
      const choice = localChoices.find((candidate) => candidate.key === key);
      if (!choice) return null;
      setChoosingLocalKey(key);
      setError(null);
      try {
        if (choice.target.kind === "engine") {
          const ready = await ensureOrvletEngineProviderModelReady({
            service: providerSettingsService,
            modelId: choice.target.engineModel.id,
            engineModel: choice.target.engineModel,
            locale,
          });
          return { providerId: ready.providerId, modelId: ready.modelId, label: choice.label };
        }
        const ready = await ensureLocalRuntimeProviderModelReady({
          service: providerSettingsService,
          runtime: choice.target.runtime,
          model: choice.target.model,
          locale,
        });
        return { providerId: ready.providerId, modelId: ready.modelId, label: choice.label };
      } catch (reason) {
        logger.warn("[first-model] preparing a local model for chat failed", { source: choice.source, error: getErrorMessage(reason) });
        setError(`Orvlet could not set up ${choice.label}: ${getErrorMessage(reason)}`);
        return null;
      } finally {
        setChoosingLocalKey(null);
      }
    },
    [locale, localChoices, providerSettingsService],
  );

  const progress = download && download.totalBytes > 0 ? Math.min(1, download.receivedBytes / download.totalBytes) : null;
  const downloadStatus: FirstModelDownloadStatus | null = download
    ? {
        phase: download.phase,
        receivedBytes: download.receivedBytes,
        totalBytes: download.totalBytes,
        bytesPerSecond: download.bytesPerSecond && download.bytesPerSecond > 0 ? download.bytesPerSecond : null,
      }
    : null;
  return {
    recommendation,
    machine,
    machineStatus: machineRead.status,
    engineAvailable,
    phase,
    progress,
    downloadStatus,
    activeEntry,
    downloadLicense: download?.license ?? null,
    error,
    readyModel,
    start,
    cancel,
    resume,
    localChoices,
    localChoicesStatus,
    choosingLocalKey,
    chooseLocal,
  };
}
