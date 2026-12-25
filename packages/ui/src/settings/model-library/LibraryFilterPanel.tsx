// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Sort controls, active-filter summary pills, and collapsible multi-facet filter panel for
 * Model library → Library (specs/model-library-ratings-sort-filter.md).
 */
import { useState } from "react";
import { ArrowDownWideNarrowIcon, ArrowUpNarrowWideIcon, CheckIcon, ChevronDownIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import {
  CAPABILITY_FILTER_OPTIONS,
  CONTEXT_FILTER_OPTIONS,
  FIT_FILTER_OPTIONS,
  KIND_FILTER_OPTIONS,
  LIBRARY_SORT_OPTIONS,
  QUANTIZATION_FILTER_OPTIONS,
  SIZE_FILTER_OPTIONS,
  sortDirectionLabel,
  STATUS_FILTER_OPTIONS,
  toggleArrayFilter,
  TRUST_FILTER_OPTIONS,
  type ActiveFilterPill,
  type FacetOption,
  type LibraryFacetCatalog,
  type LibraryFilterState,
  type LibrarySortDirection,
  type LibrarySortKey,
} from "./modelLibrarySortFilter.js";

const DEFAULT_SORTS = LIBRARY_SORT_OPTIONS.filter((option) => option.group === "default");
const RATING_SORTS = LIBRARY_SORT_OPTIONS.filter((option) => option.group === "rating");
const METADATA_SORTS = LIBRARY_SORT_OPTIONS.filter((option) => option.group === "metadata");
const SUPPORT_STATUS_OPTIONS = STATUS_FILTER_OPTIONS.filter((option) => option.value !== "loaded");
const RUNTIME_STATUS_OPTIONS = STATUS_FILTER_OPTIONS.filter((option) => option.value === "loaded");

export function LibrarySortControls({
  sortKey,
  direction,
  onSortKeyChange,
  onToggleDirection,
}: {
  sortKey: LibrarySortKey;
  direction: LibrarySortDirection;
  onSortKeyChange: (next: LibrarySortKey) => void;
  onToggleDirection: () => void;
}) {
  const dirLabel = sortDirectionLabel(sortKey, direction);
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
      <Select value={sortKey} onValueChange={(value) => onSortKeyChange(value as LibrarySortKey)}>
        <SelectTrigger
          variant="outline"
          aria-label="Sort models by"
          className="w-[8.5rem] max-w-full min-w-0"
          data-testid="model-library-sort"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
            <span className="text-foreground-subtle">Sort:</span>
            <SelectValue />
          </span>
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {DEFAULT_SORTS.map((option) => (
              <SelectItem key={option.key} value={option.key} data-testid={`model-library-sort-option-${option.key}`}>
                {option.label}
              </SelectItem>
            ))}
          </SelectGroup>
          <SelectSeparator />
          <SelectGroup>
            <SelectLabel className="py-1 text-ui-sm font-medium text-foreground-subtle">Ratings</SelectLabel>
            {RATING_SORTS.map((option) => (
              <SelectItem key={option.key} value={option.key} data-testid={`model-library-sort-option-${option.key}`}>
                {option.label}
              </SelectItem>
            ))}
          </SelectGroup>
          <SelectSeparator />
          <SelectGroup>
            <SelectLabel className="py-1 text-ui-sm font-medium text-foreground-subtle">Model info</SelectLabel>
            {METADATA_SORTS.map((option) => (
              <SelectItem key={option.key} value={option.key} data-testid={`model-library-sort-option-${option.key}`}>
                {option.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      {sortKey !== "default" ? (
        <Button
          type="button"
          variant="outline"
          size="default"
          onClick={onToggleDirection}
          aria-label={`Sort direction: ${dirLabel}`}
          title={`Flip sort order (${dirLabel})`}
          data-testid="model-library-sort-direction"
          data-direction={direction}
        >
          {direction === "desc" ? (
            <ArrowDownWideNarrowIcon className="size-3.5" aria-hidden="true" />
          ) : (
            <ArrowUpNarrowWideIcon className="size-3.5" aria-hidden="true" />
          )}
          <span className="text-ui-base">{dirLabel}</span>
        </Button>
      ) : null}
    </div>
  );
}

export function LibraryActiveFilterPills({
  pills,
  showClearAll = true,
  onRemovePill,
  onClearAll,
}: {
  pills: readonly ActiveFilterPill[];
  showClearAll?: boolean;
  onRemovePill: (pill: ActiveFilterPill) => void;
  onClearAll: () => void;
}) {
  if (pills.length === 0) return null;
  return (
    <div
      className="flex flex-wrap items-center gap-1.5"
      aria-label="Active filters"
      data-testid="model-library-active-filters"
    >
      {pills.map((pill) => (
        <Button
          key={`${pill.facet}:${pill.value}`}
          type="button"
          size="xs"
          variant="selected"
          onClick={() => onRemovePill(pill)}
          aria-label={`Remove ${pill.label} filter`}
          data-testid={`model-library-active-filter-${pill.facet}-${pill.value}`}
        >
          <span className="text-ui-sm">{pill.label}</span>
          <XIcon className="size-3 text-foreground-subtle" aria-hidden="true" />
        </Button>
      ))}
      {showClearAll ? (
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          onClick={onClearAll}
          data-testid="model-library-clear-filters"
        >
          <span className="text-ui-sm">Clear filters</span>
        </Button>
      ) : null}
    </div>
  );
}

function FacetChipRow<T extends string | number>({
  facetId,
  label,
  options,
  selected,
  counts,
  showEmpty = false,
  onToggle,
}: {
  facetId: string;
  label: string;
  options: readonly FacetOption<T>[];
  selected: readonly T[];
  counts: Readonly<Record<string | number, number>>;
  showEmpty?: boolean;
  onToggle: (value: T) => void;
}) {
  const availableOptions = options.filter((option) => selected.includes(option.value) || (counts[option.value] ?? 0) > 0);
  const emptyOptions = options.filter((option) => !selected.includes(option.value) && (counts[option.value] ?? 0) === 0);
  const orderedOptions = showEmpty || availableOptions.length === 0 ? [...availableOptions, ...emptyOptions] : availableOptions;
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="text-ui-base font-semibold text-foreground">{label}</div>
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={label}>
        {orderedOptions.map((option) => {
          const active = selected.includes(option.value);
          const count = counts[option.value] ?? 0;
          const zero = count === 0 && !active;
          return (
            <Button
              key={String(option.value)}
              type="button"
              size="xs"
              variant={active ? "selected" : "outline"}
              disabled={zero}
              className={
                active
                  ? "gap-2 px-2.5 font-semibold"
                  : zero
                    ? "gap-2 px-2.5 disabled:border-border-hover dark:disabled:border-border disabled:bg-surface dark:disabled:bg-panel disabled:font-normal disabled:text-foreground-subtlest dark:disabled:text-foreground-subtlest/72 disabled:shadow-none disabled:opacity-100"
                    : "gap-2 border-border-hover bg-surface/65 px-2.5 font-normal text-foreground shadow-none hover:border-input-border hover:bg-hover dark:bg-secondary/50"
              }
              aria-label={`${option.label} (${count})`}
              aria-pressed={active}
              title={option.title}
              data-testid={`model-library-filter-chip-${facetId}-${option.value}`}
              onClick={() => onToggle(option.value)}
            >
              <span className="inline-flex items-center gap-1">
                {active ? <CheckIcon className="size-3 text-brand" aria-hidden="true" /> : null}
                <span>{option.label}</span>
              </span>
              <span
                className={
                  active
                    ? "font-mono text-ui-xs font-normal tabular-nums text-foreground-subtle"
                    : "font-mono text-ui-xs font-normal tabular-nums text-foreground-subtlest"
                }
              >
                {count}
              </span>
            </Button>
          );
        })}
      </div>
    </div>
  );
}

export function LibraryFilterPanel({
  filters,
  catalog,
  totalCount,
  activeCount,
  hasSearch = false,
  showClearAll = true,
  onChange,
  onClearAll,
  onClose,
}: {
  filters: LibraryFilterState;
  catalog: LibraryFacetCatalog;
  totalCount?: number;
  activeCount: number;
  hasSearch?: boolean;
  activePills?: readonly ActiveFilterPill[];
  showClearAll?: boolean;
  onChange: (next: LibraryFilterState) => void;
  onRemovePill?: (pill: ActiveFilterPill) => void;
  onClearAll: () => void;
  onClose?: () => void;
}) {
  const secondaryActiveCount =
    (filters.minContext !== null ? 1 : 0) +
    filters.status.length +
    filters.size.length +
    filters.trust.length +
    filters.quantization.length +
    filters.source.length;
  const [moreFiltersOpen, setMoreFiltersOpen] = useState(secondaryActiveCount > 0);
  const [showEmptyOptions, setShowEmptyOptions] = useState(false);
  const showSecondary = moreFiltersOpen || secondaryActiveCount > 0;
  const isFiltered = activeCount > 0 || hasSearch;
  const countZero = <T extends string | number>(
    opts: readonly FacetOption<T>[],
    sel: readonly T[],
    cnts: Readonly<Record<string | number, number>>,
  ) => opts.filter((o) => !sel.includes(o.value) && (cnts[o.value] ?? 0) === 0).length;
  const hiddenEmptyCount =
    countZero(FIT_FILTER_OPTIONS, filters.fit, catalog.counts.fit) +
    countZero(KIND_FILTER_OPTIONS, filters.kind, catalog.counts.kind) +
    countZero(catalog.formatOptions, filters.format, catalog.counts.format) +
    countZero(CAPABILITY_FILTER_OPTIONS, filters.capability, catalog.counts.capability) +
    (showSecondary
      ? countZero(CONTEXT_FILTER_OPTIONS, filters.minContext ? [filters.minContext] : [], catalog.counts.minContext) +
        countZero(STATUS_FILTER_OPTIONS, filters.status, catalog.counts.status) +
        countZero(SIZE_FILTER_OPTIONS, filters.size, catalog.counts.size) +
        countZero(TRUST_FILTER_OPTIONS, filters.trust, catalog.counts.trust) +
        countZero(QUANTIZATION_FILTER_OPTIONS, filters.quantization, catalog.counts.quantization) +
        countZero(catalog.sourceOptions, filters.source, catalog.counts.source)
      : 0);

  return (
    <div
      id="model-library-filters-panel"
      role="region"
      aria-label="Filter library"
      className="@container/library-filters w-full min-w-0 space-y-2 rounded-xl border border-card-border bg-card px-3.5 py-2 shadow-2xs dark:shadow-none"
      data-testid="model-library-filters-panel"
    >
      <div className="space-y-0.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-ui-lg font-medium text-foreground">Filter library</h2>
          <div className="flex shrink-0 items-center gap-1">
            {hiddenEmptyCount > 0 ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-expanded={showEmptyOptions}
                data-testid="model-library-empty-filters-toggle"
                onClick={() => setShowEmptyOptions((prev) => !prev)}
                className="font-medium text-foreground-subtle hover:text-foreground"
              >
                {showEmptyOptions ? `Hide ${hiddenEmptyCount} empty options` : `Show ${hiddenEmptyCount} empty options`}
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-expanded={showSecondary}
              data-testid="model-library-more-filters-toggle"
              onClick={() => setMoreFiltersOpen((prev) => !prev)}
              className="gap-1 font-medium text-foreground-subtle hover:text-foreground"
            >
              <ChevronDownIcon
                className={showSecondary ? "size-3.5 rotate-180 transition-transform" : "size-3.5 transition-transform"}
                aria-hidden="true"
              />
              <span>{showSecondary ? "Fewer filters" : "More filters"}</span>
              {!showSecondary && secondaryActiveCount > 0 ? (
                <span className="font-mono text-ui-xs tabular-nums text-foreground">({secondaryActiveCount})</span>
              ) : null}
            </Button>
            {showClearAll && activeCount > 0 ? (
              <>
                <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-border" />
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={onClearAll}
                  className="font-medium text-brand hover:text-brand"
                  data-testid="model-library-panel-clear-filters"
                >
                  Clear filters
                </Button>
              </>
            ) : null}
            {onClose ? (
              <>
                <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-border" />
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost-muted"
                  aria-label="Close filters"
                  onClick={onClose}
                >
                  <XIcon className="size-3.5" aria-hidden="true" />
                </Button>
              </>
            ) : null}
          </div>
        </div>
        {typeof totalCount === "number" ? (
          <p className="text-ui-xs tabular-nums text-foreground-subtle" data-testid="model-library-filter-scope-note">
            {isFiltered
              ? "Counts reflect your other active filters. Match any option within a group and every selected group."
              : `Counts cover your ${totalCount} models. Match any option within a group and every selected group.`}
          </p>
        ) : null}
      </div>
      <div className="grid grid-cols-1 items-start gap-x-6 gap-y-2 @[38rem]/library-filters:grid-cols-3">
        <FacetChipRow facetId="fit" label="Fit" options={FIT_FILTER_OPTIONS} selected={filters.fit} counts={catalog.counts.fit} showEmpty={showEmptyOptions} onToggle={(value) => onChange({ ...filters, fit: toggleArrayFilter(filters.fit, value) })} />
        <FacetChipRow facetId="kind" label="Kind" options={KIND_FILTER_OPTIONS} selected={filters.kind} counts={catalog.counts.kind} showEmpty={showEmptyOptions} onToggle={(value) => onChange({ ...filters, kind: toggleArrayFilter(filters.kind, value) })} />
        <FacetChipRow facetId="format" label="Format" options={catalog.formatOptions} selected={filters.format} counts={catalog.counts.format} showEmpty={showEmptyOptions} onToggle={(value) => onChange({ ...filters, format: toggleArrayFilter(filters.format, value) })} />
      </div>
      <div className="border-t border-border/70 pt-2">
        <FacetChipRow facetId="capability" label="Capabilities" options={CAPABILITY_FILTER_OPTIONS} selected={filters.capability} counts={catalog.counts.capability} showEmpty={showEmptyOptions} onToggle={(value) => onChange({ ...filters, capability: toggleArrayFilter(filters.capability, value) })} />
      </div>
      {showSecondary ? (
        <div className="grid grid-cols-1 items-start gap-x-5 gap-y-2 border-t border-border pt-2 @md/library-filters:grid-cols-2 @[38rem]/library-filters:grid-cols-3">
          <div className="min-w-0 space-y-2">
            <FacetChipRow facetId="minContext" label="Context window" options={CONTEXT_FILTER_OPTIONS} selected={filters.minContext ? [filters.minContext] : []} counts={catalog.counts.minContext} showEmpty={showEmptyOptions} onToggle={(value) => onChange({ ...filters, minContext: filters.minContext === value ? null : value })} />
            <FacetChipRow facetId="status" label="Support" options={SUPPORT_STATUS_OPTIONS} selected={filters.status} counts={catalog.counts.status} showEmpty={showEmptyOptions} onToggle={(value) => onChange({ ...filters, status: toggleArrayFilter(filters.status, value) })} />
            <FacetChipRow facetId="status" label="Runtime" options={RUNTIME_STATUS_OPTIONS} selected={filters.status} counts={catalog.counts.status} showEmpty={showEmptyOptions} onToggle={(value) => onChange({ ...filters, status: toggleArrayFilter(filters.status, value) })} />
          </div>
          <div className="min-w-0 space-y-2">
            <FacetChipRow facetId="size" label="Size on disk" options={SIZE_FILTER_OPTIONS} selected={filters.size} counts={catalog.counts.size} showEmpty={showEmptyOptions} onToggle={(value) => onChange({ ...filters, size: toggleArrayFilter(filters.size, value) })} />
            <FacetChipRow facetId="trust" label="License & trust" options={TRUST_FILTER_OPTIONS} selected={filters.trust} counts={catalog.counts.trust} showEmpty={showEmptyOptions} onToggle={(value) => onChange({ ...filters, trust: toggleArrayFilter(filters.trust, value) })} />
          </div>
          <div className="min-w-0 space-y-2">
            <FacetChipRow facetId="quantization" label="Quantization" options={QUANTIZATION_FILTER_OPTIONS} selected={filters.quantization} counts={catalog.counts.quantization} showEmpty={showEmptyOptions} onToggle={(value) => onChange({ ...filters, quantization: toggleArrayFilter(filters.quantization, value) })} />
            <FacetChipRow facetId="source" label="Source" options={catalog.sourceOptions} selected={filters.source} counts={catalog.counts.source} showEmpty={showEmptyOptions} onToggle={(value) => onChange({ ...filters, source: toggleArrayFilter(filters.source, value) })} />
          </div>
        </div>
      ) : null}
    </div>
  );
}
