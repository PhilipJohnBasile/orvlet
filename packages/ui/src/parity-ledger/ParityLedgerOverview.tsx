// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Top overview sections for Project Parity Ledger: Status KPI strip, Execution & live disk
 * SHA-256 Source Audit verification, and Open Queue (specs/project-parity-ledger.md).
 */
import { useMemo } from "react";
import { CheckCircle2Icon, ShieldAlertIcon, ShieldCheckIcon } from "lucide-react";
import {
  PARITY_SOURCE_AUDIT_STATES,
  type ParityCounts,
  type ParityIndexedRow,
  type ParityLedgerMeta,
  type ParitySourceAuditRecord,
  type ParitySourceAuditSnapshot,
  type ParitySourceAuditState,
  type ParityStatus,
  type VerifyParitySourceAuditResult,
} from "@orvlet/shared/parity-ledger";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { PageSection } from "@/components/ui/page-shell.js";
import { ParityLedgerOpenQueue } from "./ParityLedgerOpenQueue.js";
import { formatShortDate, statusBarFillClass } from "./parityLedgerUiHelpers.js";

export interface ParityLedgerOverviewProps {
  meta?: Pick<ParityLedgerMeta, "appAliases" | "appDisplayNames">;
  versionId: string;
  versionDate: string;
  isLatest: boolean;
  prevVersionId: string | null;
  counts: ParityCounts;
  prevCounts: ParityCounts | null;
  rows: readonly ParityIndexedRow[];
  activeStatusTile: ParityStatus | "ALL";
  onSelectStatusTile: (status: ParityStatus | "ALL") => void;
  sourceAuditSnapshot: ParitySourceAuditSnapshot | null;
  sourceAuditByRow: ReadonlyMap<number, ParitySourceAuditRecord>;
  activeAuditFilter: ParitySourceAuditState | "scope" | "";
  onSelectAuditFilter: (state: ParitySourceAuditState | "scope" | "") => void;
  verification: VerifyParitySourceAuditResult | null;
  verifying: boolean;
  onVerifyDiskHashes: () => void;
  onOpenRecordAudit: () => void;
  onInspectRow: (rowId: number) => void;
  onRunRowAsTask: (row: ParityIndexedRow) => void;
}

export function ParityLedgerOverview({
  meta,
  versionId,
  versionDate,
  isLatest,
  prevVersionId,
  counts,
  prevCounts,
  rows,
  activeStatusTile,
  onSelectStatusTile,
  sourceAuditSnapshot,
  sourceAuditByRow,
  activeAuditFilter,
  onSelectAuditFilter,
  verification,
  verifying,
  onVerifyDiskHashes,
  onOpenRecordAudit,
  onInspectRow,
  onRunRowAsTask,
}: ParityLedgerOverviewProps) {
  const auditCounts = useMemo(() => {
    const map: Record<ParitySourceAuditState, number> = {
      "Fully integrated": 0,
      "Partly integrated": 0,
      "Not integrated": 0,
      "Awaiting source audit": 0,
    };
    for (const rec of sourceAuditByRow.values()) {
      map[rec.state] = (map[rec.state] ?? 0) + 1;
    }
    return map;
  }, [sourceAuditByRow]);

  const totalDenom = Math.max(1, counts.total);
  const statusTiles: Array<{
    key: ParityStatus | "ALL";
    label: string;
    value: number;
    accentBar: string;
    delta: number;
    goodDir: number;
  }> = [
    {
      key: "ALL",
      label: "Ledger assessments",
      value: counts.total,
      accentBar: activeStatusTile === "ALL" ? "bg-foreground" : "bg-transparent",
      delta: prevCounts ? counts.total - prevCounts.total : 0,
      goodDir: 0,
    },
    { key: "Have", label: "Have", value: counts.Have, accentBar: statusBarFillClass("Have"), delta: prevCounts ? counts.Have - prevCounts.Have : 0, goodDir: 1 },
    { key: "Partial", label: "Partial", value: counts.Partial, accentBar: statusBarFillClass("Partial"), delta: prevCounts ? counts.Partial - prevCounts.Partial : 0, goodDir: -1 },
    { key: "Missing", label: "Missing", value: counts.Missing, accentBar: statusBarFillClass("Missing"), delta: prevCounts ? counts.Missing - prevCounts.Missing : 0, goodDir: -1 },
    { key: "Blocked on owner", label: "Blocked on owner", value: counts["Blocked on owner"], accentBar: statusBarFillClass("blocked"), delta: prevCounts ? counts["Blocked on owner"] - prevCounts["Blocked on owner"] : 0, goodDir: -1 },
    { key: "Out of scope", label: "Out of scope", value: counts["Out of scope"], accentBar: statusBarFillClass("oos"), delta: prevCounts ? counts["Out of scope"] - prevCounts["Out of scope"] : 0, goodDir: 0 },
  ];

  const barSegments = (
    [
      ["Have", counts.Have, statusBarFillClass("Have")],
      ["Partial", counts.Partial, statusBarFillClass("Partial")],
      ["Missing", counts.Missing, statusBarFillClass("Missing")],
      ["Blocked on owner", counts["Blocked on owner"], statusBarFillClass("blocked")],
      ["Out of scope", counts["Out of scope"], statusBarFillClass("oos")],
    ] as const
  ).filter(([, n]) => n > 0);

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <PageSection
        title="Status"
        description="Click any status tile to filter the feature matrix below. Counts reflect versioned assessments only."
        actions={
          <span className="rounded-md border border-border bg-muted px-2 py-0.5 text-ui-xs font-medium tabular-nums text-foreground-subtle">
            {versionId} · {versionDate} · {isLatest ? "latest" : "historical"}
          </span>
        }
        dividers={false}
      >
        <div
          className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-3 lg:grid-cols-6"
          data-testid="parity-kpi-strip"
        >
          {statusTiles.map((tile) => {
            const pressed = activeStatusTile === tile.key;
            const deltaTone =
              tile.goodDir === 0
                ? "border-border bg-muted text-foreground-subtle"
                : tile.delta * tile.goodDir > 0
                  ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                  : "border-red-500/35 bg-red-500/12 text-red-700 dark:text-red-300";
            return (
              <button
                key={tile.key}
                type="button"
                aria-pressed={pressed}
                data-testid={`parity-kpi-${tile.key}`}
                onClick={() => onSelectStatusTile(tile.key)}
                className={cn(
                  "relative flex min-w-0 flex-col items-start gap-0.5 bg-card px-3.5 py-3 text-left transition-colors hover:bg-hover focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-ring",
                  pressed && "bg-card-selected",
                )}
              >
                <span className={cn("absolute inset-x-0 top-0 h-[3px]", tile.accentBar)} aria-hidden="true" />
                <span className="text-ui-xl font-semibold tabular-nums text-foreground">{tile.value}</span>
                <span className="text-ui-xs font-medium text-foreground-subtle">{tile.label}</span>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  <span className="text-ui-xs tabular-nums text-foreground-subtlest">
                    {tile.key === "ALL" ? `${versionId} total` : `${((tile.value / totalDenom) * 100).toFixed(1)}%`}
                  </span>
                  {tile.delta !== 0 && prevVersionId ? (
                    <span className={cn("rounded border px-1.5 py-0.5 text-ui-xs font-medium tabular-nums", deltaTone)}>
                      {tile.delta > 0 ? `+${tile.delta}` : tile.delta} vs {prevVersionId}
                    </span>
                  ) : null}
                </div>
              </button>
            );
          })}
        </div>

        <div className="flex h-2 w-full gap-px overflow-hidden rounded-full bg-muted" role="img" aria-label="Status distribution bar">
          {barSegments.map(([label, n, fillClass]) => (
            <div
              key={label}
              title={`${label}: ${n} (${((n / totalDenom) * 100).toFixed(1)}%)`}
              style={{ width: `${(n / totalDenom) * 100}%` }}
              className={cn("h-full", fillClass)}
            />
          ))}
        </div>
      </PageSection>

      <PageSection
        title="Execution & live source audit"
        description={
          sourceAuditSnapshot
            ? `${sourceAuditSnapshot.summary} · ${sourceAuditSnapshot.records.length} scoped row${sourceAuditSnapshot.records.length === 1 ? "" : "s"} · commit ${sourceAuditSnapshot.sourceHead.slice(0, 12)} · reviewed ${formatShortDate(sourceAuditSnapshot.reviewedUTC)}.`
            : `No source-audit wave recorded for ${versionId} yet. Record a wave to pin real workspace file SHA-256 digests against local Git HEAD.`
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {sourceAuditSnapshot ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={verifying}
                onClick={onVerifyDiskHashes}
                data-testid="parity-verify-disk-hashes"
              >
                <ShieldCheckIcon className="size-4" aria-hidden="true" />
                {verifying ? "Verifying SHA-256…" : "Verify pinned files on disk"}
              </Button>
            ) : null}
            <Button type="button" variant="outline" size="sm" onClick={onOpenRecordAudit} data-testid="parity-record-audit-btn">
              Record source audit
            </Button>
          </div>
        }
        dividers={false}
      >
        {sourceAuditSnapshot ? (
          <>
            <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border md:grid-cols-4">
              {PARITY_SOURCE_AUDIT_STATES.map((state) => {
                const pressed = activeAuditFilter === state;
                const accent =
                  state === "Fully integrated"
                    ? statusBarFillClass("Have")
                    : state === "Partly integrated"
                      ? statusBarFillClass("Partial")
                      : state === "Not integrated"
                        ? statusBarFillClass("Missing")
                        : "bg-border-strong";
                return (
                  <button
                    key={state}
                    type="button"
                    aria-pressed={pressed}
                    onClick={() => onSelectAuditFilter(pressed ? "" : state)}
                    className={cn(
                      "relative flex flex-col items-start gap-0.5 bg-card px-3.5 py-2.5 text-left transition-colors hover:bg-hover",
                      pressed && "bg-card-selected",
                    )}
                  >
                    <span className={cn("absolute inset-x-0 top-0 h-[3px]", accent)} aria-hidden="true" />
                    <span className="text-ui-xl font-semibold tabular-nums text-foreground">{auditCounts[state]}</span>
                    <span className="text-ui-xs font-medium text-foreground-subtle">{state}</span>
                  </button>
                );
              })}
            </div>

            {verification ? (
              <div
                data-testid="parity-verification-banner"
                className={cn(
                  "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3.5 py-2 text-ui-sm",
                  verification.driftedCount === 0 && verification.missingCount === 0 && verification.outsideCount === 0
                    ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200"
                    : "border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200",
                )}
              >
                <div className="flex items-center gap-2">
                  {verification.driftedCount === 0 && verification.missingCount === 0 ? (
                    <CheckCircle2Icon className="size-4 shrink-0" aria-hidden="true" />
                  ) : (
                    <ShieldAlertIcon className="size-4 shrink-0" aria-hidden="true" />
                  )}
                  <span className="tabular-nums">
                    Live disk SHA-256 check ({verification.totalFiles} pinned files):{" "}
                    <strong>{verification.verifiedCount} verified</strong>
                    {verification.driftedCount > 0 ? `, ${verification.driftedCount} drifted` : ""}
                    {verification.missingCount > 0 ? `, ${verification.missingCount} missing` : ""}
                    {verification.outsideCount > 0 ? `, ${verification.outsideCount} outside workspace` : ""}.
                  </span>
                </div>
                {verification.currentGitHead ? (
                  <span className="font-mono text-ui-xs">
                    HEAD {verification.currentGitHead.slice(0, 12)}
                    {verification.headMatches === true ? " (matches audit)" : verification.headMatches === false ? " (advanced since audit)" : ""}
                  </span>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}
      </PageSection>

      <ParityLedgerOpenQueue rows={rows} meta={meta} onInspectRow={onInspectRow} onRunRowAsTask={onRunRowAsTask} />
    </div>
  );
}
