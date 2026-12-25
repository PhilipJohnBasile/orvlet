// Usage from other coding agents' local session histories (row 3117; specs/other-agent-usage.md):
// tokens and estimated cost grouped by agent and model, unpriced models marked, and a Rescan button.
// Main reads the agents' own files on this Mac, read-only; nothing is sent anywhere.
import { RefreshCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { AppUsageRange } from "@orvlet/shared";
import { computeUsageCostUsd, formatCostUsd } from "@orvlet/shared/model-cost";
import { OTHER_AGENT_LABELS, otherAgentCacheHitRate, otherAgentCacheSavingsUsd, priceOtherAgentUsage, type OtherAgentScanResult } from "@orvlet/shared/other-agent-usage";
import type { UsageCatalogModel } from "@orvlet/shared/usage-model-view";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

export const TID_OTHER_AGENT_USAGE = "usage-other-agents";
const DAY_MS = 86_400_000;

function sinceFor(range: AppUsageRange): number | null {
  return range === "7d" ? Date.now() - 7 * DAY_MS : range === "30d" ? Date.now() - 30 * DAY_MS : null;
}

export function AppUsageOtherAgentsSection({ range, catalog }: { range: AppUsageRange; catalog: readonly UsageCatalogModel[] }) {
  const platform = useOptionalPlatform();
  const [result, setResult] = useState<OtherAgentScanResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [scanning, setScanning] = useState(false);
  const scan = useCallback(async () => {
    if (!platform?.scanOtherAgentUsage) return;
    setScanning(true);
    try {
      setResult(await platform.scanOtherAgentUsage({ sinceMs: sinceFor(range) }));
      setFailed(false);
    } catch (error) {
      logger.warn("[other-agent-usage] scan failed", error);
      setFailed(true);
    } finally {
      setScanning(false);
    }
  }, [platform, range]);
  useEffect(() => {
    void scan();
  }, [scan]);
  const rows = useMemo(
    () =>
      priceOtherAgentUsage(result?.usage ?? [], (row) => {
        const price = catalog.find((model) => model.modelId === row.modelId)?.price;
        return computeUsageCostUsd({ inputTokens: row.inputTokens, outputTokens: row.outputTokens, cachedInputTokens: row.cacheReadTokens, cacheWriteInputTokens: row.cacheWriteTokens }, price);
      }),
    [result, catalog],
  );
  if (!platform?.scanOtherAgentUsage) return null;
  const found = result?.sources.filter((source) => source.found) ?? [];
  const total = rows.reduce((sum, row) => sum + (row.costUsd ?? 0), 0);
  const unpriced = rows.some((row) => row.costSource === "none");
  return (
    <section className="space-y-3 rounded-xl bg-surface p-4" data-testid={TID_OTHER_AGENT_USAGE}>
      <div className="flex items-baseline justify-between gap-3">
        <div className="text-ui-base font-medium text-foreground">Other coding agents on this Mac</div>
        <Button type="button" size="sm" variant="outline" disabled={scanning} onClick={() => void scan()} data-testid="usage-other-agents-rescan">
          <RefreshCcw className="size-3.5" />
          Rescan
        </Button>
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        Read from the agents' own session histories on this Mac, read-only. Only token counts, model names and recorded costs are used; no message text and no network.
      </p>
      {failed ? (
        <p className="text-ui-sm text-destructive" role="alert">
          The histories could not be read.
        </p>
      ) : null}
      {result ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="usage-other-agents-sources">
          {found.length > 0
            ? `Found: ${found.map((source) => `${OTHER_AGENT_LABELS[source.agent]} (${source.filesRead})`).join(", ")}`
            : "No other coding agent history was found."}
        </p>
      ) : null}
      {rows.length > 0 ? (
        <div className="divide-y divide-border">
          {rows.map((row) => {
            const price = catalog.find((model) => model.modelId === row.modelId)?.price;
            const hit = otherAgentCacheHitRate(row);
            const saved = otherAgentCacheSavingsUsd(row, price);
            return (
            <div key={`${row.agent}/${row.providerId ?? ""}/${row.modelId}`} className="flex min-w-0 items-center gap-3 py-1.5 text-ui-sm" data-testid="usage-other-agents-row" data-agent={row.agent}>
              <span className="w-24 shrink-0 text-foreground-subtle">{OTHER_AGENT_LABELS[row.agent]}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-foreground">{row.modelId}</span>
              <span className="shrink-0 tabular-nums text-foreground-subtle">{(row.inputTokens + row.outputTokens).toLocaleString("en-US")} tokens</span>
              <span className="w-20 shrink-0 text-right tabular-nums text-foreground-subtle" data-testid="usage-other-agents-cache-hit">
                {hit === undefined ? "no cache" : `${Math.round(hit * 100)}% cached`}
              </span>
              <span className="w-28 shrink-0 text-right tabular-nums text-foreground" data-cost-source={row.costSource}>
                {row.costSource === "none" ? "unpriced" : `${formatCostUsd(row.costUsd)}${row.costSource === "estimated" ? " est." : ""}`}
                {saved !== undefined && saved > 0 ? <span className="block text-ui-xs text-foreground-subtle" data-testid="usage-other-agents-cache-saved">saved {formatCostUsd(saved)}</span> : null}
              </span>
            </div>
            );
          })}
          <div className="flex justify-between pt-2 text-ui-sm text-foreground" data-testid="usage-other-agents-total">
            <span>Total</span>
            <span className="tabular-nums">{unpriced ? `≥ ${formatCostUsd(total)}` : formatCostUsd(total)}</span>
          </div>
        </div>
      ) : null}
    </section>
  );
}
