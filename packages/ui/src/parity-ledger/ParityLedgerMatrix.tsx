// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Searchable, commutative-filter, grouped, and paginated Feature Matrix for Project Parity Ledger
 * (specs/project-parity-ledger.md).
 */
import { Fragment, useMemo, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import type {
  ParityDisplayStatus,
  ParitySourceAuditRecord,
  ParitySourceAuditState,
} from "@orvlet/shared/parity-ledger";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { PageSection } from "@/components/ui/page-shell.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { ParityLedgerMatrixFilters, type ParityAppOption } from "./ParityLedgerMatrixFilters.js";
import { statusPillClass, type ParityDisplayEntry } from "./parityLedgerUiHelpers.js";

export interface ParityLedgerMatrixProps {
  versionId: string;
  groups: Readonly<Record<string, string>>;
  allApps: ReadonlyArray<ParityAppOption>;
  entries: readonly ParityDisplayEntry[];
  sourceAuditByRow: ReadonlyMap<number, ParitySourceAuditRecord>;
  selectedStatuses: ReadonlySet<ParityDisplayStatus>;
  onToggleStatus: (status: ParityDisplayStatus) => void;
  onlyChanged: boolean;
  onToggleOnlyChanged: () => void;
  actOnly: boolean;
  onToggleActOnly: () => void;
  showMappings: boolean;
  onToggleShowMappings: () => void;
  selectedApp: string;
  onSelectApp: (app: string) => void;
  selectedAuditFilter: ParitySourceAuditState | "scope" | "";
  onSelectAuditFilter: (state: ParitySourceAuditState | "scope" | "") => void;
  onResetFilters: () => void;
  onInspectRow: (rowId: number) => void;
}

export function ParityLedgerMatrix({
  versionId,
  groups,
  allApps,
  entries,
  sourceAuditByRow,
  selectedStatuses,
  onToggleStatus,
  onlyChanged,
  onToggleOnlyChanged,
  actOnly,
  onToggleActOnly,
  showMappings,
  onToggleShowMappings,
  selectedApp,
  onSelectApp,
  selectedAuditFilter,
  onSelectAuditFilter,
  onResetFilters,
  onInspectRow,
}: ParityLedgerMatrixProps) {
  const [query, setQuery] = useState("");
  const [groupFilter, setGroupFilter] = useState("ALL");
  const [sizeFilter, setSizeFilter] = useState("ALL");
  const [sortMode, setSortMode] = useState<"app" | "id-desc" | "id-asc" | "status">("app");
  const [pageSize, setPageSize] = useState(50);
  const [page, setPage] = useState(1);
  const [collapsedApps, setCollapsedApps] = useState<Set<string>>(() => new Set());

  const filteredEntries = useMemo(() => {
    const rawQ = query.trim();
    const q = rawQ.toLowerCase();
    const exactMatch = /^#(\d+)$/.exec(rawQ);
    const exactId = exactMatch ? Number(exactMatch[1]) : null;
    const statusRank: Record<string, number> = {
      Missing: 0,
      Partial: 1,
      "Blocked on owner": 2,
      "Needs review": 3,
      Have: 4,
      "Out of scope": 5,
    };
    const filtered = entries.filter((entry) => {
      if (entry.comparison && !showMappings) return false;
      if (selectedApp && entry.app !== selectedApp) return false;
      if (groupFilter !== "ALL" && entry.g !== groupFilter) return false;
      if (sizeFilter !== "ALL") {
        if (sizeFilter === "none") {
          if (entry.size === "S" || entry.size === "M" || entry.size === "L") return false;
        } else if (entry.size !== sizeFilter) {
          return false;
        }
      }
      if (selectedAuditFilter) {
        if (entry.comparison || entry.ledgerIndex === null) return false;
        const rec = sourceAuditByRow.get(entry.ledgerIndex);
        if (!rec) return false;
        if (selectedAuditFilter !== "scope" && rec.state !== selectedAuditFilter) return false;
      }
      if (onlyChanged && entry.changedIn !== versionId) return false;
      if (selectedStatuses.size > 0 && !selectedStatuses.has(entry.status)) return false;
      if (exactId !== null) return entry.ledgerIndex === exactId;
      if (q && !entry.searchBlob.includes(q)) return false;
      return true;
    });

    const sorted = [...filtered];
    if (sortMode === "app") {
      sorted.sort(
        (a, b) =>
          a.displayApp.localeCompare(b.displayApp) ||
          (a.comparison ? 1 : 0) - (b.comparison ? 1 : 0) ||
          (a.ledgerIndex ?? 1e9) - (b.ledgerIndex ?? 1e9),
      );
    } else if (sortMode === "id-desc") {
      sorted.sort((a, b) => (b.ledgerIndex ?? -1) - (a.ledgerIndex ?? -1));
    } else if (sortMode === "id-asc") {
      sorted.sort((a, b) => (a.ledgerIndex ?? 1e9) - (b.ledgerIndex ?? 1e9));
    } else {
      sorted.sort((a, b) => (statusRank[a.status] ?? 9) - (statusRank[b.status] ?? 9) || (a.ledgerIndex ?? 1e9) - (b.ledgerIndex ?? 1e9));
    }
    return sorted;
  }, [
    entries,
    groupFilter,
    onlyChanged,
    query,
    selectedApp,
    selectedAuditFilter,
    selectedStatuses,
    showMappings,
    sizeFilter,
    sortMode,
    sourceAuditByRow,
    versionId,
  ]);

  const totalPages = Math.max(1, Math.ceil(filteredEntries.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pageSlice = filteredEntries.slice((safePage - 1) * pageSize, safePage * pageSize);

  const groupedByApp = useMemo(() => {
    const groupsList: Array<{ app: string; label: string; items: ParityDisplayEntry[] }> = [];
    let current: { app: string; label: string; items: ParityDisplayEntry[] } | null = null;
    for (const item of pageSlice) {
      if (sortMode !== "app") {
        if (!current) {
          current = { app: "All matching rows", label: "All matching rows", items: [] };
          groupsList.push(current);
        }
        current.items.push(item);
      } else if (!current || current.app !== item.app) {
        current = { app: item.app, label: item.displayApp, items: [item] };
        groupsList.push(current);
      } else {
        current.items.push(item);
      }
    }
    return groupsList;
  }, [pageSlice, sortMode]);

  return (
    <PageSection
      title="Feature matrix"
      description="Search by #row ID or keyword. Filters compose cleanly across status, version changes, source audit, and comparator mappings."
      actions={
        <span
          data-testid="parity-matrix-count"
          className="rounded-md border border-border bg-muted px-2 py-0.5 text-ui-xs font-medium tabular-nums text-foreground-subtle"
        >
          {filteredEntries.length} of {entries.filter((e) => !e.comparison || showMappings).length} entries
        </span>
      }
      dividers={false}
    >
      <ParityLedgerMatrixFilters
        versionId={versionId}
        groups={groups}
        allApps={allApps}
        query={query}
        onQueryChange={(v) => { setQuery(v); setPage(1); }}
        groupFilter={groupFilter}
        onGroupFilterChange={(v) => { setGroupFilter(v); setPage(1); }}
        selectedApp={selectedApp}
        onSelectApp={(v) => { onSelectApp(v); setPage(1); }}
        sizeFilter={sizeFilter}
        onSizeFilterChange={(v) => { setSizeFilter(v); setPage(1); }}
        sortMode={sortMode}
        onSortModeChange={(v) => { setSortMode(v); setPage(1); }}
        selectedAuditFilter={selectedAuditFilter}
        onSelectAuditFilter={(v) => { onSelectAuditFilter(v); setPage(1); }}
        selectedStatuses={selectedStatuses}
        onToggleStatus={(st) => { onToggleStatus(st); setPage(1); }}
        onlyChanged={onlyChanged}
        onToggleOnlyChanged={() => { onToggleOnlyChanged(); setPage(1); }}
        actOnly={actOnly}
        onToggleActOnly={() => { onToggleActOnly(); setPage(1); }}
        showMappings={showMappings}
        onToggleShowMappings={() => { onToggleShowMappings(); setPage(1); }}
        onResetAll={() => {
          setQuery("");
          setGroupFilter("ALL");
          setSizeFilter("ALL");
          setSortMode("app");
          setCollapsedApps(new Set());
          setPage(1);
          onResetFilters();
        }}
      />

      <div className="max-h-[65vh] overflow-auto rounded-lg border border-border bg-card">
        <table className="w-full table-fixed border-collapse text-left">
          <thead>
            <tr className="sticky top-0 z-10 border-b-2 border-border-strong bg-muted text-ui-xs font-semibold text-foreground-subtle">
              <th className="w-[14%] px-3 py-2">App</th>
              <th className="w-[24%] px-3 py-2">Feature</th>
              <th className="w-[24%] px-3 py-2">What it does</th>
              <th className="w-[13%] px-3 py-2">Capability status</th>
              <th className="w-[19%] px-3 py-2">Evidence &amp; audit</th>
              <th className="w-[6%] px-3 py-2 text-center">Size</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border text-ui-sm">
            {groupedByApp.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-3 py-6 text-center text-ui-sm text-foreground-subtle">
                  No entries match the current filters.
                </td>
              </tr>
            ) : (
              groupedByApp.map((group) => {
                const isCollapsed = sortMode === "app" && collapsedApps.has(group.app);
                return (
                  <Fragment key={`grp-${group.app}`}>
                    {sortMode === "app" ? (
                      <tr className="bg-background">
                        <td colSpan={6} className="p-0">
                          <button
                            type="button"
                            aria-expanded={!isCollapsed}
                            onClick={() =>
                              setCollapsedApps((prev) => {
                                const next = new Set(prev);
                                if (next.has(group.app)) next.delete(group.app);
                                else next.add(group.app);
                                return next;
                              })
                            }
                            className="flex w-full items-center gap-2 px-3 py-2 text-left text-ui-sm font-semibold text-foreground hover:bg-hover"
                          >
                            {isCollapsed ? (
                              <ChevronRightIcon className="size-4 text-foreground-subtle" aria-hidden="true" />
                            ) : (
                              <ChevronDownIcon className="size-4 text-foreground-subtle" aria-hidden="true" />
                            )}
                            <span>{group.label}</span>
                            <span className="text-ui-xs font-normal tabular-nums text-foreground-subtle">
                              {group.items.length} row{group.items.length === 1 ? "" : "s"}
                            </span>
                          </button>
                        </td>
                      </tr>
                    ) : null}
                    {!isCollapsed
                      ? group.items.map((entry) => {
                          const audit = entry.ledgerIndex !== null ? sourceAuditByRow.get(entry.ledgerIndex) : undefined;
                          return (
                            <tr key={entry.key} className="align-top hover:bg-hover/55">
                              <td className="break-words px-3 py-2">
                                <div className="font-medium text-foreground">{entry.displayApp}</div>
                                <div className="mt-1 flex flex-wrap items-center gap-1">
                                  {entry.ledgerIndex !== null ? (
                                    <button
                                      type="button"
                                      data-testid={`parity-inspect-${entry.ledgerIndex}`}
                                      onClick={() => onInspectRow(entry.ledgerIndex!)}
                                      className="rounded bg-primary/12 px-1.5 py-0.5 font-mono text-ui-xs font-medium text-primary hover:bg-primary/20"
                                    >
                                      #{entry.ledgerIndex}
                                    </button>
                                  ) : (
                                    <span className="rounded bg-primary/12 px-1.5 py-0.5 text-ui-xs font-medium text-primary">
                                      Shared
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="break-words px-3 py-2 font-medium text-foreground">
                                {entry.feature}
                                {entry.changedIn ? (
                                  <span className="ml-1.5 rounded bg-primary/12 px-1.5 py-0.5 font-mono text-ui-xs font-medium text-primary">
                                    {entry.changedIn}
                                  </span>
                                ) : null}
                              </td>
                              <td className="break-words px-3 py-2 text-ui-sm text-foreground-subtle">{entry.what}</td>
                              <td className="px-3 py-2">
                                <span className={cn("inline-flex items-center rounded-md border px-2 py-0.5 text-ui-xs font-semibold", statusPillClass(entry.status))}>
                                  {entry.status}
                                </span>
                                {audit ? <div className="mt-1 text-ui-xs font-medium text-primary">{audit.state}</div> : null}
                              </td>
                              <td className="break-words px-3 py-2 text-ui-xs text-foreground-subtle">
                                {entry.ledgerIndex !== null ? (
                                  <button type="button" onClick={() => onInspectRow(entry.ledgerIndex!)} className="text-left text-primary hover:underline">
                                    Inspect evidence &amp; history
                                  </button>
                                ) : entry.linkedRows.length > 0 ? (
                                  <div className="flex flex-wrap items-center gap-1">
                                    <span>Linked:</span>
                                    {entry.linkedRows.map((linkedId) => (
                                      <button
                                        key={linkedId}
                                        type="button"
                                        onClick={() => onInspectRow(linkedId)}
                                        className="rounded bg-primary/12 px-1.5 py-0.5 font-mono text-ui-xs font-medium text-primary hover:bg-primary/20"
                                      >
                                        #{linkedId}
                                      </button>
                                    ))}
                                  </div>
                                ) : (
                                  <span>{entry.evidence}</span>
                                )}
                              </td>
                              <td className="px-3 py-2 text-center font-mono text-ui-xs text-foreground-subtle">
                                {entry.size || "—"}
                              </td>
                            </tr>
                          );
                        })
                      : null}
                  </Fragment>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-ui-xs tabular-nums text-foreground-subtle">
        <span>
          Showing {filteredEntries.length === 0 ? 0 : (safePage - 1) * pageSize + 1}–
          {Math.min(filteredEntries.length, safePage * pageSize)} of {filteredEntries.length}
        </span>
        <div className="flex items-center gap-2">
          <Select value={String(pageSize)} onValueChange={(v) => { setPageSize(Number(v)); setPage(1); }}>
            <SelectTrigger className="h-7 w-24 text-ui-xs" aria-label="Rows per page"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="25">25 / page</SelectItem>
              <SelectItem value="50">50 / page</SelectItem>
              <SelectItem value="100">100 / page</SelectItem>
              <SelectItem value="250">250 / page</SelectItem>
            </SelectContent>
          </Select>
          <Button type="button" variant="outline" size="sm" disabled={safePage <= 1} onClick={() => setPage(safePage - 1)}>Prev</Button>
          <span>Page {safePage} / {totalPages}</span>
          <Button type="button" variant="outline" size="sm" disabled={safePage >= totalPages} onClick={() => setPage(safePage + 1)}>Next</Button>
        </div>
      </div>
    </PageSection>
  );
}
