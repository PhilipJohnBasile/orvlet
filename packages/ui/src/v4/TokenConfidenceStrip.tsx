import { memo } from "react";
import type { LoopMonitorMetrics } from "@orvlet/shared/loop-monitor";

/** Compact, numbers-only streaming diagnostics; absent when a model supplies no token signal. */
export const TokenConfidenceStrip = memo(function TokenConfidenceStrip({
  metrics,
}: {
  metrics: LoopMonitorMetrics | undefined;
}) {
  if (!metrics) return null;
  const confidence = Math.min(1, Math.max(0, metrics.confidence));
  return (
    <div
      className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border bg-card px-2 py-1 text-ui-xs text-foreground-subtle"
      aria-label="Token confidence diagnostics"
      role="group"
      data-testid="token-confidence-strip"
    >
      <span>Confidence {(confidence * 100).toFixed(0)}%</span>
      <span>{metrics.tokens} scored tokens</span>
      {metrics.entropy === undefined ? null : <span>Entropy {metrics.entropy.toFixed(2)}</span>}
      {metrics.perplexity === undefined ? null : (
        <span>
          Perplexity {metrics.perplexity >= 1000 ? metrics.perplexity.toExponential(2) : metrics.perplexity.toFixed(2)}
        </span>
      )}
      <span
        className="h-1 min-w-16 flex-1 overflow-hidden rounded-full bg-background-tertiary"
        role="meter"
        aria-label="Token confidence"
        aria-valuemin={0}
        aria-valuemax={1}
        aria-valuenow={confidence}
      >
        <span
          className="block h-full rounded-full bg-foreground-subtlest"
          style={{ width: `${Math.round(confidence * 100)}%` }}
        />
      </span>
    </div>
  );
});
