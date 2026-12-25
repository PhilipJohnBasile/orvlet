// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Filter bar and commutative status/view toggle chips for ParityLedgerMatrix
 * (specs/project-parity-ledger.md).
 */
import {
  PARITY_SOURCE_AUDIT_STATES,
  PARITY_STATUSES,
  type ParityDisplayStatus,
  type ParitySourceAuditState,
} from "@orvlet/shared/parity-ledger";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const ALL_DISPLAY_STATUSES: readonly ParityDisplayStatus[] = [...PARITY_STATUSES, "Needs review"];

export interface ParityAppOption {
  value: string;
  label: string;
}

export interface ParityLedgerMatrixFiltersProps {
  versionId: string;
  groups: Readonly<Record<string, string>>;
  allApps: ReadonlyArray<ParityAppOption>;
  query: string;
  onQueryChange: (value: string) => void;
  groupFilter: string;
  onGroupFilterChange: (value: string) => void;
  selectedApp: string;
  onSelectApp: (value: string) => void;
  sizeFilter: string;
  onSizeFilterChange: (value: string) => void;
  sortMode: "app" | "id-desc" | "id-asc" | "status";
  onSortModeChange: (value: "app" | "id-desc" | "id-asc" | "status") => void;
  selectedAuditFilter: ParitySourceAuditState | "scope" | "";
  onSelectAuditFilter: (value: ParitySourceAuditState | "scope" | "") => void;
  selectedStatuses: ReadonlySet<ParityDisplayStatus>;
  onToggleStatus: (status: ParityDisplayStatus) => void;
  onlyChanged: boolean;
  onToggleOnlyChanged: () => void;
  actOnly: boolean;
  onToggleActOnly: () => void;
  showMappings: boolean;
  onToggleShowMappings: () => void;
  onResetAll: () => void;
}

export function ParityLedgerMatrixFilters({
  versionId,
  groups,
  allApps,
  query,
  onQueryChange,
  groupFilter,
  onGroupFilterChange,
  selectedApp,
  onSelectApp,
  sizeFilter,
  onSizeFilterChange,
  sortMode,
  onSortModeChange,
  selectedAuditFilter,
  onSelectAuditFilter,
  selectedStatuses,
  onToggleStatus,
  onlyChanged,
  onToggleOnlyChanged,
  actOnly,
  onToggleActOnly,
  showMappings,
  onToggleShowMappings,
  onResetAll,
}: ParityLedgerMatrixFiltersProps) {
  const statusNarrowed = selectedStatuses.size > 0 && selectedStatuses.size < ALL_DISPLAY_STATUSES.length;

  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-1 gap-2 md:grid-cols-4">
        <Input
          type="search"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="Search #row, feature, criterion, evidence"
          className="md:col-span-2"
          data-testid="parity-matrix-search"
        />
        <Select value={groupFilter} onValueChange={onGroupFilterChange}>
          <SelectTrigger aria-label="Filter by group"><SelectValue placeholder="All groups" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">All groups</SelectItem>
            {Object.entries(groups).map(([k, label]) => (
              <SelectItem key={k} value={k}>{label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={selectedApp || "ALL"} onValueChange={(v) => onSelectApp(v === "ALL" ? "" : v)}>
          <SelectTrigger aria-label="Filter by app"><SelectValue placeholder="All apps" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">All apps</SelectItem>
            {allApps.map((app) => (
              <SelectItem key={app.value} value={app.value}>{app.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
        <Select value={sizeFilter} onValueChange={onSizeFilterChange}>
          <SelectTrigger aria-label="Filter by size"><SelectValue placeholder="All sizes" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">All sizes</SelectItem>
            <SelectItem value="S">S</SelectItem>
            <SelectItem value="M">M</SelectItem>
            <SelectItem value="L">L</SelectItem>
            <SelectItem value="none">No estimate</SelectItem>
          </SelectContent>
        </Select>
        <Select value={sortMode} onValueChange={(v) => onSortModeChange(v as typeof sortMode)}>
          <SelectTrigger aria-label="Sort matrix rows"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="app">Sort: Grouped by app</SelectItem>
            <SelectItem value="id-desc">Sort: Newest row #</SelectItem>
            <SelectItem value="id-asc">Sort: Row # ascending</SelectItem>
            <SelectItem value="status">Sort: Open first</SelectItem>
          </SelectContent>
        </Select>
        <Select
          value={selectedAuditFilter || "ALL"}
          onValueChange={(v) => onSelectAuditFilter(v === "ALL" ? "" : (v as ParitySourceAuditState | "scope"))}
        >
          <SelectTrigger aria-label="Filter by source audit state"><SelectValue placeholder="All source audit states" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">All source audit states</SelectItem>
            <SelectItem value="scope">All rows in source-audit wave</SelectItem>
            {PARITY_SOURCE_AUDIT_STATES.map((st) => (
              <SelectItem key={st} value={st}>{st}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {ALL_DISPLAY_STATUSES.map((st) => {
          const on = selectedStatuses.has(st);
          const highlighted = on && statusNarrowed;
          return (
            <button
              key={st}
              type="button"
              aria-pressed={on}
              data-testid={`parity-chip-status-${st}`}
              onClick={() => onToggleStatus(st)}
              className={cn(
                "h-7 rounded-md border px-2.5 text-ui-xs font-medium transition-colors",
                highlighted
                  ? "border-primary bg-primary/12 font-semibold text-primary"
                  : on
                    ? "border-input-border bg-card text-foreground hover:bg-hover"
                    : "border-border bg-muted text-foreground-subtle hover:bg-hover",
              )}
            >
              {st}
            </button>
          );
        })}
        <span className="mx-1 h-4 w-px bg-border" aria-hidden="true" />
        <button
          type="button"
          aria-pressed={onlyChanged}
          data-testid="parity-chip-changed"
          onClick={onToggleOnlyChanged}
          className={cn(
            "h-7 rounded-md border px-2.5 text-ui-xs font-medium transition-colors",
            onlyChanged
              ? "border-primary bg-primary/12 font-semibold text-primary"
              : "border-input-border bg-card text-foreground-subtle hover:bg-hover hover:text-foreground",
          )}
        >
          Changed in {versionId}
        </button>
        <button
          type="button"
          aria-pressed={actOnly}
          data-testid="parity-chip-act-on"
          onClick={onToggleActOnly}
          className={cn(
            "h-7 rounded-md border px-2.5 text-ui-xs font-medium transition-colors",
            actOnly
              ? "border-primary bg-primary/12 font-semibold text-primary"
              : "border-input-border bg-card text-foreground-subtle hover:bg-hover hover:text-foreground",
          )}
        >
          Rows I can act on (Missing + Partial)
        </button>
        <button
          type="button"
          aria-pressed={showMappings}
          data-testid="parity-chip-mappings"
          onClick={onToggleShowMappings}
          className={cn(
            "h-7 rounded-md border px-2.5 text-ui-xs font-medium transition-colors",
            showMappings
              ? "border-primary bg-primary/12 font-semibold text-primary"
              : "border-input-border bg-card text-foreground-subtle hover:bg-hover hover:text-foreground",
          )}
        >
          Show comparator mappings
        </button>
        <Button type="button" variant="ghost" size="sm" onClick={onResetAll} className="h-7 px-2 text-ui-xs">
          Reset filters
        </Button>
      </div>
    </div>
  );
}
