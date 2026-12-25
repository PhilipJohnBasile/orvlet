// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Categorized Version History section for Project Parity Ledger (specs/project-parity-ledger.md).
 */
import { useState } from "react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { normalizeParityStatus, type ParityVersion } from "@orvlet/shared/parity-ledger";
import { cn } from "@/components/lib/utils.js";
import { PageSection } from "@/components/ui/page-shell.js";
import { statusPillClass, type ParityVersionDiffSummary } from "./parityLedgerUiHelpers.js";

export interface ParityLedgerVersionHistoryProps {
  version: ParityVersion;
  isBaseline: boolean;
  totalVersionedRows: number;
  versionDiff: ParityVersionDiffSummary;
  onInspectRow: (rowId: number) => void;
}

export function ParityLedgerVersionHistory({
  version,
  isBaseline,
  totalVersionedRows,
  versionDiff,
  onInspectRow,
}: ParityLedgerVersionHistoryProps) {
  const [expanded, setExpanded] = useState(true);
  const totalChanges =
    versionDiff.added.length +
    versionDiff.statusMoves.length +
    versionDiff.revisions.length +
    versionDiff.evidenceUpdates.length;

  const summaryText = [
    versionDiff.added.length ? `${versionDiff.added.length} added` : "",
    versionDiff.statusMoves.length
      ? `${versionDiff.statusMoves.length} status change${versionDiff.statusMoves.length === 1 ? "" : "s"}`
      : "",
    versionDiff.revisions.length
      ? `${versionDiff.revisions.length} requirement revision${versionDiff.revisions.length === 1 ? "" : "s"}`
      : "",
    versionDiff.evidenceUpdates.length
      ? `${versionDiff.evidenceUpdates.length} evidence update${versionDiff.evidenceUpdates.length === 1 ? "" : "s"}`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <PageSection
      title="Version history"
      description={version.title}
      actions={
        <span className="rounded-md border border-border bg-muted px-2 py-0.5 text-ui-xs font-medium tabular-nums text-foreground-subtle">
          {version.id} · {version.date}
        </span>
      }
      dividers={false}
    >
      {version.notes.length > 0 ? (
        <ul className="max-w-[70ch] list-disc space-y-1 pl-5 text-ui-sm text-foreground">
          {version.notes.map((note, idx) => (
            <li key={idx}>{note}</li>
          ))}
        </ul>
      ) : null}

      {isBaseline ? (
        <p className="text-ui-xs text-foreground-subtle">Baseline audit snapshot ({totalVersionedRows} rows).</p>
      ) : totalChanges === 0 ? (
        <p className="text-ui-xs text-foreground-subtle">No rows added or changed in {version.id}.</p>
      ) : (
        <div className="flex flex-col gap-2">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex w-fit items-center gap-1 text-ui-sm font-medium text-primary hover:underline"
          >
            {expanded ? <ChevronDownIcon className="size-4" /> : <ChevronRightIcon className="size-4" />}
            {summaryText} in {version.id}
          </button>
          {expanded ? (
            <ul className="divide-y divide-border border-y border-border text-ui-sm">
              {versionDiff.added.map((item) => (
                <li key={`add-${item.ledgerIndex}`} className="grid grid-cols-1 items-baseline gap-2 py-2 md:grid-cols-[180px_1fr_auto]">
                  <span className="text-foreground-subtle">{item.app}</span>
                  <span>
                    <button
                      type="button"
                      onClick={() => onInspectRow(item.ledgerIndex)}
                      className="mr-1.5 rounded bg-primary/12 px-1.5 py-0.5 font-mono text-ui-xs font-medium text-primary"
                    >
                      #{item.ledgerIndex}
                    </button>
                    {item.feature}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="rounded bg-primary/12 px-1.5 py-0.5 text-ui-xs font-medium text-primary">Added</span>
                    <span className={cn("rounded-md border px-2 py-0.5 text-ui-xs font-semibold", statusPillClass(item.status))}>
                      {item.status}
                    </span>
                  </span>
                </li>
              ))}
              {versionDiff.statusMoves.map((item) => (
                <li key={`mv-${item.ledgerIndex}`} className="grid grid-cols-1 items-baseline gap-2 py-2 md:grid-cols-[180px_1fr_auto]">
                  <span className="text-foreground-subtle">{item.app}</span>
                  <span>
                    <button
                      type="button"
                      onClick={() => onInspectRow(item.ledgerIndex)}
                      className="mr-1.5 rounded bg-primary/12 px-1.5 py-0.5 font-mono text-ui-xs font-medium text-primary"
                    >
                      #{item.ledgerIndex}
                    </button>
                    {item.feature}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className={cn("rounded-md border px-2 py-0.5 text-ui-xs font-semibold", statusPillClass(item.fromStatus))}>
                      {item.fromStatus}
                    </span>
                    <span className="text-foreground-subtle">→</span>
                    <span className={cn("rounded-md border px-2 py-0.5 text-ui-xs font-semibold", statusPillClass(item.toStatus))}>
                      {item.toStatus}
                    </span>
                  </span>
                </li>
              ))}
              {versionDiff.revisions.map((item) => (
                <li key={`rev-${item.ledgerIndex}`} className="grid grid-cols-1 items-baseline gap-2 py-2 md:grid-cols-[180px_1fr_auto]">
                  <span className="text-foreground-subtle">{item.app}</span>
                  <span>
                    <button
                      type="button"
                      onClick={() => onInspectRow(item.ledgerIndex)}
                      className="mr-1.5 rounded bg-primary/12 px-1.5 py-0.5 font-mono text-ui-xs font-medium text-primary"
                    >
                      #{item.ledgerIndex}
                    </button>
                    {item.feature}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className={cn("rounded-md border px-2 py-0.5 text-ui-xs font-semibold", statusPillClass(item.status))}>
                      {item.status}
                    </span>
                    <span className="text-ui-xs text-foreground-subtle">requirement revised</span>
                  </span>
                </li>
              ))}
              {versionDiff.evidenceUpdates.map((item) => (
                <li key={`ev-${item.ledgerIndex}`} className="grid grid-cols-1 items-baseline gap-2 py-2 md:grid-cols-[180px_1fr_auto]">
                  <span className="text-foreground-subtle">{item.app}</span>
                  <span>
                    <button
                      type="button"
                      onClick={() => onInspectRow(item.ledgerIndex)}
                      className="mr-1.5 rounded bg-primary/12 px-1.5 py-0.5 font-mono text-ui-xs font-medium text-primary"
                    >
                      #{item.ledgerIndex}
                    </button>
                    {item.feature}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className={cn("rounded-md border px-2 py-0.5 text-ui-xs font-semibold", statusPillClass(item.status))}>
                      {normalizeParityStatus(item.status)}
                    </span>
                    <span className="text-ui-xs text-foreground-subtle">evidence updated</span>
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}
    </PageSection>
  );
}
