// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pure model evaluation, multi-facet filtering, facet counting, and deterministic sorting for
 * Model library → Library (specs/model-library-ratings-sort-filter.md). No I/O, no React.
 */
import {
  estimateModelFit,
  formatModelDisplayName,
  type ModelFitEstimate,
  type ModelFitInput,
  type OrvletEngineModel,
} from "@orvlet/shared";
import { modelAnswersDecisions } from "./modelKind.js";
import {
  computeModelRatingScores,
  isModelLicenseStated,
  isModelOpenLicense,
  isModelVerifiedTrust,
  parseQuantizationBucket,
  type ModelRatingScores,
  type ModelSignatureStatus,
} from "./modelLibraryRatings.js";
import {
  formatLabel,
  libraryFitInput,
  licenseLabel,
  sourceLabel,
  type EstimateContext,
} from "./modelLibraryShared.js";
import {
  BASE_FORMAT_FILTER_OPTIONS,
  BASE_SOURCE_FILTER_OPTIONS,
  CAPABILITY_FILTER_OPTIONS,
  CONTEXT_FILTER_OPTIONS,
  KIND_FILTER_OPTIONS,
  type CapabilityFilterValue,
  type ContextMinValue,
  type FacetOption,
  type FitFilterValue,
  type KindFilterValue,
  type LibraryFacetCatalog,
  type LibraryFilterState,
  type LibrarySortDirection,
  type LibrarySortKey,
  type QuantizationFilterValue,
  type SizeFilterValue,
  type StatusFilterValue,
  type TrustFilterValue,
} from "./modelLibraryFacets.js";

export * from "./modelLibraryFacets.js";

const GIB = 1024 ** 3;

export interface EvaluatedLibraryModel {
  readonly model: OrvletEngineModel;
  readonly displayName: string;
  readonly loaded: boolean;
  readonly fitInput: ModelFitInput;
  readonly estimate: ModelFitEstimate;
  readonly scores: ModelRatingScores;
  readonly quantizationBucket: QuantizationFilterValue | null;
  readonly sizeBucket: SizeFilterValue | null;
  readonly formatNormalized: string;
  readonly sourceNormalized: string;
  readonly capabilitySet: ReadonlySet<string>;
  readonly openLicense: boolean;
  readonly licenseStated: boolean;
  readonly verifiedTrust: boolean;
}

export function sizeBucketForBytes(sizeBytes: number | null | undefined): SizeFilterValue | null {
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes <= 0) return null;
  if (sizeBytes < 2 * GIB) return "under-2gb";
  if (sizeBytes < 8 * GIB) return "2-8gb";
  if (sizeBytes < 25 * GIB) return "8-25gb";
  if (sizeBytes < 64 * GIB) return "25-64gb";
  return "over-64gb";
}

export function evaluateLibraryModels({
  models,
  memoryTotalBytes,
  estimateContext,
  loadedId,
  signatureStatuses,
}: {
  models: readonly OrvletEngineModel[];
  memoryTotalBytes: number | undefined;
  estimateContext: EstimateContext;
  loadedId: string | undefined;
  signatureStatuses?: Readonly<Record<string, ModelSignatureStatus>>;
}): EvaluatedLibraryModel[] {
  return models.map((model) => {
    const fitInput = libraryFitInput(model, memoryTotalBytes, estimateContext);
    const estimate = estimateModelFit(fitInput);
    const signatureStatus = signatureStatuses?.[model.id];
    const scores = computeModelRatingScores({ fit: fitInput, estimate, model, signatureStatus });
    const capabilitySet = new Set((model.capabilities ?? []).map((cap) => cap.trim().toLowerCase()));
    return {
      model,
      displayName: formatModelDisplayName(model.name || model.id),
      loaded: model.id === loadedId,
      fitInput,
      estimate,
      scores,
      quantizationBucket: parseQuantizationBucket(model),
      sizeBucket: sizeBucketForBytes(model.sizeBytes),
      formatNormalized: model.format.trim().toLowerCase(),
      sourceNormalized: model.source.trim().toLowerCase(),
      capabilitySet,
      openLicense: isModelOpenLicense(model.license),
      licenseStated: isModelLicenseStated(model.license),
      verifiedTrust: isModelVerifiedTrust(model, signatureStatus),
    };
  });
}

function hasAudioCapability(entry: EvaluatedLibraryModel): boolean {
  return entry.capabilitySet.has("audio") || entry.capabilitySet.has("speech") || entry.capabilitySet.has("transcription");
}

function matchesKind(entry: EvaluatedLibraryModel, kind: KindFilterValue): boolean {
  if (kind === "chat") return entry.model.kind === "chat";
  if (kind === "embedding") return entry.model.kind === "embedding";
  if (kind === "image") return entry.model.kind === "image" || entry.model.kind === "image-control";
  if (kind === "audio") {
    return (
      entry.model.kind !== "chat" &&
      entry.model.kind !== "embedding" &&
      entry.model.kind !== "image" &&
      entry.model.kind !== "image-control" &&
      hasAudioCapability(entry)
    );
  }
  return (
    entry.model.kind !== "chat" &&
    entry.model.kind !== "embedding" &&
    entry.model.kind !== "image" &&
    entry.model.kind !== "image-control" &&
    !hasAudioCapability(entry)
  );
}

function matchesCapability(entry: EvaluatedLibraryModel, capability: CapabilityFilterValue): boolean {
  if (capability === "audio") return hasAudioCapability(entry);
  if (capability === "decisions") return modelAnswersDecisions(entry.model.kind);
  if (capability === "speculation") return entry.model.mtp === true || Boolean(entry.model.accelerationComponents?.length);
  return entry.capabilitySet.has(capability);
}

function matchesStatus(entry: EvaluatedLibraryModel, status: StatusFilterValue): boolean {
  if (status === "loaded") return entry.loaded;
  if (status === "supported") return entry.model.kind !== "unsupported";
  return entry.model.kind === "unsupported";
}

function matchesTrust(entry: EvaluatedLibraryModel, trust: TrustFilterValue): boolean {
  if (trust === "open-license") return entry.openLicense;
  if (trust === "license-stated") return entry.licenseStated;
  return entry.verifiedTrust;
}

function matchesSearchText(entry: EvaluatedLibraryModel, needle: string): boolean {
  if (!needle) return true;
  const { model } = entry;
  return [
    model.id,
    model.name,
    entry.displayName,
    model.repository ?? "",
    model.quantization ?? "",
    model.format,
    formatLabel(model.format),
    model.source,
    sourceLabel(model.source),
    licenseLabel(model.license),
    model.license?.id ?? "",
  ].some((text) => text.toLowerCase().includes(needle));
}

export function matchesLibraryFilters(
  entry: EvaluatedLibraryModel,
  filters: LibraryFilterState,
  searchQuery: string,
): boolean {
  if (!matchesSearchText(entry, searchQuery.trim().toLowerCase())) return false;
  if (filters.fit.length > 0 && !filters.fit.includes(entry.estimate.level as FitFilterValue)) return false;
  if (filters.status.length > 0 && !filters.status.some((status) => matchesStatus(entry, status))) return false;
  if (filters.format.length > 0 && !filters.format.includes(entry.formatNormalized)) return false;
  if (filters.kind.length > 0 && !filters.kind.some((kind) => matchesKind(entry, kind))) return false;
  if (filters.capability.length > 0 && !filters.capability.every((cap) => matchesCapability(entry, cap))) return false;
  if (
    filters.quantization.length > 0 &&
    (entry.quantizationBucket === null || !filters.quantization.includes(entry.quantizationBucket))
  ) {
    return false;
  }
  if (filters.size.length > 0 && (entry.sizeBucket === null || !filters.size.includes(entry.sizeBucket))) return false;
  if (
    filters.minContext !== null &&
    (entry.scores.effectiveContextTokens === null || entry.scores.effectiveContextTokens < filters.minContext)
  ) {
    return false;
  }
  if (filters.source.length > 0 && !filters.source.includes(entry.sourceNormalized)) return false;
  if (filters.trust.length > 0 && !filters.trust.every((trust) => matchesTrust(entry, trust))) return false;
  return true;
}

function numericMetricValue(entry: EvaluatedLibraryModel, key: Exclude<LibrarySortKey, "default" | "name">): number | null {
  if (key === "size") return entry.model.sizeBytes > 0 ? entry.model.sizeBytes : null;
  if (key === "contextLength") return entry.scores.effectiveContextTokens;
  return entry.scores[key];
}

function compareNullableDesc(a: number | null, b: number | null): number {
  if (a !== null && b === null) return -1;
  if (a === null && b !== null) return 1;
  if (a !== null && b !== null && a !== b) return b - a;
  return 0;
}

function compareTieBreakers(a: EvaluatedLibraryModel, b: EvaluatedLibraryModel, primaryKey: LibrarySortKey): number {
  if (a.loaded !== b.loaded) return a.loaded ? -1 : 1;
  if (primaryKey !== "overall") {
    const overallCmp = compareNullableDesc(a.scores.overall, b.scores.overall);
    if (overallCmp !== 0) return overallCmp;
  } else {
    for (const pillar of ["intelligence", "fit", "speed", "fidelity"] as const) {
      const cmp = compareNullableDesc(a.scores[pillar], b.scores[pillar]);
      if (cmp !== 0) return cmp;
    }
  }
  return (
    a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base", numeric: true }) ||
    a.model.id.localeCompare(b.model.id)
  );
}

export function sortEvaluatedLibraryModels(
  entries: readonly EvaluatedLibraryModel[],
  sortKey: LibrarySortKey,
  direction: LibrarySortDirection,
): EvaluatedLibraryModel[] {
  const dir = direction === "asc" ? 1 : -1;
  return [...entries].sort((a, b) => {
    if (sortKey === "default") {
      if (a.loaded !== b.loaded) return a.loaded ? -1 : 1;
      const aChat = a.model.kind === "chat";
      const bChat = b.model.kind === "chat";
      if (aChat !== bChat) return aChat ? -1 : 1;
      return a.model.name.localeCompare(b.model.name) || a.model.id.localeCompare(b.model.id);
    }
    if (sortKey === "name") {
      const nameCmp = a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base", numeric: true });
      return (nameCmp !== 0 ? nameCmp : a.model.id.localeCompare(b.model.id)) * dir;
    }
    const valA = numericMetricValue(a, sortKey);
    const valB = numericMetricValue(b, sortKey);
    if (valA !== null && valB === null) return -1;
    if (valA === null && valB !== null) return 1;
    if (valA !== null && valB !== null && valA !== valB) return (valA - valB) * dir;
    return compareTieBreakers(a, b, sortKey);
  });
}

export function buildLibraryFacetCatalog(
  entries: readonly EvaluatedLibraryModel[],
  context?: { filters?: LibraryFilterState; searchQuery?: string },
): LibraryFacetCatalog {
  const formatKnown = new Set(BASE_FORMAT_FILTER_OPTIONS.map((o) => o.value));
  const extraFormats: FacetOption<string>[] = [];
  const sourceKnown = new Set(BASE_SOURCE_FILTER_OPTIONS.map((o) => o.value));
  const extraSources: FacetOption<string>[] = [];

  for (const entry of entries) {
    if (entry.formatNormalized && !formatKnown.has(entry.formatNormalized)) {
      formatKnown.add(entry.formatNormalized);
      extraFormats.push({ value: entry.formatNormalized, label: formatLabel(entry.model.format) });
    }
    if (entry.sourceNormalized && !sourceKnown.has(entry.sourceNormalized)) {
      sourceKnown.add(entry.sourceNormalized);
      extraSources.push({ value: entry.sourceNormalized, label: sourceLabel(entry.model.source) });
    }
  }

  const fit: Record<FitFilterValue, number> = { fits: 0, tight: 0, "too-large": 0 };
  const status: Record<StatusFilterValue, number> = { loaded: 0, supported: 0, unsupported: 0 };
  const format: Record<string, number> = Object.fromEntries(
    [...BASE_FORMAT_FILTER_OPTIONS, ...extraFormats].map((o) => [o.value, 0]),
  );
  const kind: Record<KindFilterValue, number> = { chat: 0, embedding: 0, image: 0, audio: 0, other: 0 };
  const capability: Record<CapabilityFilterValue, number> = {
    tools: 0,
    reasoning: 0,
    vision: 0,
    audio: 0,
    decisions: 0,
    speculation: 0,
  };
  const quantization: Record<QuantizationFilterValue, number> = { "2-3bit": 0, "4bit": 0, "5-6bit": 0, "8bit": 0, "16bit": 0 };
  const size: Record<SizeFilterValue, number> = { "under-2gb": 0, "2-8gb": 0, "8-25gb": 0, "25-64gb": 0, "over-64gb": 0 };
  const minContext: Record<ContextMinValue, number> = { 32_768: 0, 131_072: 0, 262_144: 0 };
  const source: Record<string, number> = Object.fromEntries(
    [...BASE_SOURCE_FILTER_OPTIONS, ...extraSources].map((o) => [o.value, 0]),
  );
  const trust: Record<TrustFilterValue, number> = { "open-license": 0, "license-stated": 0, "signed-verified": 0 };

  const activeFilters = context?.filters;
  const searchQuery = context?.searchQuery ?? "";
  const hasContext = Boolean(
    searchQuery.trim() ||
      (activeFilters &&
        (activeFilters.fit.length > 0 ||
          activeFilters.status.length > 0 ||
          activeFilters.format.length > 0 ||
          activeFilters.kind.length > 0 ||
          activeFilters.capability.length > 0 ||
          activeFilters.quantization.length > 0 ||
          activeFilters.size.length > 0 ||
          activeFilters.minContext !== null ||
          activeFilters.source.length > 0 ||
          activeFilters.trust.length > 0)),
  );

  // Disjunctive faceting: OR-within-group facets exclude only their own active group; AND-within-group
  // facets (capability, trust) reflect the exact intersection with all active filters.
  const entriesFor = (omit?: keyof LibraryFilterState): readonly EvaluatedLibraryModel[] => {
    if (!hasContext || !activeFilters) return entries;
    const relaxed: LibraryFilterState = omit
      ? { ...activeFilters, [omit]: omit === "minContext" ? null : [] }
      : activeFilters;
    return entries.filter((entry) => matchesLibraryFilters(entry, relaxed, searchQuery));
  };

  for (const entry of entriesFor("fit")) {
    if (entry.estimate.level === "fits" || entry.estimate.level === "tight" || entry.estimate.level === "too-large") {
      fit[entry.estimate.level] += 1;
    }
  }
  for (const entry of entriesFor("status")) {
    if (entry.loaded) status.loaded += 1;
    status[entry.model.kind === "unsupported" ? "unsupported" : "supported"] += 1;
  }
  for (const entry of entriesFor("format")) {
    if (entry.formatNormalized) {
      format[entry.formatNormalized] = (format[entry.formatNormalized] ?? 0) + 1;
    }
  }
  for (const entry of entriesFor("kind")) {
    for (const option of KIND_FILTER_OPTIONS) if (matchesKind(entry, option.value)) kind[option.value] += 1;
  }
  for (const entry of entriesFor()) {
    for (const option of CAPABILITY_FILTER_OPTIONS) if (matchesCapability(entry, option.value)) capability[option.value] += 1;
    if (entry.openLicense) trust["open-license"] += 1;
    if (entry.licenseStated) trust["license-stated"] += 1;
    if (entry.verifiedTrust) trust["signed-verified"] += 1;
  }
  for (const entry of entriesFor("quantization")) {
    if (entry.quantizationBucket) quantization[entry.quantizationBucket] += 1;
  }
  for (const entry of entriesFor("size")) {
    if (entry.sizeBucket) size[entry.sizeBucket] += 1;
  }
  for (const entry of entriesFor("minContext")) {
    for (const option of CONTEXT_FILTER_OPTIONS) {
      if (entry.scores.effectiveContextTokens !== null && entry.scores.effectiveContextTokens >= option.value) {
        minContext[option.value] += 1;
      }
    }
  }
  for (const entry of entriesFor("source")) {
    if (entry.sourceNormalized) {
      source[entry.sourceNormalized] = (source[entry.sourceNormalized] ?? 0) + 1;
    }
  }

  return {
    formatOptions: [...BASE_FORMAT_FILTER_OPTIONS, ...extraFormats],
    sourceOptions: [...BASE_SOURCE_FILTER_OPTIONS, ...extraSources],
    counts: { fit, status, format, kind, capability, quantization, size, minContext, source, trust },
  };
}
