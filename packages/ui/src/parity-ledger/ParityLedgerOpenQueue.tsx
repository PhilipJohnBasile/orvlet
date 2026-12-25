// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Open Queue section for Project Parity Ledger: segmented Buildable / Owner / All view,
 * mode-synced Clean Pro filters, full untruncated remaining gates, and 1-click Run-as-Task
 * (specs/project-parity-ledger.md).
 */
import { useMemo, useState } from "react";
import { PlayIcon } from "lucide-react";
import {
  canonicalParityApp,
  displayParityApp,
  extractRemainingGate,
  isParityRowBuildable,
  isParityRowOpen,
  isParityRowOwnerGated,
  normalizeParityStatus,
  type ParityIndexedRow,
  type ParityLedgerMeta,
} from "@orvlet/shared/parity-ledger";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { PageSection } from "@/components/ui/page-shell.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { statusPillClass } from "./parityLedgerUiHelpers.js";

const OPEN_PAGE_SIZE = 20;

export interface ParityLedgerOpenQueueProps {
  rows: readonly ParityIndexedRow[];
  meta?: Pick<ParityLedgerMeta, "appAliases" | "appDisplayNames">;
  onInspectRow: (rowId: number) => void;
  onRunRowAsTask: (row: ParityIndexedRow) => void;
}

export function ParityLedgerOpenQueue({ rows, meta, onInspectRow, onRunRowAsTask }: ParityLedgerOpenQueueProps) {
  const [openMode, setOpenMode] = useState<"buildable" | "owner" | "all">("buildable");
  const [openStatusFilter, setOpenStatusFilter] = useState<string>("ALL");
  const [openAppFilter, setOpenAppFilter] = useState<string>("ALL");
  const [openQuery, setOpenQuery] = useState("");
  const [openPage, setOpenPage] = useState(1);

  const openRows = useMemo(() => rows.filter(isParityRowOpen), [rows]);
  const buildableCount = useMemo(() => openRows.filter(isParityRowBuildable).length, [openRows]);
  const ownerCount = useMemo(() => openRows.filter(isParityRowOwnerGated).length, [openRows]);
  const openApps = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of openRows) {
      const canon = canonicalParityApp(r.app, meta);
      if (!map.has(canon)) map.set(canon, displayParityApp(canon, meta));
    }
    return [...map.entries()]
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [meta, openRows]);

  const effectiveMode = buildableCount === 0 && openMode === "buildable" && openRows.length > 0 ? "all" : openMode;
  const allowedOpenStatuses = useMemo(() => {
    if (effectiveMode === "buildable") return ["Partial", "Missing"];
    if (effectiveMode === "owner") return ["Blocked on owner", "Partial"];
    return ["Partial", "Missing", "Blocked on owner"];
  }, [effectiveMode]);

  const filteredOpenRows = useMemo(() => {
    const q = openQuery.trim().toLowerCase();
    const statusOk = openStatusFilter === "ALL" || !allowedOpenStatuses.includes(openStatusFilter) ? "" : openStatusFilter;
    return openRows.filter((row) => {
      if (effectiveMode === "buildable" && !isParityRowBuildable(row)) return false;
      if (effectiveMode === "owner" && !isParityRowOwnerGated(row)) return false;
      if (statusOk && normalizeParityStatus(row.status) !== statusOk) return false;
      const canonApp = canonicalParityApp(row.app, meta);
      if (openAppFilter !== "ALL" && canonApp !== openAppFilter) return false;
      if (!q) return true;
      const disp = displayParityApp(canonApp, meta);
      const hay = `#${row.ledgerIndex} ${canonApp} ${disp} ${row.feature} ${row.notes ?? ""} ${row.ownerPrerequisite ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [allowedOpenStatuses, effectiveMode, meta, openAppFilter, openQuery, openRows, openStatusFilter]);

  const openPages = Math.max(1, Math.ceil(filteredOpenRows.length / OPEN_PAGE_SIZE));
  const safeOpenPage = Math.min(openPage, openPages);
  const visibleOpenRows = filteredOpenRows.slice((safeOpenPage - 1) * OPEN_PAGE_SIZE, safeOpenPage * OPEN_PAGE_SIZE);

  return (
    <PageSection
      title="Open queue"
      description="Complete remaining acceptance gates without truncation. Launch any buildable row straight into an Orvlet task."
      actions={
        <span className="rounded-md border border-border bg-muted px-2 py-0.5 text-ui-xs font-medium tabular-nums text-foreground-subtle">
          {filteredOpenRows.length} of {openRows.length} open rows
        </span>
      }
      dividers={false}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl
          value={effectiveMode}
          onValueChange={(next) => {
            setOpenMode(next);
            setOpenStatusFilter("ALL");
            setOpenPage(1);
          }}
          label="Open queue mode"
          options={[
            { value: "buildable", label: `Buildable gaps (${buildableCount})`, testId: "parity-open-mode-buildable" },
            { value: "owner", label: `Needs owner (${ownerCount})`, testId: "parity-open-mode-owner" },
            { value: "all", label: `All open (${openRows.length})`, testId: "parity-open-mode-all" },
          ]}
        />
      </div>

      <div className="grid grid-cols-1 gap-2 md:grid-cols-4">
        <Input
          type="search"
          value={openQuery}
          onChange={(e) => {
            setOpenQuery(e.target.value);
            setOpenPage(1);
          }}
          placeholder="Search open rows by #id, app, feature, or remaining gate"
          className="md:col-span-2"
          data-testid="parity-open-search"
        />
        <Select
          value={openStatusFilter}
          onValueChange={(value) => {
            setOpenStatusFilter(value);
            setOpenPage(1);
          }}
        >
          <SelectTrigger aria-label="Filter open queue by status">
            <SelectValue placeholder="Any status in view" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">Any status in view</SelectItem>
            {allowedOpenStatuses.map((status) => (
              <SelectItem key={status} value={status}>
                {status}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={openAppFilter}
          onValueChange={(value) => {
            setOpenAppFilter(value);
            setOpenPage(1);
          }}
        >
          <SelectTrigger aria-label="Filter open queue by app">
            <SelectValue placeholder="All apps" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">All apps</SelectItem>
            {openApps.map((app) => (
              <SelectItem key={app.value} value={app.value}>
                {app.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="overflow-x-auto rounded-lg border border-border bg-card">
        <table className="w-full table-fixed border-collapse text-left">
          <thead>
            <tr className="border-b-2 border-border-strong bg-muted text-ui-xs font-semibold text-foreground-subtle">
              <th className="w-[9%] px-3 py-2">Row</th>
              <th className="w-[15%] px-3 py-2">App</th>
              <th className="w-[24%] px-3 py-2">Feature</th>
              <th className="w-[13%] px-3 py-2">Status</th>
              <th className="w-[29%] px-3 py-2">Remaining gate</th>
              <th className="w-[10%] px-3 py-2 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border text-ui-sm">
            {visibleOpenRows.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-3 py-4 text-ui-sm text-foreground-subtle">
                  No open rows match the current filter.
                </td>
              </tr>
            ) : (
              visibleOpenRows.map((row) => (
                <tr key={row.ledgerIndex} className="align-top hover:bg-hover/60">
                  <td className="px-3 py-2">
                    <button
                      type="button"
                      onClick={() => onInspectRow(row.ledgerIndex)}
                      className="rounded bg-primary/12 px-1.5 py-0.5 font-mono text-ui-xs font-medium text-primary hover:bg-primary/20"
                    >
                      #{row.ledgerIndex}
                    </button>
                  </td>
                  <td className="break-words px-3 py-2 font-medium text-foreground">{displayParityApp(row.app, meta)}</td>
                  <td className="break-words px-3 py-2 font-medium text-foreground">{row.feature}</td>
                  <td className="px-3 py-2">
                    <span
                      className={cn(
                        "inline-flex items-center rounded-md border px-2 py-0.5 text-ui-xs font-semibold",
                        statusPillClass(row.status),
                      )}
                    >
                      {normalizeParityStatus(row.status)}
                    </span>
                  </td>
                  <td className="break-words px-3 py-2 text-ui-sm text-foreground-subtle">
                    {extractRemainingGate(row) || "See row evidence for next steps."}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => onRunRowAsTask(row)}
                      data-testid={`parity-run-task-${row.ledgerIndex}`}
                      title={`Launch Orvlet task for row #${row.ledgerIndex}`}
                      className="h-7 px-2 text-ui-xs"
                    >
                      <PlayIcon className="size-3.5" aria-hidden="true" />
                      Run
                    </Button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {openPages > 1 ? (
        <div className="flex items-center justify-between text-ui-xs tabular-nums text-foreground-subtle">
          <span>
            Showing {(safeOpenPage - 1) * OPEN_PAGE_SIZE + 1}–
            {Math.min(filteredOpenRows.length, safeOpenPage * OPEN_PAGE_SIZE)} of {filteredOpenRows.length}
          </span>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" disabled={safeOpenPage <= 1} onClick={() => setOpenPage(safeOpenPage - 1)}>
              Prev
            </Button>
            <span>
              Page {safeOpenPage} / {openPages}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={safeOpenPage >= openPages}
              onClick={() => setOpenPage(safeOpenPage + 1)}
            >
              Next
            </Button>
          </div>
        </div>
      ) : null}
    </PageSection>
  );
}
