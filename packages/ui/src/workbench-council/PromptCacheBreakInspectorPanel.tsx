// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useMemo, useState } from "react";
import {
  inspectPromptCacheTimeline,
  type PromptCacheBreakCause,
  type PromptCacheBreakReport,
  type PromptCacheInspectionOptions,
  type PromptCacheTimelineSummary,
  type PromptTurnSnapshot,
} from "@orvlet/shared/workbench/prompt-cache-inspector";
import { cn } from "../components/lib/utils.js";
import { Badge } from "../components/ui/badge.js";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.js";
import { Empty } from "../components/ui/empty.js";
import { Progress } from "../components/ui/progress.js";

export interface PromptCacheBreakInspectorPanelProps {
  readonly turns?: readonly PromptTurnSnapshot[];
  readonly summary?: PromptCacheTimelineSummary;
  readonly options?: PromptCacheInspectionOptions;
  readonly selectedTurnIndex?: number;
  readonly onSelectTurn?: (index: number, report: PromptCacheBreakReport) => void;
  readonly className?: string;
}

const CAUSE_METADATA: Readonly<
  Record<PromptCacheBreakCause, { readonly label: string; readonly tone: "success" | "warning" | "destructive" }>
> = {
  static_hit: { label: "Static prefix hit", tone: "success" },
  tools_schema_mutation: { label: "Tools schema mutation", tone: "destructive" },
  system_prompt_mutation: { label: "System prompt mutation", tone: "destructive" },
  dropped_reasoning_content: { label: "Dropped reasoning content", tone: "warning" },
  timestamp_or_nonce_drift: { label: "Timestamp or nonce drift", tone: "warning" },
  history_compaction: { label: "History compaction", tone: "warning" },
  prefix_mismatch: { label: "Prefix mismatch", tone: "destructive" },
};

function formatPercent(ratio: number): string {
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  return `${(clamped * 100).toFixed(1)}%`;
}

function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0.0 ms";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms.toFixed(1)} ms`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB"] as const;
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const unit = units[idx] ?? "B";
  return `${idx === 0 ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

function causeBadgeClass(tone: "success" | "warning" | "destructive"): string {
  if (tone === "success") return "border-success/30 bg-success/10 text-success";
  if (tone === "warning") return "border-warning/30 bg-warning/10 text-warning";
  return "border-destructive/30 bg-destructive/10 text-destructive";
}

function formatTokenList(tokens: readonly (number | string)[]): string {
  return tokens.length > 0 ? tokens.map(String).join(" ") : "—";
}

export function PromptCacheBreakInspectorPanel({
  turns,
  summary: providedSummary,
  options,
  selectedTurnIndex: controlledIndex,
  onSelectTurn,
  className,
}: PromptCacheBreakInspectorPanelProps) {
  const summary = useMemo<PromptCacheTimelineSummary>(() => {
    if (providedSummary) return providedSummary;
    return inspectPromptCacheTimeline(turns ?? [], options);
  }, [providedSummary, turns, options]);

  const defaultSelectedIndex = useMemo(() => {
    const firstBreakIdx = summary.reports.findIndex((item) => item.firstDivergenceIndex !== null);
    if (firstBreakIdx >= 0) return firstBreakIdx;
    return Math.max(0, summary.reports.length - 1);
  }, [summary.reports]);

  const [uncontrolledIndex, setUncontrolledIndex] = useState<number>(defaultSelectedIndex);
  const rawIndex = controlledIndex ?? uncontrolledIndex;
  const activeIndex =
    summary.reports.length > 0 ? Math.max(0, Math.min(rawIndex, summary.reports.length - 1)) : -1;
  const activeReport = activeIndex >= 0 ? summary.reports[activeIndex] : undefined;

  const handleSelect = (index: number) => {
    const report = summary.reports[index];
    if (!report) return;
    if (controlledIndex === undefined) setUncontrolledIndex(index);
    onSelectTurn?.(index, report);
  };

  if (summary.reports.length === 0 || !activeReport) {
    return (
      <Card
        size="sm"
        role="region"
        aria-label="Prompt cache break inspector"
        data-testid="prompt-cache-inspector-panel"
        className={className}
      >
        <CardHeader>
          <CardTitle>Prompt cache break inspector</CardTitle>
          <CardDescription>Token-level prefix divergence and KV reprefill attribution</CardDescription>
        </CardHeader>
        <CardContent>
          <Empty
            title="No consecutive turns to inspect"
            description="Record at least two prompt turn snapshots to measure prefix reuse, wasted reprefill tokens, and cache break causes."
          />
        </CardContent>
      </Card>
    );
  }

  const activeCauseMeta = CAUSE_METADATA[activeReport.cause];
  const barTotal = Math.max(
    1,
    activeReport.reusedPrefixTokens + activeReport.wastedReprefillTokens,
  );
  const reusedShare = activeReport.reusedPrefixTokens / barTotal;
  const wastedShare = activeReport.wastedReprefillTokens / barTotal;

  return (
    <Card
      size="sm"
      role="region"
      aria-label="Prompt cache break inspector"
      data-testid="prompt-cache-inspector-panel"
      className={cn("min-w-0", className)}
    >
      <CardHeader className="border-b border-border">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>Prompt cache break inspector</CardTitle>
            <CardDescription className="text-ui-sm">
              {summary.reports.length} turn transition{summary.reports.length === 1 ? "" : "s"} analyzed
            </CardDescription>
          </div>
          <Badge
            variant="outline"
            data-testid="prompt-cache-overall-hit-ratio"
            className="font-mono tabular-nums"
          >
            Avg hit {formatPercent(summary.averageCacheHitRatio)}
          </Badge>
        </div>
      </CardHeader>

      <CardContent className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label="Prompt cache summary metrics">
          <div className="rounded-lg border border-border bg-surface px-2.5 py-2">
            <div className="text-ui-sm font-medium text-foreground-subtle">Cache hit ratio</div>
            <div
              data-testid="prompt-cache-active-hit-ratio"
              className="font-mono text-ui-base font-medium tabular-nums text-foreground"
            >
              {formatPercent(activeReport.cacheHitRatio)}
            </div>
          </div>
          <div className="rounded-lg border border-border bg-surface px-2.5 py-2">
            <div className="text-ui-sm font-medium text-foreground-subtle">First divergence</div>
            <div
              data-testid="prompt-cache-divergence-index"
              className="font-mono text-ui-base font-medium tabular-nums text-foreground"
            >
              {activeReport.firstDivergenceIndex === null
                ? "None (exact hit)"
                : `Token #${activeReport.firstDivergenceIndex}`}
            </div>
          </div>
          <div className="rounded-lg border border-border bg-surface px-2.5 py-2">
            <div className="text-ui-sm font-medium text-foreground-subtle">Wasted prefill</div>
            <div
              data-testid="prompt-cache-wasted-ms"
              className="font-mono text-ui-base font-medium tabular-nums text-foreground"
            >
              {formatMs(activeReport.wastedPrefillMs)}
            </div>
          </div>
          <div className="rounded-lg border border-border bg-surface px-2.5 py-2">
            <div className="text-ui-sm font-medium text-foreground-subtle">Extra KV writes</div>
            <div
              data-testid="prompt-cache-extra-kv-bytes"
              className="font-mono text-ui-base font-medium tabular-nums text-foreground"
            >
              {formatBytes(activeReport.extraKvBytes)}
            </div>
          </div>
        </div>

        <section
          aria-label="Selected turn cache break details"
          data-testid="prompt-cache-selected-detail"
          className="flex flex-col gap-2.5 rounded-lg border border-border bg-surface p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 text-ui-sm text-foreground">
              <span className="font-medium">Transition</span>
              <span className="font-mono text-foreground-subtle">
                {activeReport.previousTurnId} → {activeReport.currentTurnId}
              </span>
              {activeReport.divergentSegmentKind ? (
                <Badge variant="secondary" className="font-mono">
                  {activeReport.divergentSegmentKind}
                </Badge>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge
                variant="outline"
                data-testid="prompt-cache-cause-badge"
                data-cause={activeReport.cause}
                className={causeBadgeClass(activeCauseMeta.tone)}
              >
                {activeCauseMeta.label}
              </Badge>
              <span
                data-testid="prompt-cache-cause-code"
                className="font-mono text-ui-xs text-foreground-subtlest"
              >
                {activeReport.cause}
              </span>
            </div>
          </div>

          <p data-testid="prompt-cache-cause-detail" className="text-ui-sm text-foreground-subtle">
            {activeReport.causeDetail}
          </p>

          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-ui-sm text-foreground-subtle">
              <span>Reused vs. wasted reprefill tokens</span>
              <span data-testid="prompt-cache-token-counts" className="font-mono tabular-nums text-foreground">
                Reused {activeReport.reusedPrefixTokens} · Wasted {activeReport.wastedReprefillTokens} · Fresh{" "}
                {activeReport.freshlyPrefilledTokens}
              </span>
            </div>
            <Progress
              value={100}
              aria-label={`Reused ${activeReport.reusedPrefixTokens} tokens, wasted ${activeReport.wastedReprefillTokens} reprefill tokens`}
              data-testid="prompt-cache-token-bar"
              className="h-2 rounded-md bg-border"
              segments={[
                { id: "reused", percent: reusedShare, className: "bg-success" },
                { id: "wasted", percent: wastedShare, className: "bg-destructive" },
              ]}
            />
            <div className="flex flex-wrap items-center justify-between gap-2 text-ui-xs text-foreground-subtlest">
              <span>
                Cumulative wasted: <span className="font-mono tabular-nums">{summary.totalWastedReprefillTokens}</span>{" "}
                tokens ({formatMs(summary.totalWastedPrefillMs)}, {formatBytes(summary.totalExtraKvBytes)})
              </span>
              <span>
                Prev retention: <span className="font-mono tabular-nums">{formatPercent(activeReport.previousPrefixRetentionRatio)}</span>
              </span>
            </div>
          </div>

          {activeReport.divergentSnippet ? (
            <div
              data-testid="prompt-cache-divergent-snippet"
              className="grid gap-2 rounded-md border border-border bg-card p-2 text-ui-sm sm:grid-cols-2"
            >
              <div className="min-w-0">
                <div className="text-ui-xs text-foreground-subtlest">Previous token window</div>
                <div className="truncate font-mono text-ui-sm text-foreground-subtle">
                  {formatTokenList(activeReport.divergentSnippet.contextWindowBefore)}{" "}
                  <span className="rounded-sm bg-diff-removed px-1 text-diff-removed-foreground">
                    {activeReport.divergentSnippet.previousToken === null
                      ? "∅"
                      : String(activeReport.divergentSnippet.previousToken)}
                  </span>
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-ui-xs text-foreground-subtlest">Current token window</div>
                <div className="truncate font-mono text-ui-sm text-foreground-subtle">
                  {formatTokenList(activeReport.divergentSnippet.contextWindowBefore)}{" "}
                  <span className="rounded-sm bg-diff-added px-1 text-diff-added-foreground">
                    {activeReport.divergentSnippet.currentToken === null
                      ? "∅"
                      : String(activeReport.divergentSnippet.currentToken)}
                  </span>
                </div>
              </div>
            </div>
          ) : null}
        </section>

        <div className="flex flex-col gap-1.5">
          <div className="text-ui-sm font-medium text-foreground-subtle">Turn timeline</div>
          <div
            role="list"
            aria-label="Prompt cache per-turn timeline"
            data-testid="prompt-cache-timeline-list"
            className="flex flex-col gap-1"
          >
            {summary.reports.map((report, index) => {
              const isSelected = index === activeIndex;
              const meta = CAUSE_METADATA[report.cause];
              const rowLabel = `Turn ${report.previousTurnId} to ${report.currentTurnId}, cache hit ${formatPercent(report.cacheHitRatio)}, ${meta.label}, ${
                report.firstDivergenceIndex === null
                  ? "no divergence"
                  : `first divergence at token ${report.firstDivergenceIndex}`
              }`;
              return (
                <div key={`${report.previousTurnId}->${report.currentTurnId}`} role="listitem">
                  <button
                    type="button"
                    aria-label={rowLabel}
                    aria-pressed={isSelected}
                    aria-current={isSelected ? "step" : undefined}
                    data-testid={`prompt-cache-turn-row-${index}`}
                    onClick={() => handleSelect(index)}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-ui-sm transition-colors",
                      isSelected
                        ? "border-brand bg-card-selected text-foreground"
                        : "border-border bg-card text-foreground-subtle hover:bg-hover hover:text-foreground",
                    )}
                  >
                    <span className="min-w-0 truncate font-mono text-ui-sm">
                      {report.previousTurnId} → {report.currentTurnId}
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <span className="font-mono text-ui-xs tabular-nums">
                        {formatPercent(report.cacheHitRatio)}
                      </span>
                      <span className="font-mono text-ui-xs tabular-nums text-foreground-subtlest">
                        {report.firstDivergenceIndex === null ? "Hit" : `@${report.firstDivergenceIndex}`}
                      </span>
                      <Badge variant="outline" className={causeBadgeClass(meta.tone)}>
                        {meta.label}
                      </Badge>
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
