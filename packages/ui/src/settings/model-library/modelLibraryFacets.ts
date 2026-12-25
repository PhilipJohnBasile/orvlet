// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Facet definitions, sort option catalog, option counts, and active filter pill projections for
 * Model library → Library (specs/model-library-ratings-sort-filter.md). Pure, no I/O, no React.
 */
import type { ModelRatingAxis, QuantizationBucket } from "./modelLibraryRatings.js";
import { formatLabel, sourceLabel } from "./modelLibraryShared.js";

export type LibrarySortKey = "default" | ModelRatingAxis | "size" | "contextLength" | "name";
export type LibrarySortDirection = "asc" | "desc";

export interface LibrarySortOption {
  readonly key: LibrarySortKey;
  readonly label: string;
  readonly group: "default" | "rating" | "metadata";
  readonly defaultDirection: LibrarySortDirection;
}

export const LIBRARY_SORT_OPTIONS: readonly LibrarySortOption[] = [
  { key: "default", label: "Default", group: "default", defaultDirection: "asc" },
  { key: "overall", label: "Overall", group: "rating", defaultDirection: "desc" },
  { key: "intelligence", label: "Intelligence", group: "rating", defaultDirection: "desc" },
  { key: "speed", label: "Speed", group: "rating", defaultDirection: "desc" },
  { key: "speculation", label: "Speculation", group: "rating", defaultDirection: "desc" },
  { key: "fit", label: "RAM fit", group: "rating", defaultDirection: "desc" },
  { key: "fidelity", label: "Fidelity", group: "rating", defaultDirection: "desc" },
  { key: "context", label: "Context rating", group: "rating", defaultDirection: "desc" },
  { key: "efficiency", label: "Efficiency", group: "rating", defaultDirection: "desc" },
  { key: "capabilities", label: "Capabilities", group: "rating", defaultDirection: "desc" },
  { key: "trust", label: "Trust", group: "rating", defaultDirection: "desc" },
  { key: "size", label: "Size", group: "metadata", defaultDirection: "asc" },
  { key: "contextLength", label: "Context length", group: "metadata", defaultDirection: "desc" },
  { key: "name", label: "Name", group: "metadata", defaultDirection: "asc" },
];

const SORT_OPTION_MAP: Readonly<Record<LibrarySortKey, LibrarySortOption>> = Object.fromEntries(
  LIBRARY_SORT_OPTIONS.map((option) => [option.key, option]),
) as Readonly<Record<LibrarySortKey, LibrarySortOption>>;

const RATING_SORT_KEYS = new Set<string>(
  LIBRARY_SORT_OPTIONS.filter((option) => option.group === "rating").map((option) => option.key),
);

export function isRatingSortKey(key: LibrarySortKey): key is ModelRatingAxis {
  return RATING_SORT_KEYS.has(key);
}

export function defaultLibrarySortDirection(key: LibrarySortKey): LibrarySortDirection {
  return SORT_OPTION_MAP[key]?.defaultDirection ?? "desc";
}

export function sortDirectionLabel(key: LibrarySortKey, direction: LibrarySortDirection): string {
  if (key === "default") return "Fixed order";
  if (key === "name") return direction === "asc" ? "A to Z" : "Z to A";
  if (key === "size") return direction === "asc" ? "Small to large" : "Large to small";
  return direction === "desc" ? "High to low" : "Low to high";
}

export type FitFilterValue = "fits" | "tight" | "too-large";
export type StatusFilterValue = "loaded" | "supported" | "unsupported";
export type KindFilterValue = "chat" | "embedding" | "image" | "audio" | "other";
export type CapabilityFilterValue = "tools" | "reasoning" | "vision" | "audio" | "decisions" | "speculation";
export type QuantizationFilterValue = QuantizationBucket;
export type SizeFilterValue = "under-2gb" | "2-8gb" | "8-25gb" | "25-64gb" | "over-64gb";
export type ContextMinValue = 32_768 | 131_072 | 262_144;
export type TrustFilterValue = "open-license" | "license-stated" | "signed-verified";

export interface LibraryFilterState {
  readonly fit: readonly FitFilterValue[];
  readonly status: readonly StatusFilterValue[];
  readonly format: readonly string[];
  readonly kind: readonly KindFilterValue[];
  readonly capability: readonly CapabilityFilterValue[];
  readonly quantization: readonly QuantizationFilterValue[];
  readonly size: readonly SizeFilterValue[];
  readonly minContext: ContextMinValue | null;
  readonly source: readonly string[];
  readonly trust: readonly TrustFilterValue[];
}

export const EMPTY_LIBRARY_FILTERS: LibraryFilterState = {
  fit: [],
  status: [],
  format: [],
  kind: [],
  capability: [],
  quantization: [],
  size: [],
  minContext: null,
  source: [],
  trust: [],
};

export interface FacetOption<T extends string | number = string> {
  readonly value: T;
  readonly label: string;
  readonly title?: string;
}

export const FIT_FILTER_OPTIONS: readonly FacetOption<FitFilterValue>[] = [
  { value: "fits", label: "Fits this Mac" },
  { value: "tight", label: "Tight fit" },
  { value: "too-large", label: "Too large" },
];

export const STATUS_FILTER_OPTIONS: readonly FacetOption<StatusFilterValue>[] = [
  { value: "loaded", label: "Loaded" },
  { value: "supported", label: "Supported" },
  { value: "unsupported", label: "Not supported" },
];

export const BASE_FORMAT_FILTER_OPTIONS: readonly FacetOption<string>[] = [
  { value: "mlx", label: "MLX" },
  { value: "gguf", label: "GGUF" },
  { value: "safetensors", label: "Safetensors" },
  { value: "coreml", label: "CoreML" },
  { value: "diffusers", label: "Diffusers" },
];

export const KIND_FILTER_OPTIONS: readonly FacetOption<KindFilterValue>[] = [
  { value: "chat", label: "Chat" },
  { value: "embedding", label: "Embeddings" },
  { value: "image", label: "Images" },
  { value: "audio", label: "Audio / Speech" },
  { value: "other", label: "Other", title: "Models outside chat, embeddings, image, and audio kinds (including unsupported entries)" },
];

export const CAPABILITY_FILTER_OPTIONS: readonly FacetOption<CapabilityFilterValue>[] = [
  { value: "tools", label: "Tools" },
  { value: "reasoning", label: "Reasoning" },
  { value: "vision", label: "Vision" },
  { value: "audio", label: "Audio" },
  {
    value: "decisions",
    label: "Structured output",
    title: "Answers yes/no and closed-choice decisions with confidence through /v1/decisions",
  },
  {
    value: "speculation",
    label: "Fast decode (MTP)",
    title: "Supports multi-token prediction or speculative draft decoding for faster replies",
  },
];

export const QUANTIZATION_FILTER_OPTIONS: readonly FacetOption<QuantizationFilterValue>[] = [
  { value: "2-3bit", label: "2–3-bit" },
  { value: "4bit", label: "4-bit" },
  { value: "5-6bit", label: "5–6-bit" },
  { value: "8bit", label: "8-bit" },
  { value: "16bit", label: "16-bit (FP16/BF16)" },
];

export const SIZE_FILTER_OPTIONS: readonly FacetOption<SizeFilterValue>[] = [
  { value: "under-2gb", label: "< 2 GB" },
  { value: "2-8gb", label: "2–8 GB" },
  { value: "8-25gb", label: "8–25 GB" },
  { value: "25-64gb", label: "25–64 GB" },
  { value: "over-64gb", label: "> 64 GB" },
];

export const CONTEXT_FILTER_OPTIONS: readonly FacetOption<ContextMinValue>[] = [
  { value: 32_768, label: "≥ 32K" },
  { value: 131_072, label: "≥ 128K" },
  { value: 262_144, label: "≥ 256K" },
];

export const BASE_SOURCE_FILTER_OPTIONS: readonly FacetOption<string>[] = [
  { value: "orvlet", label: "Managed / Orvlet" },
  { value: "library", label: "Library folder" },
  { value: "huggingface", label: "Hugging Face cache" },
  { value: "lmstudio", label: "LM Studio" },
  { value: "ollama", label: "Ollama" },
];

export const TRUST_FILTER_OPTIONS: readonly FacetOption<TrustFilterValue>[] = [
  { value: "open-license", label: "Open license", title: "Permissive open licenses (Apache, MIT, BSD, ISC, etc.)" },
  { value: "license-stated", label: "License stated", title: "Model card or download record declares a license" },
  {
    value: "signed-verified",
    label: "Signed / Verified",
    title: "Trusted publisher signature or checksum-verified Orvlet install",
  },
];

export interface LibraryFacetCatalog {
  readonly formatOptions: readonly FacetOption<string>[];
  readonly sourceOptions: readonly FacetOption<string>[];
  readonly counts: {
    readonly fit: Readonly<Record<FitFilterValue, number>>;
    readonly status: Readonly<Record<StatusFilterValue, number>>;
    readonly format: Readonly<Record<string, number>>;
    readonly kind: Readonly<Record<KindFilterValue, number>>;
    readonly capability: Readonly<Record<CapabilityFilterValue, number>>;
    readonly quantization: Readonly<Record<QuantizationFilterValue, number>>;
    readonly size: Readonly<Record<SizeFilterValue, number>>;
    readonly minContext: Readonly<Record<ContextMinValue, number>>;
    readonly source: Readonly<Record<string, number>>;
    readonly trust: Readonly<Record<TrustFilterValue, number>>;
  };
}

export type ActiveFilterFacetKey = keyof LibraryFilterState;

export interface ActiveFilterPill {
  readonly facet: ActiveFilterFacetKey;
  readonly value: string;
  readonly label: string;
}

export function toggleArrayFilter<T extends string>(current: readonly T[], value: T): readonly T[] {
  return current.includes(value) ? current.filter((item) => item !== value) : [...current, value];
}

export function countActiveLibraryFilters(filters: LibraryFilterState): number {
  return (
    filters.fit.length +
    filters.status.length +
    filters.format.length +
    filters.kind.length +
    filters.capability.length +
    filters.quantization.length +
    filters.size.length +
    (filters.minContext !== null ? 1 : 0) +
    filters.source.length +
    filters.trust.length
  );
}

export function hasActiveLibraryFilters(filters: LibraryFilterState, searchQuery = ""): boolean {
  return searchQuery.trim().length > 0 || countActiveLibraryFilters(filters) > 0;
}

function optionLabel<T extends string | number>(options: readonly FacetOption<T>[], value: T, fallback: string): string {
  return options.find((option) => option.value === value)?.label ?? fallback;
}

export function activeLibraryFilterPills(
  filters: LibraryFilterState,
  catalog?: Pick<LibraryFacetCatalog, "formatOptions" | "sourceOptions">,
): ActiveFilterPill[] {
  const pills: ActiveFilterPill[] = [];
  const push = <T extends string>(facet: Exclude<ActiveFilterFacetKey, "minContext">, values: readonly T[], options: readonly FacetOption<T>[], fallback?: (v: T) => string) => {
    for (const value of values) {
      pills.push({ facet, value, label: optionLabel(options, value, fallback ? fallback(value) : value) });
    }
  };
  push("fit", filters.fit, FIT_FILTER_OPTIONS);
  push("status", filters.status, STATUS_FILTER_OPTIONS);
  push("format", filters.format, catalog?.formatOptions ?? BASE_FORMAT_FILTER_OPTIONS, formatLabel);
  push("kind", filters.kind, KIND_FILTER_OPTIONS);
  push("capability", filters.capability, CAPABILITY_FILTER_OPTIONS);
  push("quantization", filters.quantization, QUANTIZATION_FILTER_OPTIONS);
  push("size", filters.size, SIZE_FILTER_OPTIONS);
  if (filters.minContext !== null) {
    pills.push({
      facet: "minContext",
      value: String(filters.minContext),
      label: `Context ${optionLabel(CONTEXT_FILTER_OPTIONS, filters.minContext, String(filters.minContext))}`,
    });
  }
  push("source", filters.source, catalog?.sourceOptions ?? BASE_SOURCE_FILTER_OPTIONS, sourceLabel);
  push("trust", filters.trust, TRUST_FILTER_OPTIONS);
  return pills;
}

export function removeLibraryFilterPill(filters: LibraryFilterState, pill: ActiveFilterPill): LibraryFilterState {
  switch (pill.facet) {
    case "minContext":
      return { ...filters, minContext: null };
    case "fit":
      return { ...filters, fit: toggleArrayFilter(filters.fit, pill.value as FitFilterValue) };
    case "status":
      return { ...filters, status: toggleArrayFilter(filters.status, pill.value as StatusFilterValue) };
    case "format":
      return { ...filters, format: toggleArrayFilter(filters.format, pill.value) };
    case "kind":
      return { ...filters, kind: toggleArrayFilter(filters.kind, pill.value as KindFilterValue) };
    case "capability":
      return { ...filters, capability: toggleArrayFilter(filters.capability, pill.value as CapabilityFilterValue) };
    case "quantization":
      return { ...filters, quantization: toggleArrayFilter(filters.quantization, pill.value as QuantizationFilterValue) };
    case "size":
      return { ...filters, size: toggleArrayFilter(filters.size, pill.value as SizeFilterValue) };
    case "source":
      return { ...filters, source: toggleArrayFilter(filters.source, pill.value) };
    case "trust":
      return { ...filters, trust: toggleArrayFilter(filters.trust, pill.value as TrustFilterValue) };
  }
}
