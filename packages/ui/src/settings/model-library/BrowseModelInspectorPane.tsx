// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Right-pane rich Model Inspector for Model library → Browse Explore.
 * Displays hero emblem + title + slug + Open on Web, live Hugging Face / ModelScope stats strip,
 * Download Options card, structured Details card + 5-axis fit strip, and live formatted README.md.
 */
import {
  AudioLinesIcon,
  BadgeCheckIcon,
  Code2Icon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeIcon,
  LayersIcon,
  LightbulbIcon,
  StarIcon,
  WrenchIcon,
} from "lucide-react";
import {
  estimateModelFit,
  formatModelDisplayName,
  type OrvletEngineModel,
  type OrvletEngineModelDetails,
  type OrvletEngineModelHubSource,
  type OrvletEngineSearchResult,
  type OrvletEngineSupervisorState,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { HubMark, ModelBrandTile } from "@/components/ui/ModelMark.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { ToolProtocolEvalCard } from "@/models/ToolProtocolEvalCard.js";
import { BrowseInspectorDownloadCard } from "./BrowseInspectorDownloadCard.js";
import { BrowseInspectorReadmeCard } from "./BrowseInspectorReadmeCard.js";
import { ModelFiveAxisStrip } from "./ModelFiveAxisStrip.js";
import type { CuratedExploreEntry } from "./curatedExploreEntries.js";
import { describeHf2000Qualification, hf2000QualificationForRepository } from "./hf2000Qualification.js";
import {
  detailsFitInput,
  fitInput,
  formatTokens,
  licenseLabel,
  searchFitInput,
  type EstimateContext,
} from "./modelLibraryShared.js";
import {
  formatExactCount,
  formatParameterScale,
  formatRelativeAge,
  hubModelWebUrl,
  inferModelArchitecture,
  inferModelCapabilities,
  isVerifiedPublisher,
  synthesizeSearchSummary,
  type ExploreCapability,
} from "./exploreModelMeta.js";

function CapabilityChip({ capability }: { capability: ExploreCapability }) {
  const meta: Record<ExploreCapability, { label: string; icon: typeof EyeIcon }> = {
    vision: { label: "Vision", icon: EyeIcon },
    tools: { label: "Tools", icon: WrenchIcon },
    reasoning: { label: "Reasoning", icon: LightbulbIcon },
    coding: { label: "Coding", icon: Code2Icon },
    embedding: { label: "Embeddings", icon: LayersIcon },
    audio: { label: "Audio", icon: AudioLinesIcon },
  };
  const { label, icon: Icon } = meta[capability];
  return (
    <span className="inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-ui-sm font-medium text-foreground">
      <Icon className="size-3.5 text-foreground-subtle" aria-hidden="true" />
      {label}
    </span>
  );
}

export function BrowseModelInspectorPane({
  result,
  curated,
  details,
  loadingDetails,
  detailsError,
  models,
  memoryTotalBytes,
  freeDiskBytes,
  logicalCoreCount,
  engine,
  estimateContext,
  onDetailsUpdated,
  onRequestLiveDetails,
  onInspectCuratedOnHub,
  onDownloadStarted,
}: {
  result: OrvletEngineSearchResult | null;
  curated: CuratedExploreEntry | null;
  details: OrvletEngineModelDetails | null;
  loadingDetails: boolean;
  detailsError: string | null;
  models: readonly OrvletEngineModel[];
  memoryTotalBytes: number | undefined;
  freeDiskBytes?: number;
  logicalCoreCount?: number;
  engine?: OrvletEngineSupervisorState;
  estimateContext: EstimateContext;
  onDetailsUpdated: (next: OrvletEngineModelDetails) => void;
  onRequestLiveDetails: () => void;
  onInspectCuratedOnHub: (id: string, source: OrvletEngineModelHubSource, format: "mlx" | "gguf") => void;
  onDownloadStarted: () => void;
}) {
  const platform = useOptionalPlatform();
  const evaluationService = useOptionalServices()?.evaluationService;
  const localEngineEndpoint =
    engine?.process === "running" && engine.port
      ? `http://127.0.0.1:${engine.port}/v1`
      : "http://127.0.0.1:8080/v1";

  const activeId = result?.id ?? curated?.id;
  if (!activeId) {
    return (
      <div className="flex h-full min-h-[26rem] flex-col items-center justify-center gap-2 rounded-xl border border-card-border bg-card p-6 text-center">
        <LayersIcon className="size-6 text-foreground-subtle" aria-hidden="true" />
        <p className="text-ui-base font-medium text-foreground">Select a model to inspect</p>
        <p className="max-w-sm text-ui-sm text-foreground-subtle">
          Search Hugging Face or ModelScope to browse live model cards, quantization variants, unified-memory fit, and READMEs.
        </p>
      </div>
    );
  }

  const source: OrvletEngineModelHubSource = result?.source ?? curated?.source ?? "huggingface";
  const format = result?.format ?? curated?.format ?? "mlx";
  const displayName = curated && !result ? curated.displayName : formatModelDisplayName(activeId);
  const verified = result
    ? isVerifiedPublisher(result.author, result.id)
    : isVerifiedPublisher(curated?.id.split("/")[0], curated?.id);
  const hubLabel = source === "modelscope" ? "ModelScope" : "Hugging Face";
  const webUrl = hubModelWebUrl(activeId, source);

  const downloads = details?.downloads ?? result?.downloads;
  const likes = details?.likes ?? result?.likes;
  const lastModified = details?.lastModified ?? result?.lastModified;
  const relativeAge = formatRelativeAge(lastModified);
  const license = details?.license ?? result?.license;
  const parameterCount = details?.parameterCount ?? result?.parameterCount ?? curated?.parameterCount;
  const paramLabel = formatParameterScale(parameterCount, activeId);
  const architecture =
    inferModelArchitecture({
      id: activeId,
      architecture: details?.architecture ?? result?.architecture ?? curated?.architecture,
      tags: result?.tags,
    }) ?? "transformer";
  const contextTokens = details?.contextTokens ?? result?.contextTokens ?? curated?.contextTokens;
  const capabilities = inferModelCapabilities({
    id: activeId,
    pipelineTag: details?.pipelineTag ?? result?.pipelineTag,
    tags: result?.tags,
    capabilities: details?.capabilities ?? result?.capabilities ?? curated?.capabilities,
  });

  const summary = result
    ? synthesizeSearchSummary(result, details)
    : curated?.summary ?? "";

  const previewFit = result
    ? searchFitInput(result, memoryTotalBytes, estimateContext)
    : fitInput(curated?.approxBytes, undefined, curated?.contextTokens, memoryTotalBytes);
  const activeFit = details
    ? detailsFitInput(details, details.variants[0], memoryTotalBytes, estimateContext)
    : previewFit;
  const activeEstimate = estimateModelFit(activeFit);
  const qualification =
    source === "huggingface" ? hf2000QualificationForRepository(activeId) : undefined;

  const openExternal = (url: string) => {
    void platform?.openExternal(url);
  };

  return (
    <div
      className="flex min-w-0 flex-col gap-4 rounded-xl border border-card-border bg-card p-4 lg:p-5"
      data-testid="model-explore-inspector"
      data-repository={activeId}
    >
      {/* Hero Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3.5">
          <ModelBrandTile label={activeId} size="lg" />
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="truncate text-ui-lg font-medium text-foreground">
                {displayName}
              </h3>
              {verified ? (
                <BadgeCheckIcon className="size-4 shrink-0 text-brand" aria-label="Verified publisher" />
              ) : null}
            </div>
            <p className="truncate font-mono text-ui-sm text-foreground-subtle">{activeId}</p>
          </div>
        </div>

        <Button
          type="button"
          size="sm"
          variant="outline"
          className="shrink-0"
          data-testid="model-explore-open-web"
          onClick={() => openExternal(webUrl)}
        >
          <HubMark source={source} className="size-3.5" />
          Open on web
          <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
        </Button>
      </div>

      {/* Stats & Provenance Strip */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-y border-border py-2 text-ui-sm text-foreground-subtle">
        {downloads !== undefined && downloads > 0 ? (
          <span className="inline-flex items-center gap-1 font-medium tabular-nums text-foreground/90">
            <DownloadIcon className="size-3.5 text-foreground-subtle" aria-hidden="true" />
            {formatExactCount(downloads)}
          </span>
        ) : null}
        {likes !== undefined && likes > 0 ? (
          <span className="inline-flex items-center gap-1 font-medium tabular-nums text-foreground/90">
            <StarIcon className="size-3.5 text-foreground-subtle" aria-hidden="true" />
            {formatExactCount(likes)}
          </span>
        ) : null}
        {curated && !result ? (
          <span className="rounded-md bg-surface px-1.5 py-0.5 font-medium text-foreground">
            {curated.roleBadge}
          </span>
        ) : null}
        <span className="inline-flex items-center gap-1.5 text-foreground-subtle">
          <HubMark source={source} className="size-3.5" />
          {hubLabel}
        </span>
        {relativeAge ? <span>Updated {relativeAge}</span> : null}
        {details?.revision ? (
          <span className="font-mono text-ui-sm" title={`Pinned commit ${details.revision}`}>
            @{details.revision.slice(0, 10)}
          </span>
        ) : null}
        <span>
          {license ? licenseLabel(license) : curated?.licenseName ?? "License checked on load"}
        </span>
      </div>

      {/* Download Options */}
      <BrowseInspectorDownloadCard
        key={`${source}:${activeId}:${format}`}
        repositoryId={activeId}
        source={source}
        format={format}
        quantizationLabel={result?.quantization ?? curated?.quantization}
        previewBytes={result?.weightBytes ?? curated?.approxBytes}
        previewFitInput={previewFit}
        details={details}
        loadingDetails={loadingDetails}
        detailsError={detailsError}
        models={models}
        memoryTotalBytes={memoryTotalBytes}
        freeDiskBytes={freeDiskBytes}
        logicalCoreCount={logicalCoreCount}
        engine={engine}
        estimateContext={estimateContext}
        parameterCount={parameterCount}
        onDetailsUpdated={onDetailsUpdated}
        onRequestLiveDetails={() => {
          if (result) {
            onRequestLiveDetails();
          } else if (curated) {
            onInspectCuratedOnHub(curated.id, curated.source, curated.format);
          }
        }}
        onDownloadStarted={onDownloadStarted}
      />

      {curated && !result && curated.modelScopeId ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface px-3 py-2 text-ui-sm">
          <span className="text-foreground-subtle">
            Also mirrored on <strong className="font-medium text-foreground">ModelScope</strong> as{" "}
            <code className="font-mono text-ui-sm">{curated.modelScopeId}</code>
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => onInspectCuratedOnHub(curated.modelScopeId!, "modelscope", curated.format)}
          >
            Inspect on ModelScope
          </Button>
        </div>
      ) : null}

      {qualification ? (
        <p
          className="rounded-lg bg-surface px-3 py-2 text-ui-sm text-foreground-subtle"
          data-testid="model-library-qualification-detail"
        >
          {describeHf2000Qualification(qualification)} Pinned audit revision{" "}
          <span className="font-mono">{qualification.revision.slice(0, 12)}</span>.
        </p>
      ) : null}

      {/* Details Section (flat hairline divider inside outer inspector card) */}
      <section className="space-y-3 border-t border-border pt-4" aria-label="Model details">
        <h4 className="text-ui-base font-medium text-foreground">Details</h4>
        <div className="space-y-3">
          {summary ? (
            <p className="text-ui-sm leading-relaxed text-foreground/90">{summary}</p>
          ) : null}

          <dl className="flex flex-wrap items-center gap-x-5 gap-y-2 text-ui-sm">
            {paramLabel ? (
              <div className="inline-flex items-center gap-1.5">
                <dt className="text-foreground-subtle">Parameters</dt>
                <dd className="font-mono font-medium text-foreground">{paramLabel}</dd>
              </div>
            ) : null}
            <div className="inline-flex items-center gap-1.5">
              <dt className="text-foreground-subtle">Architecture</dt>
              <dd className="font-mono font-medium text-foreground">{architecture}</dd>
            </div>
            <div className="inline-flex items-center gap-1.5">
              <dt className="text-foreground-subtle">Format</dt>
              <dd className="font-mono font-medium text-foreground">{format === "gguf" ? "GGUF" : "MLX"}</dd>
            </div>
            {contextTokens ? (
              <div className="inline-flex items-center gap-1.5">
                <dt className="text-foreground-subtle">Context</dt>
                <dd className="font-mono font-medium text-foreground">{formatTokens(contextTokens)}</dd>
              </div>
            ) : null}
          </dl>

          {capabilities.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="pr-1 text-ui-sm text-foreground-subtle">Capabilities</span>
              {capabilities.map((cap) => (
                <CapabilityChip key={cap} capability={cap} />
              ))}
            </div>
          ) : null}

          <ModelFiveAxisStrip fit={activeFit} estimate={activeEstimate} />
          <ToolProtocolEvalCard
            modelId={activeId}
            endpoint={localEngineEndpoint}
            {...(evaluationService?.runToolProtocolBenchmark
              ? {
                  onRunBenchmark: (input) =>
                    evaluationService.runToolProtocolBenchmark!(input),
                }
              : {})}
          />
        </div>
      </section>

      {/* Live README / Highlights Card */}
      <BrowseInspectorReadmeCard
        hubLabel={hubLabel}
        details={details}
        loadingDetails={loadingDetails}
        curated={curated}
        hasSearchResult={Boolean(result)}
        onRequestLiveDetails={onRequestLiveDetails}
        onInspectCuratedOnHub={onInspectCuratedOnHub}
        onOpenLink={openExternal}
      />
    </div>
  );
}
