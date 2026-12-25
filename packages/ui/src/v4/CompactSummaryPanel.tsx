// The summary that replaced the older messages, shown when a compaction marker is opened
// (specs/model-context-compaction.md, "Summary behind the compaction marker"; row 2422).

/** Whether a compaction marker has a summary to open: a finished compaction that carries text. */
export function compactMarkerHasSummary(marker: { status: string; summaryText?: string }): boolean {
  return marker.status === "success" && typeof marker.summaryText === "string" && marker.summaryText.trim().length > 0;
}

/** The label suffix that tells the user the marker opens. */
export function compactSummaryToggleText(open: boolean): string {
  return open ? "Hide summary" : "Show summary";
}

export function CompactSummaryPanel({ rowId, text }: { rowId: number; text: string }) {
  return (
    <div
      data-testid={`compact-summary-${rowId}`}
      data-row-id={rowId}
      role="region"
      aria-label="Compaction summary"
      className="mx-4 mb-2 max-h-80 overflow-auto rounded-md border border-border/50 bg-[var(--color-background-elevated,transparent)] px-3 py-2 text-ui-base text-[var(--color-foreground-muted,inherit)]"
    >
      <p className="mb-1 text-ui-sm text-[var(--color-foreground-subtle)]">
        This summary replaced the older messages in the model&apos;s context.
      </p>
      <pre className="whitespace-pre-wrap break-words font-sans">{text}</pre>
    </div>
  );
}
