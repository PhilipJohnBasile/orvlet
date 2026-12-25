// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Browsable workspace Decision Ledger (D-NN) view (specs/cross-lab-5x5-council.md).
import { useMemo, useState } from "react";
import { Download, ExternalLink, FileCode2, Search } from "lucide-react";
import type { DecisionId, DecisionLedgerEntry, DecisionStatus } from "@orvlet/shared/model-comparisons";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { PageShell } from "@/components/ui/page-shell.js";
import { cn } from "@/components/lib/utils.js";

type StatusFilter = "all" | DecisionStatus;

const FILTERS: ReadonlyArray<{ id: StatusFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "ratified", label: "Ratified" },
  { id: "amended", label: "Amended" },
  { id: "deadlocked", label: "Deadlocked" },
  { id: "rejected", label: "Rejected" },
  { id: "superseded", label: "Superseded" },
];

interface CouncilDecisionLedgerViewProps {
  entries: readonly DecisionLedgerEntry[];
  busy: boolean;
  workspaceLabel: string;
  onOpenSession: (comparisonId: string) => void;
  onExportMarkdown: () => void;
  onExportClaimCapsule: (decisionId: DecisionId) => void;
  onSupersede?: (decisionId: DecisionId, supersededByDecisionId: DecisionId) => void;
}

export function CouncilDecisionLedgerView({
  entries,
  busy,
  workspaceLabel,
  onOpenSession,
  onExportMarkdown,
  onExportClaimCapsule,
  onSupersede,
}: CouncilDecisionLedgerViewProps) {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<DecisionId | null>(entries[0]?.decisionId ?? null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((entry) => {
      if (statusFilter !== "all" && entry.status !== statusFilter) return false;
      if (!q) return true;
      const haystack = [
        entry.decisionId,
        entry.title,
        entry.actionPlan,
        ...entry.motions.flatMap((m) => [m.motionId, m.title, m.proposal, ...m.mergedKillSwitches]),
      ].join(" ").toLowerCase();
      return haystack.includes(q);
    });
  }, [entries, query, statusFilter]);

  const active = filtered.find((e) => e.decisionId === selectedId) ?? filtered[0] ?? null;

  return (
    <PageShell
      width="wide"
      title="Decision Ledger"
      description={`Numbered council decisions persisted for ${workspaceLabel || "this workspace"}.`}
      actions={
        <Button type="button" size="sm" variant="outline" disabled={busy || entries.length === 0} data-testid="ledger-export-markdown" onClick={onExportMarkdown}>
          <Download className="size-4" aria-hidden /> Export DECISION_LEDGER.md
        </Button>
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2" data-testid="council-decision-ledger">
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filter decisions by status">
          {FILTERS.map((filter) => (
            <Button
              key={filter.id}
              type="button"
              size="sm"
              variant={statusFilter === filter.id ? "selected" : "ghost"}
              onClick={() => setStatusFilter(filter.id)}
            >
              {filter.label}
            </Button>
          ))}
        </div>
        <div className="relative w-64">
          <Search className="pointer-events-none absolute left-2.5 top-2 size-4 text-foreground-subtle" aria-hidden />
          <Input
            aria-label="Search decisions by ID, motion, or kill-switch"
            placeholder="Search D-NN, motions, kill-switches"
            className="h-8 pl-8"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-xl border border-border bg-card p-6 text-ui-sm text-foreground-subtle">
          {entries.length === 0
            ? "No ratified 5×5 Cross-Lab Council decisions yet. Complete a 5×5 Council session and record it to create D-01."
            : "No decisions match the active filter."}
        </div>
      ) : (
        <div className="grid gap-4 @2xl:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
          <ul className="space-y-1.5" aria-label="Decision list">
            {filtered.map((entry) => {
              const isSelected = active?.decisionId === entry.decisionId;
              return (
                <li key={entry.decisionId}>
                  <button
                    type="button"
                    data-testid={`ledger-row-${entry.decisionId}`}
                    aria-current={isSelected ? "true" : undefined}
                    onClick={() => setSelectedId(entry.decisionId)}
                    className={cn(
                      "w-full rounded-xl border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                      isSelected ? "border-brand bg-accent" : "border-border bg-card hover:bg-surface-hover",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-ui-sm font-medium tabular-nums text-foreground">
                        {entry.decisionId}
                      </span>
                      <Badge variant="outline">{entry.status}</Badge>
                    </div>
                    <p className="mt-1 truncate text-ui-sm text-foreground">{entry.title}</p>
                    <p className="mt-0.5 font-mono text-ui-xs tabular-nums text-foreground-subtle">
                      {entry.motions.length} motions · {new Date(entry.createdAt).toISOString().slice(0, 10)}
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>

          {active ? (
            <article className="space-y-4 rounded-xl border border-border bg-card p-4" data-testid="ledger-detail">
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline" className="font-mono tabular-nums">{active.decisionId}</Badge>
                    <h2 className="text-ui-lg font-medium text-foreground">{active.title}</h2>
                    <Badge variant="outline">{active.status}</Badge>
                  </div>
                  <p className="text-ui-xs text-foreground-subtle">
                    Chair: {active.chairModel}
                    {active.telemetry
                      ? ` · Effective votes ${active.telemetry.effectiveVotes.toFixed(1)}/${active.telemetry.seatCount}`
                      : ""}
                    {active.supersededByDecisionId ? ` · Superseded by ${active.supersededByDecisionId}` : ""}
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <Button type="button" size="sm" variant="outline" onClick={() => onOpenSession(active.councilSessionId)}>
                    <ExternalLink className="size-3.5" aria-hidden /> Open council
                  </Button>
                  <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="ledger-export-capsule" onClick={() => onExportClaimCapsule(active.decisionId)}>
                    <FileCode2 className="size-3.5" aria-hidden /> Export Claim Capsule
                  </Button>
                  {onSupersede && active.status !== "superseded" && entries.length > 1 ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        const newestOther = entries.find((candidate) => candidate.decisionId !== active.decisionId);
                        if (newestOther) onSupersede(active.decisionId, newestOther.decisionId);
                      }}
                    >
                      Mark superseded
                    </Button>
                  ) : null}
                </div>
              </div>

              <div className="space-y-1">
                <h3 className="text-ui-base font-medium text-foreground">Action plan</h3>
                <p className="whitespace-pre-wrap break-words text-ui-sm text-foreground">{active.actionPlan}</p>
              </div>

              <div className="space-y-2">
                <h3 className="text-ui-base font-medium text-foreground">Binding motions</h3>
                {active.motions.map((motion) => (
                  <div key={motion.motionId} className="space-y-1 rounded-lg border border-border bg-surface p-2.5 text-ui-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-foreground">
                        <span className="font-mono">{motion.motionId}</span> · {motion.title}
                      </span>
                      <span className="font-mono tabular-nums text-foreground-subtle">
                        YES {motion.yesCount} / AMEND {motion.amendCount} / NO {motion.noCount} · {motion.outcome}
                      </span>
                    </div>
                    {motion.mergedAcceptanceGates.length > 0 ? (
                      <p className="text-foreground-subtle">Gates: {motion.mergedAcceptanceGates.join("; ")}</p>
                    ) : null}
                    {motion.mergedKillSwitches.length > 0 ? (
                      <p className="text-foreground-subtle">Kill-switches: {motion.mergedKillSwitches.join("; ")}</p>
                    ) : null}
                  </div>
                ))}
              </div>

              <div className="space-y-1.5">
                <h3 className="text-ui-base font-medium text-foreground">Seat transcripts</h3>
                <ul className="divide-y divide-border rounded-lg border border-border text-ui-xs">
                  {active.roster.map((seat) => (
                    <li key={seat.seatId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
                      <span>
                        <span className="font-mono text-foreground-subtle">{seat.seatId}</span>{" "}
                        <span className="font-medium text-foreground">{seat.title}</span>{" "}
                        <span className="text-foreground-subtle">({seat.resolvedModel})</span>
                      </span>
                      <span className="font-mono text-foreground-subtle">
                        {seat.taskId ? `task ${seat.taskId}` : "text-only"}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </article>
          ) : null}
        </div>
      )}
    </PageShell>
  );
}
