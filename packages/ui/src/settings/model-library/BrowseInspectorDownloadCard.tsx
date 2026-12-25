// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Download Options card inside the right-pane Model Explore Inspector:
 * quantization/variant selector, GPU/unified-memory offload fit pill, verified download button,
 * license acceptance gate, and collapsible run plan + file selection.
 */
import { DetailsQuantizationAdvice } from "./DetailsQuantizationAdvice.js";
import { useState } from "react";
import { AlertTriangleIcon, CheckCircle2Icon, DownloadIcon, InfoIcon, LaptopIcon, Loader2Icon, XCircleIcon } from "lucide-react";
import {
  estimateModelFit,
  orvletEngineLicenseAcceptanceKey,
  type ModelFitInput,
  type OrvletEngineModel,
  type OrvletEngineModelDetails,
  type OrvletEngineModelFormat,
  type OrvletEngineModelHubSource,
  type OrvletEngineSupervisorState,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { BrowseInspectorDownloadExtras } from "./BrowseInspectorDownloadExtras.js";
import { BrowseInspectorVariantSelector } from "./BrowseInspectorVariantSelector.js";
import { modelRunPlanSelectionKey, type ModelRunPlanSelection } from "./ModelRunPlan.js";
import {
  detailsFitInput,
  formatBytes,
  libraryHasRepository,
  type EstimateContext,
} from "./modelLibraryShared.js";
import { engineThermalState, recommendDetailsQuantization } from "./modelQuantizationRecommendation-v153-row-1241.js";
import { offloadFitSummary } from "./exploreModelMeta.js";

function offloadToneClasses(tone: "emerald" | "amber" | "rose" | "neutral"): string {
  if (tone === "emerald") {
    return "bg-[color-mix(in_srgb,var(--color-success)_12%,transparent)] text-[var(--color-success)] ring-1 ring-[color-mix(in_srgb,var(--color-success)_30%,transparent)]";
  }
  if (tone === "amber") {
    return "bg-[color-mix(in_srgb,var(--color-warning)_12%,transparent)] text-[var(--color-warning)] ring-1 ring-[color-mix(in_srgb,var(--color-warning)_30%,transparent)]";
  }
  if (tone === "rose") {
    return "bg-[color-mix(in_srgb,var(--color-destructive)_12%,transparent)] text-destructive ring-1 ring-[color-mix(in_srgb,var(--color-destructive)_30%,transparent)]";
  }
  return "bg-surface text-foreground-subtle ring-1 ring-border";
}

function OffloadToneIcon({ tone }: { tone: "emerald" | "amber" | "rose" | "neutral" }) {
  if (tone === "emerald") return <CheckCircle2Icon className="size-3.5 shrink-0" aria-hidden="true" />;
  if (tone === "amber") return <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden="true" />;
  if (tone === "rose") return <XCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />;
  return <InfoIcon className="size-3.5 shrink-0" aria-hidden="true" />;
}

export interface BrowseInspectorDownloadCardProps {
  repositoryId: string;
  source: OrvletEngineModelHubSource;
  format: OrvletEngineModelFormat;
  quantizationLabel?: string | null;
  previewBytes?: number | null;
  previewFitInput: ModelFitInput;
  details: OrvletEngineModelDetails | null;
  loadingDetails: boolean;
  detailsError: string | null;
  models: readonly OrvletEngineModel[];
  memoryTotalBytes: number | undefined;
  freeDiskBytes?: number;
  logicalCoreCount?: number;
  engine?: OrvletEngineSupervisorState;
  estimateContext: EstimateContext;
  parameterCount?: number | null;
  onDetailsUpdated: (next: OrvletEngineModelDetails) => void;
  onRequestLiveDetails: () => void;
  onDownloadStarted: () => void;
}

export function BrowseInspectorDownloadCard(props: BrowseInspectorDownloadCardProps) {
  const {
    repositoryId, source, format, quantizationLabel, previewBytes, previewFitInput, details,
    loadingDetails, detailsError, models, memoryTotalBytes, freeDiskBytes, logicalCoreCount,
    engine, estimateContext, parameterCount, onDetailsUpdated, onRequestLiveDetails, onDownloadStarted,
  } = props;
  const { providerSettingsService } = useServices();
  const platform = useOptionalPlatform();
  const [userVariant, setUserVariant] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [companionAcceptanceKey, setCompanionAcceptanceKey] = useState<string | null>(null);
  const [withProjector, setWithProjector] = useState(true);
  const [toggledFiles, setToggledFiles] = useState<readonly string[]>([]);
  const [starting, setStarting] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [runPlanSelection, setRunPlanSelection] = useState<ModelRunPlanSelection | null>(null);

  const advice = details
    ? recommendDetailsQuantization(
        details,
        { totalMemoryBytes: memoryTotalBytes, logicalCoreCount, thermalState: engineThermalState(engine) },
        estimateContext,
        parameterCount ?? details.parameterCount,
      )
    : undefined;

  const usable = details?.variants.filter((entry) => !entry.unavailableReason) ?? [];
  const fallbackVariant = (usable.find((entry) => entry.quantization === "Q4_K_M") ?? usable[0])?.name ?? null;
  const variant = userVariant ?? advice?.variant?.name ?? fallbackVariant;
  const chosen = details?.variants.find((entry) => entry.name === variant);
  const license = details?.license;
  const needsAcceptance = license?.requiresAcceptance === true;
  const companionTerms = details?.drafter?.licenseEvidence;
  const needsCompanionAcceptance = companionTerms?.license.requiresAcceptance === true;
  const companionAccepted = Boolean(companionTerms && companionAcceptanceKey === companionTerms.acceptanceKey);
  const missingCompanionEvidence = Boolean(details?.drafter && !companionTerms);
  const alreadyHere = libraryHasRepository(models, repositoryId, source);

  const chosenProjector = details?.format === "gguf" ? chosen?.projector ?? null : null;
  const requiredPaths = new Set((chosen?.files ?? []).map((file) => file.path));
  const optionalFiles = (details?.files ?? []).filter(
    (file) =>
      file.path !== chosenProjector?.path &&
      !requiredPaths.has(file.path) &&
      (details?.format !== "gguf" || !file.path.toLowerCase().endsWith(".gguf")),
  );
  const requiredLicensePaths = new Set(
    details?.drafter
      ? details.files
          .filter(
            (file) =>
              !file.path.includes("/") &&
              /^(?:readme\.md|license.*|notice.*|copying.*|copyright.*|authors)$/iu.test(file.path),
          )
          .map((file) => file.path)
      : [],
  );
  const defaultPicked = (path: string) =>
    details?.format !== "gguf" || (path.split("/").at(-1) ?? "").toLowerCase() === "readme.md";
  const isPicked = (path: string) =>
    requiredLicensePaths.has(path) || defaultPicked(path) !== toggledFiles.includes(path);
  const pickedOptional = optionalFiles.filter((file) => isPicked(file.path));
  const pickedBytes = pickedOptional.reduce((sum, file) => sum + file.size, 0);

  const downloadBytes = details
    ? details.format === "gguf"
      ? (chosen?.totalBytes ?? 0) +
        (chosenProjector && withProjector ? chosenProjector.size : 0) +
        pickedBytes +
        (details.drafter?.totalBytes ?? 0)
      : pickedBytes + (details.drafter?.totalBytes ?? 0)
    : (previewBytes ?? 0);

  const blocked =
    !details ||
    missingCompanionEvidence ||
    Boolean(details.unavailableReason) ||
    (details.format === "gguf" && (!chosen || Boolean(chosen.unavailableReason))) ||
    (details.format !== "gguf" && pickedOptional.length === 0 && details.files.length > 0) ||
    (needsAcceptance && !accepted) ||
    (needsCompanionAcceptance && !companionAccepted);

  const activeFitInput = details
    ? detailsFitInput(details, chosen, memoryTotalBytes, estimateContext)
    : previewFitInput;
  const activeEstimate = estimateModelFit(activeFitInput);
  const offload = offloadFitSummary(activeEstimate, memoryTotalBytes);

  const startDownload = async () => {
    if (!details) return;
    setStarting(true);
    setDownloadError(null);
    try {
      const planKey = modelRunPlanSelectionKey(
        details,
        chosen?.name,
        estimateContext,
        memoryTotalBytes,
        engine?.status?.memory?.budgetBytes,
        freeDiskBytes,
        downloadBytes,
      );
      if (runPlanSelection?.key !== planKey) {
        throw new Error("Wait for the current model run plan to finish before downloading.");
      }
      await providerSettingsService.startOrvletEngineDownload({
        ...(runPlanSelection.runPlan ? { runPlan: runPlanSelection.runPlan } : {}),
        source: details.source ?? source,
        repository: details.id,
        format: details.format,
        expectedRevision: details.revision,
        ...((details.source ?? source) === "huggingface" ? { revision: details.revision } : {}),
        ...(needsCompanionAcceptance && companionTerms ? { acceptCompanionLicense: companionTerms.acceptanceKey } : {}),
        ...(details.format === "gguf" && chosen ? { variant: chosen.name } : {}),
        ...(chosenProjector && withProjector ? { withProjector: true } : {}),
        ...(optionalFiles.length > 0 ? { files: pickedOptional.map((file) => file.path) } : {}),
        ...(needsAcceptance && license ? { acceptLicense: orvletEngineLicenseAcceptanceKey(license) } : {}),
      });
      onDownloadStarted();
    } catch (startError) {
      logger.warn("[ModelLibrary] Starting a download failed", startError);
      setDownloadError(describe(startError));
    } finally {
      setStarting(false);
    }
  };

  const displayQuant =
    details?.format === "gguf"
      ? chosen?.quantization ?? "GGUF"
      : details?.quantization ?? quantizationLabel ?? "MLX";
  const isRecommendedFit =
    activeEstimate.level === "fits" ||
    Boolean(details?.format === "gguf" && advice?.variant?.name && advice.variant.name === variant);

  return (
    <section
      className="space-y-3"
      aria-label="Download options"
      data-testid="model-explore-download-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-ui-base font-medium text-foreground">Download options</h4>
        <div className="inline-flex items-center gap-1.5 text-ui-sm text-foreground-subtle">
          <span>Download to</span>
          <span className="inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-ui-xs font-medium text-foreground">
            <LaptopIcon className="size-3.5" aria-hidden="true" />
            This Mac
          </span>
        </div>
      </div>

      <BrowseInspectorVariantSelector
        repositoryId={repositoryId}
        format={format}
        details={details}
        variant={variant}
        chosen={chosen}
        advice={advice}
        displayQuant={displayQuant}
        downloadBytes={downloadBytes}
        isRecommendedFit={isRecommendedFit}
        parameterCount={parameterCount}
        memoryTotalBytes={memoryTotalBytes}
        onSelectVariant={(value) => setUserVariant(value)}
      />

      {details ? <DetailsQuantizationAdvice details={details} advice={advice} /> : null}

      {/* Offload Fit Badge + Primary Action */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="min-w-0 space-y-0.5">
          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-ui-xs font-medium",
              offloadToneClasses(offload.tone),
            )}
            data-testid="model-explore-offload-badge"
          >
            <OffloadToneIcon tone={offload.tone} />
            {offload.label}
          </span>
          {offload.detail ? (
            <p className="text-ui-sm text-foreground-subtle">{offload.detail}</p>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {alreadyHere ? (
            <Badge variant="default" className="h-8 px-3 text-ui-xs">
              On this Mac
            </Badge>
          ) : null}
          {details ? (
            <Button
              type="button"
              size="sm"
              disabled={blocked || starting}
              data-testid="model-library-download"
              onClick={() => void startDownload()}
            >
              {starting ? (
                <Loader2Icon className="animate-spin" aria-hidden="true" />
              ) : (
                <DownloadIcon aria-hidden="true" />
              )}
              {downloadBytes > 0 ? `Download ${formatBytes(downloadBytes)}` : "Download"}
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              disabled={loadingDetails}
              data-testid="model-explore-load-live"
              onClick={onRequestLiveDetails}
            >
              {loadingDetails ? (
                <Loader2Icon className="animate-spin" aria-hidden="true" />
              ) : (
                <DownloadIcon aria-hidden="true" />
              )}
              {loadingDetails ? "Loading live card…" : "Inspect & download"}
            </Button>
          )}
        </div>
      </div>

      {detailsError ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {detailsError}
        </p>
      ) : null}
      {downloadError ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {downloadError}
        </p>
      ) : null}
      {details?.unavailableReason ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {details.unavailableReason}
        </p>
      ) : null}
      {missingCompanionEvidence ? (
        <p role="alert" className="text-ui-sm text-foreground-subtle">
          Companion license review is unavailable in this Engine build. Update the Engine before downloading this package.
        </p>
      ) : null}

      {details ? (
        <BrowseInspectorDownloadExtras
          repositoryId={repositoryId}
          details={details}
          chosen={chosen}
          chosenProjector={chosenProjector}
          withProjector={withProjector}
          onWithProjectorChange={setWithProjector}
          optionalFiles={optionalFiles}
          requiredLicensePaths={requiredLicensePaths}
          isPicked={isPicked}
          onToggleFile={(path) =>
            setToggledFiles((current) =>
              current.includes(path) ? current.filter((entry) => entry !== path) : [...current, path],
            )
          }
          accepted={accepted}
          onAcceptedChange={setAccepted}
          companionAcceptanceKey={companionAcceptanceKey}
          onCompanionAcceptanceKeyChange={setCompanionAcceptanceKey}
          downloadBytes={downloadBytes}
          memoryTotalBytes={memoryTotalBytes}
          freeDiskBytes={freeDiskBytes}
          engine={engine}
          estimateContext={estimateContext}
          onPlanChange={setRunPlanSelection}
          onDetailsUpdated={onDetailsUpdated}
          onOpenExternal={(url) => void platform?.openExternal(url)}
        />
      ) : null}
    </section>
  );
}
