// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Chart 6: Search Funnel, Guard Audit & Candidate Ledger (specs/engine-model-tuning.md).
// Stacked status bar across stages, plain-language "How Orvlet chose these settings", and filterable candidate ledger.
import { useState } from "react";
import type { OrvletEngineTuningProfile } from "@orvlet/shared/orvlet-engine-tuning";
import { Button } from "@/components/ui/button.js";
import { explainSettings, GOAL_LABELS } from "../tuningV2Model.js";
import { TuningChangesTable } from "../TuningV2Parts.js";
import { ChartCard, LegendSwatch } from "./chartPrimitives.js";
import { buildSearchAuditModel, type CandidateLedgerRow } from "./tuningChartsModel.js";

type StatusFilter = "all" | "passed" | "rejected" | "unsupported";

const STATUS_BADGE: Record<CandidateLedgerRow["status"], { label: string; className: string }> = {
  baseline: { label: "Baseline", className: "border-border bg-surface text-foreground-subtle" },
  passed: { label: "Passed", className: "border-success/30 bg-success/10 text-success" },
  rejected: { label: "Output drift", className: "border-warning/30 bg-warning/10 text-warning" },
  unsupported: { label: "Unsupported", className: "border-border bg-surface text-foreground-subtlest" },
};

export function TuningDecisionAuditPanel({
  profile,
  selectedIndex,
  onSelectCandidate,
  defaultLedgerOpen = true,
}: {
  readonly profile: OrvletEngineTuningProfile;
  readonly selectedIndex?: number | null;
  readonly onSelectCandidate?: (index: number) => void;
  readonly defaultLedgerOpen?: boolean;
}) {
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [ledgerOpen, setLedgerOpen] = useState(defaultLedgerOpen);
  const audit = buildSearchAuditModel(profile);
  const explanation = explainSettings(profile);

  const filteredRows = audit.rows.filter((row) => {
    if (filter === "all") return true;
    if (filter === "passed") return row.status === "passed" || row.status === "baseline";
    return row.status === filter;
  });

  const filters: ReadonlyArray<{ id: StatusFilter; label: string; count: number }> = [
    { id: "all", label: "All", count: audit.totals.total },
    { id: "passed", label: "Passed", count: audit.totals.passed + audit.totals.baseline },
    { id: "rejected", label: "Rejected", count: audit.totals.rejected },
    { id: "unsupported", label: "Unsupported", count: audit.totals.unsupported },
  ];

  return (
    <ChartCard
      testId="tuning-decision-audit-panel"
      title="Search funnel, guard audit & candidate ledger"
      subtitle="Every candidate must match baseline greedy tokens before speed or memory gains are accepted"
      rightMeta={
        <span className="font-mono">
          {`${audit.totals.total} tested · ${audit.totals.passed} passed · ${audit.totals.rejected} rejected · ${audit.totals.unsupported} unsupported`}
        </span>
      }
      legend={
        <>
          <LegendSwatch color="var(--color-success)" shape="bar" label="Passed token guard" />
          <LegendSwatch color="var(--color-foreground-subtle)" shape="bar" label="Baseline" />
          <LegendSwatch color="var(--color-warning)" shape="bar" label="Rejected (greedy output drift)" />
          <LegendSwatch color="var(--color-border-hover)" shape="bar" label="Unsupported by model/hardware" />
        </>
      }
    >
      <div className="space-y-4">
        {/* Visual stacked stage bars */}
        <div className="space-y-2" data-testid="tuning-funnel-stages">
          {audit.stages.map((stage) => {
            const total = Math.max(1, stage.total);
            const pct = (count: number) => `${(count / total) * 100}%`;
            return (
              <div key={stage.stage} className="grid grid-cols-[5.5rem_1fr_auto] items-center gap-3 text-ui-xs">
                <span className="font-medium text-foreground">{stage.stage}</span>
                <div
                  className="flex h-3 w-full overflow-hidden rounded-full bg-surface ring-1 ring-border"
                  role="img"
                  aria-label={`${stage.stage}: ${stage.passed + stage.baseline} passed or baseline, ${stage.rejected} rejected, ${stage.unsupported} unsupported`}
                >
                  {stage.baseline > 0 ? (
                    <div
                      style={{ width: pct(stage.baseline), backgroundColor: "var(--color-foreground-subtle)" }}
                      title={`Baseline: ${stage.baseline}`}
                    />
                  ) : null}
                  {stage.passed > 0 ? (
                    <div
                      style={{ width: pct(stage.passed), backgroundColor: "var(--color-success)" }}
                      title={`Passed: ${stage.passed}`}
                    />
                  ) : null}
                  {stage.rejected > 0 ? (
                    <div
                      style={{ width: pct(stage.rejected), backgroundColor: "var(--color-warning)" }}
                      title={`Rejected by token guard: ${stage.rejected}`}
                    />
                  ) : null}
                  {stage.unsupported > 0 ? (
                    <div
                      style={{ width: pct(stage.unsupported), backgroundColor: "var(--color-border-hover)" }}
                      title={`Unsupported: ${stage.unsupported}`}
                    />
                  ) : null}
                </div>
                <span className="font-mono tabular-nums text-foreground-subtle">{stage.total}</span>
              </div>
            );
          })}
        </div>

        {/* How Orvlet chose these settings */}
        <div className="space-y-2 rounded-lg border border-border bg-surface p-3" data-testid="tuning-decision-narrative">
          <p className="text-ui-sm font-medium text-foreground">How Orvlet chose these settings</p>
          <ul className="list-disc space-y-1 pl-5 text-ui-sm text-foreground-subtle" data-testid="orvlet-engine-tuning-explain">
            {explanation.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <div className="pt-1">
            <TuningChangesTable profile={profile} />
          </div>
        </div>

        {/* Expandable & filterable All tested candidates ledger */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter tested candidates">
              {filters.map((item) => (
                <Button
                  key={item.id}
                  type="button"
                  size="xs"
                  variant={filter === item.id ? "secondary" : "ghost"}
                  data-testid={`tuning-ledger-filter-${item.id}`}
                  onClick={() => {
                    setFilter(item.id);
                    if (!ledgerOpen) setLedgerOpen(true);
                  }}
                >
                  <span>{item.label}</span>
                  <span className="font-mono tabular-nums text-foreground-subtle">{item.count}</span>
                </Button>
              ))}
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="tuning-ledger-toggle"
              aria-expanded={ledgerOpen}
              onClick={() => setLedgerOpen((open) => !open)}
            >
              {ledgerOpen ? "Hide candidate ledger" : `Show all ${audit.totals.total} tested candidates`}
            </Button>
          </div>

          {ledgerOpen ? (
            <div className="overflow-x-auto rounded-lg border border-border" data-testid="tuning-candidate-ledger">
              <table className="w-full border-collapse text-left text-ui-xs">
                <thead className="border-b border-border bg-surface text-foreground-subtle">
                  <tr>
                    <th className="px-2.5 py-2 font-medium">Candidate</th>
                    <th className="px-2.5 py-2 font-medium">Stage</th>
                    <th className="px-2.5 py-2 font-medium">Status</th>
                    <th className="px-2.5 py-2 text-right font-medium">Prefill</th>
                    <th className="px-2.5 py-2 text-right font-medium">Decode</th>
                    <th className="px-2.5 py-2 text-right font-medium">Peak RAM</th>
                    <th className="px-2.5 py-2 text-right font-medium">TTFT</th>
                    <th className="px-2.5 py-2 font-medium">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {filteredRows.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="px-3 py-4 text-center text-foreground-subtle">
                        No candidates match this filter.
                      </td>
                    </tr>
                  ) : (
                    filteredRows.map((row) => {
                      const badge = STATUS_BADGE[row.status];
                      const selected = selectedIndex === row.index;
                      return (
                        <tr
                          key={row.index}
                          data-testid="tuning-ledger-row"
                          data-status={row.status}
                          onClick={() => onSelectCandidate?.(row.index)}
                          className={
                            selected
                              ? "bg-selected text-foreground"
                              : onSelectCandidate
                                ? "cursor-pointer hover:bg-hover"
                                : undefined
                          }
                        >
                          <td className="px-2.5 py-2 font-medium text-foreground">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span>{row.label}</span>
                              {row.isChosen ? (
                                <span className="rounded-sm border border-brand/40 bg-accent px-1.5 py-0.5 text-ui-xs text-foreground">
                                  Applied
                                </span>
                              ) : null}
                              {row.goals.map((g) => (
                                <span key={g} className="rounded-sm border border-border bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
                                  {GOAL_LABELS[g]}
                                </span>
                              ))}
                            </div>
                          </td>
                          <td className="px-2.5 py-2 text-foreground-subtle">{row.stageLabel}</td>
                          <td className="px-2.5 py-2">
                            <span className={`inline-flex rounded-sm border px-1.5 py-0.5 text-ui-xs ${badge.className}`}>
                              {badge.label}
                            </span>
                          </td>
                          <td className="px-2.5 py-2 text-right font-mono tabular-nums text-foreground-subtle">
                            {row.prefillTps != null ? `${row.prefillTps.toFixed(1)}` : "—"}
                          </td>
                          <td className="px-2.5 py-2 text-right font-mono tabular-nums text-foreground">
                            {row.decodeTps != null ? `${row.decodeTps.toFixed(1)}` : "—"}
                          </td>
                          <td className="px-2.5 py-2 text-right font-mono tabular-nums text-foreground-subtle">
                            {row.peakMemoryGiB != null ? `${row.peakMemoryGiB.toFixed(2)} GiB` : "—"}
                          </td>
                          <td className="px-2.5 py-2 text-right font-mono tabular-nums text-foreground-subtle">
                            {row.firstTokenMs != null ? `${Math.round(row.firstTokenMs)} ms` : "—"}
                          </td>
                          <td className="max-w-[20rem] px-2.5 py-2 text-foreground-subtle">
                            {row.reason ?? (row.onFront ? "Pareto optimal" : "—")}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      </div>
    </ChartCard>
  );
}
