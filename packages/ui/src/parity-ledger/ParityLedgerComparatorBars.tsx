// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Apps & Comparators stacked proportional bar section for Project Parity Ledger
 * (specs/project-parity-ledger.md). Zero-width-free segments and hatched Needs-review pattern.
 */
import { useMemo, useState } from "react";
import type { ParityComparatorBarStats } from "@orvlet/shared/parity-ledger";
import { cn } from "@/components/lib/utils.js";
import { Input } from "@/components/ui/input.js";
import { PageSection } from "@/components/ui/page-shell.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { formatComparatorCountLabel, statusBarFillClass } from "./parityLedgerUiHelpers.js";

export interface ParityLedgerComparatorBarsProps {
  coverageBars: readonly ParityComparatorBarStats[];
  selectedApp: string;
  onSelectApp: (app: string) => void;
}

export function ParityLedgerComparatorBars({
  coverageBars,
  selectedApp,
  onSelectApp,
}: ParityLedgerComparatorBarsProps) {
  const [covQuery, setCovQuery] = useState("");
  const [covSort, setCovSort] = useState<"name" | "open" | "total" | "direct">("name");

  const visibleBars = useMemo(() => {
    const q = covQuery.trim().toLowerCase();
    const labelOf = (bar: ParityComparatorBarStats) => bar.displayName ?? bar.app;
    const list = coverageBars.filter(
      (bar) => !q || bar.app.toLowerCase().includes(q) || labelOf(bar).toLowerCase().includes(q),
    );
    if (covSort === "open") {
      return [...list].sort(
        (a, b) =>
          b.Partial + b.Missing + b.blocked - (a.Partial + a.Missing + a.blocked) ||
          labelOf(a).localeCompare(labelOf(b)),
      );
    }
    if (covSort === "total") return [...list].sort((a, b) => b.total - a.total || labelOf(a).localeCompare(labelOf(b)));
    if (covSort === "direct") return [...list].sort((a, b) => b.direct - a.direct || labelOf(a).localeCompare(labelOf(b)));
    return list;
  }, [covQuery, covSort, coverageBars]);

  return (
    <PageSection
      title="Apps & comparators"
      description="Click any product bar to filter the matrix below to its direct assessments and shared comparator mappings (d = direct, s = shared)."
      actions={
        <span className="rounded-md border border-border bg-muted px-2 py-0.5 text-ui-xs font-medium tabular-nums text-foreground-subtle">
          {visibleBars.length} of {coverageBars.length} products
        </span>
      }
      dividers={false}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          value={covQuery}
          onChange={(e) => setCovQuery(e.target.value)}
          placeholder="Filter apps and comparators…"
          className="max-w-xs"
        />
        <Select value={covSort} onValueChange={(v) => setCovSort(v as typeof covSort)}>
          <SelectTrigger className="w-44" aria-label="Sort apps and comparators">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="name">Sort: A–Z</SelectItem>
            <SelectItem value="open">Sort: Most open</SelectItem>
            <SelectItem value="total">Sort: Most total</SelectItem>
            <SelectItem value="direct">Sort: Most direct</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div className="flex max-h-80 flex-col gap-1 overflow-y-auto pr-1" data-testid="parity-comparator-bars">
        {visibleBars.length === 0 ? (
          <p className="py-2 text-ui-sm text-foreground-subtle">No products match this filter.</p>
        ) : (
          visibleBars.map((bar) => {
            const denom = Math.max(1, bar.total);
            const segs = (
              [
                ["Have", bar.Have, statusBarFillClass("Have")],
                ["Partial", bar.Partial, statusBarFillClass("Partial")],
                ["Missing", bar.Missing, statusBarFillClass("Missing")],
                ["Blocked on owner", bar.blocked, statusBarFillClass("blocked")],
                ["Out of scope", bar.oos, statusBarFillClass("oos")],
                ["Needs review", bar.review, statusBarFillClass("review")],
              ] as const
            ).filter(([, n]) => n > 0);
            return (
              <button
                key={bar.app}
                type="button"
                onClick={() => onSelectApp(bar.app)}
                className={cn(
                  "grid grid-cols-[minmax(120px,220px)_minmax(80px,1fr)_minmax(140px,240px)] items-center gap-2.5 rounded-md px-2 py-1 text-left transition-colors hover:bg-hover",
                  selectedApp === bar.app && "bg-card-selected",
                )}
              >
                <span className="truncate text-ui-sm font-medium text-foreground">{bar.displayName ?? bar.app}</span>
                <span className="flex h-2.5 w-full gap-px overflow-hidden rounded-full bg-muted">
                  {segs.map(([label, n, fillClass]) => (
                    <span
                      key={label}
                      title={`${label}: ${n}`}
                      style={{ width: `${(n / denom) * 100}%` }}
                      className={cn("h-full", fillClass)}
                    />
                  ))}
                </span>
                <span className="truncate text-right text-ui-xs tabular-nums text-foreground-subtle">
                  {formatComparatorCountLabel(bar)}
                </span>
              </button>
            );
          })
        )}
      </div>
    </PageSection>
  );
}
