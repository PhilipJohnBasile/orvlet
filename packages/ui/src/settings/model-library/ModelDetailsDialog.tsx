import { CompanionLicenseInfo } from "./CompanionLicenseInfo.js";
import { ToolProtocolEvalCard } from "@/models/ToolProtocolEvalCard.js";
/**
 * Model library → Browse → Details: one source-tagged repository at its current commit, its license
 * (accepted before a download when it restricts use), its GGUF variants and its model card
 * (specs/orvlet-engine.md, "Model library, Browse and Downloads").
 */
import { MeasuredQuantChoice } from "./MeasuredQuantChoice.js";
import { ModelRunPlan, modelRunPlanSelectionKey, type ModelRunPlanSelection } from "./ModelRunPlan.js";
import { useEffect, useState } from "react";
import { DownloadIcon, ExternalLinkIcon, Loader2Icon } from "lucide-react";
import {
  formatModelDisplayName,
  orvletEngineLicenseAcceptanceKey,
  type OrvletEngineModel,
  type OrvletEngineModelDetails,
  type OrvletEngineSearchResult,
  type OrvletEngineSupervisorState,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { ModelDownloadFiles } from "./ModelDownloadFiles.js";
import { describeHf2000Qualification, hf2000QualificationForRepository } from "./hf2000Qualification.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import {
  capabilityLabels,
  formatBytes,
  formatTokens,
  libraryHasRepository,
  licenseLabel,
  licenseTone,
  type EstimateContext,
} from "./modelLibraryShared.js";
import {
  engineThermalState,
  recommendDetailsQuantization,
} from "./modelQuantizationRecommendation-v153-row-1241.js";
import { DetailsQuantizationAdvice } from "./DetailsQuantizationAdvice.js";
import { ModelDetailsVariantList } from "./ModelDetailsVariantList.js";

export function ModelDetailsDialog({
  result,
  models,
  memoryTotalBytes,
  freeDiskBytes,
  logicalCoreCount,
  engine,
  estimateContext,
  onClose,
  onDownloadStarted,
}: {
  result: OrvletEngineSearchResult;
  models: readonly OrvletEngineModel[];
  memoryTotalBytes: number | undefined;
  /** Free bytes on the volume that holds the models folder, for the row 2301 fit verdict. */
  freeDiskBytes?: number;
  /** This Mac's logical CPU count (the local Host), for the quantization recommendation. */
  logicalCoreCount?: number;
  /** The Model library's latest refreshed Engine state; its thermal reading counts only while running. */
  engine?: OrvletEngineSupervisorState;
  estimateContext: EstimateContext;
  onClose: () => void;
  onDownloadStarted: () => void;
}) {
  const source = result.source ?? "huggingface";
  const { providerSettingsService } = useServices();
  const platform = usePlatform();
  const [loadedDetails, setDetails] = useState<OrvletEngineModelDetails | null>(null);
  const details = loadedDetails?.id === result.id && loadedDetails.format === result.format
    && (loadedDetails.source ?? "huggingface") === source ? loadedDetails : null;
  const [error, setError] = useState<string | null>(null);
  // The variant the user picked; until then the selection follows the recommendation or the default.
  const [userVariant, setUserVariant] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [companionAcceptanceKey, setCompanionAcceptanceKey] = useState<string | null>(null);
  // Row 2457: the vision projector comes with its variant unless the user turns it off.
  const [withProjector, setWithProjector] = useState(true);
  // Row 2457: files whose selection differs from the default. Keys are exact Hub paths.
  const [toggledFiles, setToggledFiles] = useState<readonly string[]>([]);
  const [starting, setStarting] = useState(false);
  const [runPlanSelection, setRunPlanSelection] = useState<ModelRunPlanSelection | null>(null);

  // Opening Details is the request to read this repository and its model card.
  useEffect(() => {
    let disposed = false;
    void providerSettingsService
      .getOrvletEngineModelDetails(result.id, result.format, source)
      .then((loaded) => {
        if (disposed) return;
        if ((loaded.source ?? "huggingface") !== source) throw new Error("The selected model source changed while its details were loading.");
        if (loaded.id !== result.id || loaded.format !== result.format) throw new Error("The returned details do not match the selected model.");
        setDetails(loaded);
        setAccepted(false);
        setCompanionAcceptanceKey(null);
        setUserVariant(null);
        setToggledFiles([]);
      })
      .catch((detailsError: unknown) => {
        if (!disposed) setError(describe(detailsError));
      });
    return () => {
      disposed = true;
    };
  }, [providerSettingsService, result.id, result.format, source]);

  const advice = details
    ? recommendDetailsQuantization(
        details,
        { totalMemoryBytes: memoryTotalBytes, logicalCoreCount, thermalState: engineThermalState(engine) },
        estimateContext,
        result.parameterCount,
      )
    : undefined;
  const usable = details?.variants.filter((entry) => !entry.unavailableReason) ?? [];
  const fallbackVariant = (usable.find((entry) => entry.quantization === "Q4_K_M") ?? usable[0])?.name ?? null;
  const variant = userVariant ?? advice?.variant?.name ?? fallbackVariant;
  const chosen = details?.variants.find((entry) => entry.name === variant);
  const qualification = source === "huggingface" ? hf2000QualificationForRepository(result.id) : undefined;
  const license = details?.license ?? result.license;
  const needsAcceptance = license.requiresAcceptance;
  const companionTerms = details?.drafter?.licenseEvidence;
  const needsCompanionAcceptance = companionTerms?.license.requiresAcceptance === true;
  const companionAccepted = Boolean(companionTerms && companionAcceptanceKey === companionTerms.acceptanceKey);
  const missingCompanionEvidence = Boolean(details?.drafter && !companionTerms);
  const alreadyHere = libraryHasRepository(models, result.id, source);
  const chosenProjector = details?.format === "gguf" ? chosen?.projector ?? null : null;
  const requiredPaths = new Set((chosen?.files ?? []).map((file) => file.path));
  const optionalFiles = (details?.files ?? []).filter(
    (file) =>
      file.path !== chosenProjector?.path &&
      !requiredPaths.has(file.path) &&
      (details?.format !== "gguf" || !file.path.toLowerCase().endsWith(".gguf")),
  );
  const requiredLicensePaths = new Set(details?.drafter ? details.files.filter(file =>
    !file.path.includes("/") && /^(?:readme\.md|license.*|notice.*|copying.*|copyright.*|authors)$/iu.test(file.path)
  ).map(file => file.path) : []);
  const defaultPicked = (path: string) =>
    details?.format !== "gguf" || (path.split("/").at(-1) ?? "").toLowerCase() === "readme.md";
  const isPicked = (path: string) => requiredLicensePaths.has(path) || defaultPicked(path) !== toggledFiles.includes(path);
  const pickedOptional = optionalFiles.filter((file) => isPicked(file.path));
  const blocked =
    !details || missingCompanionEvidence ||
    Boolean(details.unavailableReason) ||
    (details.format === "gguf" && (!chosen || Boolean(chosen.unavailableReason))) ||
    (details.format !== "gguf" && pickedOptional.length === 0 && details.files.length > 0) ||
    (needsAcceptance && !accepted) || (needsCompanionAcceptance && !companionAccepted);
  const pickedBytes = pickedOptional.reduce((sum, file) => sum + file.size, 0);
  const downloadBytes = details
    ? details.format === "gguf"
      ? (chosen?.totalBytes ?? 0) + (chosenProjector && withProjector ? chosenProjector.size : 0) + pickedBytes + (details.drafter?.totalBytes ?? 0)
      : pickedBytes + (details.drafter?.totalBytes ?? 0)
    : 0;
  const start = async () => {
    if (!details) return;
    setStarting(true);
    setError(null);
    try {
      const planKey = modelRunPlanSelectionKey(details, chosen?.name, estimateContext, memoryTotalBytes, engine?.status?.memory?.budgetBytes, freeDiskBytes, downloadBytes);
      if (runPlanSelection?.key !== planKey) throw new Error("Wait for the current model run plan to finish before downloading.");
      await providerSettingsService.startOrvletEngineDownload({
        ...(runPlanSelection.runPlan ? { runPlan: runPlanSelection.runPlan } : {}),
        source: details.source ?? source,
        repository: details.id,
        format: details.format,
        expectedRevision: details.revision,
        ...((details.source ?? source) === "huggingface" ? { revision: details.revision } : {}),
        ...(needsCompanionAcceptance && companionTerms ? { acceptCompanionLicense: companionTerms.acceptanceKey } : {}),
        ...(details.format === "gguf" && chosen ? { variant: chosen.name } : {}),
        // Row 2457: a vision variant downloads its projector unless the user turned it off, and
        // only the files the user kept are requested (the engine keeps a variant's required files).
        ...(chosenProjector && withProjector ? { withProjector: true } : {}),
        ...(optionalFiles.length > 0 ? { files: pickedOptional.map((file) => file.path) } : {}),
        ...(needsAcceptance ? { acceptLicense: orvletEngineLicenseAcceptanceKey(license) } : {}),
      });
      onDownloadStarted();
    } catch (startError) {
      logger.warn("[ModelLibrary] Starting a download failed", startError);
      setError(describe(startError));
    } finally {
      setStarting(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="w-[min(760px,calc(100vw-2rem))] max-w-none" data-testid="model-library-details-dialog">
        <div className="min-w-0 space-y-0.5 pr-6">
          <DialogTitle className="truncate text-ui-lg font-semibold text-foreground">
            {formatModelDisplayName(result.id)}
          </DialogTitle>
          <p className="truncate font-mono text-ui-xs text-foreground-subtle">{result.id}</p>
        </div>
        <div className="max-h-[70vh] space-y-4 overflow-y-auto pr-1">
          {error ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error}
            </p>
          ) : null}
          {!details && !error ? (
            <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
              <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
              Reading the model card from {source === "huggingface" ? "Hugging Face" : "ModelScope"}…
            </p>
          ) : null}
          {qualification ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="model-library-qualification-detail">
              {describeHf2000Qualification(qualification)} Pinned audit revision {qualification.revision.slice(0, 12)}.
            </p>
          ) : null}
          {details ? (
            <>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline">{(details.source ?? source) === "huggingface" ? "Hugging Face" : "ModelScope"}</Badge>
                <Badge variant="outline">{details.format === "gguf" ? "GGUF" : "MLX"}</Badge>
                {details.quantization ? <Badge variant="outline">{details.quantization}</Badge> : null}
                {details.contextTokens ? <Badge variant="outline">{formatTokens(details.contextTokens)} context</Badge> : null}
                {capabilityLabels(details.capabilities).map((label) => (
                  <Badge key={label} variant="outline">
                    {label}
                  </Badge>
                ))}
                <Badge variant="outline" title={`Commit ${details.revision}`} className="font-mono">
                  {details.revision.slice(0, 12)}
                </Badge>
              </div>
              <DetailsQuantizationAdvice details={details} advice={advice} />
              <ModelRunPlan onDetailsUpdated={setDetails} downloadBytes={downloadBytes} onPlanChange={setRunPlanSelection} details={details} engineGeneration={engine?.process === "running" ? engine.generation : undefined} variantName={chosen?.name} budgetBytes={engine?.status?.memory?.budgetBytes} totalMemoryBytes={memoryTotalBytes} freeDiskBytes={freeDiskBytes} estimateContext={estimateContext} />
              <MeasuredQuantChoice repositoryId={result.id} />
              <ToolProtocolEvalCard modelId={result.id} />

              <section
                className="space-y-2 rounded-lg border border-border px-3 py-2"
                aria-label="License"
                data-testid="model-library-license-box"
                data-category={license.category}
              >
                <div className="flex flex-wrap items-center gap-2 text-ui-base font-medium text-foreground">
                  <StatusDot tone={licenseTone(license)} />
                  License: {licenseLabel(license)}
                  {license.link ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="link"
                      onClick={() => platform.openExternal(license.link ?? "")}
                    >
                      Read the license
                      <ExternalLinkIcon aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
                <p className="text-ui-sm text-foreground-subtle">{license.summary}</p>
                {needsAcceptance ? (
                  <label className="flex items-center gap-2 text-ui-sm text-foreground">
                    <Checkbox
                      checked={accepted}
                      onCheckedChange={(checked) => setAccepted(checked === true)}
                      data-testid="model-library-accept-license"
                    />
                    I have read and accept this license
                  </label>
                ) : null}
              </section>

              {missingCompanionEvidence ? <p role="alert" className="text-ui-sm text-foreground-subtle">Companion license review is unavailable in this Engine build. Update the Engine before downloading this package.</p> : null}
              {companionTerms ? <CompanionLicenseInfo kind={details.drafter?.kind ?? "unclassified"} terms={companionTerms} accepted={companionAccepted} onAccepted={value => setCompanionAcceptanceKey(value ? companionTerms.acceptanceKey : null)} onOpenLink={url => void platform.openExternal(url)} /> : null}

              {details.format === "gguf" ? (
                <ModelDetailsVariantList
                  details={details}
                  variant={variant}
                  chosen={chosen}
                  advice={advice}
                  fallbackArchitecture={result.architecture}
                  fallbackParameterCount={result.parameterCount}
                  memoryTotalBytes={memoryTotalBytes}
                  onSelectVariant={setUserVariant}
                />
              ) : (
                <p className="text-ui-sm text-foreground-subtle">
                  {details.files.length} files, {formatBytes(details.totalBytes)}: weights, configuration, tokenizer and
                  model card.
                </p>
              )}

              <ModelDownloadFiles
                required={path => requiredLicensePaths.has(path)}
                format={details.format}
                files={optionalFiles}
                requiredCount={chosen?.files.length ?? 0}
                picked={isPicked}
                onToggle={(path) =>
                  setToggledFiles((current) =>
                    current.includes(path) ? current.filter((entry) => entry !== path) : [...current, path],
                  )
                }
              />

              {chosenProjector ? (
                <label className="flex items-center gap-2 text-ui-sm text-foreground">
                  <Checkbox
                    checked={withProjector}
                    onCheckedChange={(checked) => setWithProjector(checked === true)}
                    data-testid="model-library-with-projector"
                  />
                  Download the vision projector ({chosenProjector.path.split("/").at(-1)}, {formatBytes(chosenProjector.size)})
                </label>
              ) : null}

              {details.unavailableReason ? (
                <p className="text-ui-sm text-destructive" role="alert">
                  {details.unavailableReason}
                </p>
              ) : null}
              {details.drafter ? (
                <p className="text-ui-sm text-foreground-subtle" data-testid="model-library-drafter-size">
                  Includes its companion drafter ({formatBytes(details.drafter.totalBytes)}); combined download{" "}
                  {formatBytes(downloadBytes)}.
                </p>
              ) : null}
              {alreadyHere ? (
                <p className="text-ui-sm text-foreground-subtle">This repository is already on this Mac (see Library).</p>
              ) : null}

              {details.card ? (
                <section aria-label="Model card" className="space-y-1">
                  <h3 className="text-ui-base font-medium text-foreground">Model card</h3>
                  <pre className="max-h-72 overflow-auto rounded-lg border border-border bg-card px-3 py-2 font-mono text-ui-xs whitespace-pre-wrap text-foreground">
                    {details.card}
                    {details.cardTruncated ? "\n…" : ""}
                  </pre>
                </section>
              ) : null}
            </>
          ) : null}
        </div>
        <div className="flex items-center justify-end gap-2 pt-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={blocked || starting}
            data-testid="model-library-download"
            onClick={() => void start()}
          >
            {starting ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <DownloadIcon aria-hidden="true" />}
            {downloadBytes > 0 ? `Download ${formatBytes(downloadBytes)}` : "Download"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
