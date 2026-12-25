// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Engine Diagnostics UI card for the Multi-Agent Concurrency & Latency-Knee Load Profiler
// (row 3283, kneebench parity; specs/roofline-and-concurrency-bench.md).
// Never sends network requests on mount; sweeps only when the user explicitly triggers a run.
import { useState } from "react";
import { Loader2Icon, PlayIcon } from "lucide-react";
import {
  DEFAULT_CONCURRENCY_LEVELS,
  parseConcurrencyLevels,
  type ConcurrencyKneeReceipt,
  type ConcurrencyKneeRunRequest,
} from "@orvlet/shared/concurrency-knee";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

function formatMetric(value: number | null, digits = 0): string {
  return value === null ? "n/a" : value.toFixed(digits);
}

export function ConcurrencyKneeCard({
  defaultBaseUrl = "http://127.0.0.1:8080/v1",
  defaultModel = "",
  onRunSweep,
}: {
  readonly defaultBaseUrl?: string;
  readonly defaultModel?: string;
  readonly onRunSweep?: (request: ConcurrencyKneeRunRequest) => Promise<ConcurrencyKneeReceipt>;
}) {
  const [baseUrl, setBaseUrl] = useState<string>(defaultBaseUrl);
  const [model, setModel] = useState<string>(defaultModel);
  const [levelsText, setLevelsText] = useState<string>(DEFAULT_CONCURRENCY_LEVELS.join(","));
  const [running, setRunning] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<ConcurrencyKneeReceipt | null>(null);

  const cliCommand = [
    "orvlet bench --concurrency-knee",
    `--url ${baseUrl.trim() || "http://127.0.0.1:8080/v1"}`,
    ...(model.trim() ? [`--model ${model.trim()}`] : []),
    `--levels ${levelsText.trim() || "1,2,4,8"}`,
    "--output concurrency-knee-receipt.json",
  ].join(" ");

  const runSweep = async () => {
    setError(null);
    let levels: number[];
    try {
      levels = parseConcurrencyLevels(levelsText);
    } catch (parseError) {
      setError(parseError instanceof Error ? parseError.message : String(parseError));
      return;
    }
    if (!onRunSweep) {
      setError("Host concurrency profiler is unavailable in this environment. Run the CLI command below instead.");
      return;
    }
    setRunning(true);
    try {
      const nextReceipt = await onRunSweep({
        baseUrl: baseUrl.trim(),
        ...(model.trim() ? { model: model.trim() } : {}),
        levels,
      });
      setReceipt(nextReceipt);
    } catch (runError) {
      setError(runError instanceof Error ? runError.message : String(runError));
    } finally {
      setRunning(false);
    }
  };

  return (
    <SettingsGroupCard>
      <section
        className="@container/concurrency-knee min-w-0 space-y-3 px-4 py-3.5"
        data-testid="concurrency-knee-card"
        aria-labelledby="concurrency-knee-title"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id="concurrency-knee-title" className="text-ui-base font-medium text-foreground">
                Multi-agent concurrency &amp; latency-knee profiler
              </h3>
              <Badge variant="outline">On-demand sweep</Badge>
            </div>
            <p className="max-w-[74ch] text-ui-sm text-foreground-subtle">
              Sweep parallel streams (for example 1, 2, 4, 8) against any local or LAN OpenAI-compatible server to
              locate the ITL/throughput saturation knee and size parallel slots and KV precision.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={running}
            onClick={() => void runSweep()}
            data-testid="concurrency-knee-run-button"
          >
            {running ? (
              <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <PlayIcon className="size-3.5" aria-hidden="true" />
            )}
            {running ? "Sweeping streams…" : "Run concurrency sweep"}
          </Button>
        </div>

        <div className="grid grid-cols-1 gap-2.5 @xl/concurrency-knee:grid-cols-3">
          <label className="min-w-0 space-y-1">
            <span className="block text-ui-xs font-medium text-foreground-subtle">Local / LAN endpoint URL</span>
            <Input
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder="http://127.0.0.1:8080/v1"
              aria-label="Local or LAN OpenAI-compatible endpoint URL"
              data-testid="concurrency-knee-url-input"
              className="font-mono text-ui-sm"
            />
          </label>
          <label className="min-w-0 space-y-1">
            <span className="block text-ui-xs font-medium text-foreground-subtle">Model ID (optional)</span>
            <Input
              value={model}
              onChange={(event) => setModel(event.target.value)}
              placeholder="Auto-detect first chat model"
              aria-label="Model identifier"
              data-testid="concurrency-knee-model-input"
              className="font-mono text-ui-sm"
            />
          </label>
          <label className="min-w-0 space-y-1">
            <span className="block text-ui-xs font-medium text-foreground-subtle">Concurrency levels</span>
            <Input
              value={levelsText}
              onChange={(event) => setLevelsText(event.target.value)}
              placeholder="1,2,4,8"
              aria-label="Comma-separated concurrency levels"
              data-testid="concurrency-knee-levels-input"
              className="font-mono text-ui-sm"
            />
          </label>
        </div>

        {error ? (
          <p role="alert" className="text-ui-sm text-destructive" data-testid="concurrency-knee-error">
            {error}
          </p>
        ) : null}

        {receipt ? (
          <div className="min-w-0 space-y-3 border-t border-border pt-3" data-testid="concurrency-knee-results">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2" data-testid="concurrency-knee-verdict">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-ui-sm font-medium text-foreground">{receipt.knee.summary}</p>
                <p className="text-ui-xs text-foreground-subtle">
                  Model <span className="font-mono">{receipt.model}</span> · Peak aggregate{" "}
                  <span className="font-mono">{receipt.knee.peakAggregateTps.toFixed(1)} tok/s</span>
                  {receipt.knee.peakConcurrency ? ` at ${receipt.knee.peakConcurrency} streams` : ""}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="secondary" data-testid="concurrency-knee-slots-badge">
                  Knee: {receipt.knee.kneeConcurrency ?? "n/a"} slots
                </Badge>
                <Badge variant="outline" data-testid="concurrency-knee-kv-badge">
                  KV: {receipt.recommendations.recommendedKvCacheMode}
                </Badge>
              </div>
            </div>

            <div className="overflow-x-auto rounded-lg border border-border">
              <table className="w-full border-collapse text-left text-ui-xs" data-testid="concurrency-knee-table">
                <thead>
                  <tr className="border-b border-border bg-surface text-foreground-subtle">
                    <th className="px-2.5 py-1.5 font-medium">Streams</th>
                    <th className="px-2.5 py-1.5 font-medium">OK</th>
                    <th className="px-2.5 py-1.5 font-medium">TTFT p50</th>
                    <th className="px-2.5 py-1.5 font-medium">TTFT p95</th>
                    <th className="px-2.5 py-1.5 font-medium">ITL mean / p95</th>
                    <th className="px-2.5 py-1.5 font-medium">Aggregate</th>
                  </tr>
                </thead>
                <tbody>
                  {receipt.levels.map((level) => {
                    const isKnee = receipt.knee.kneeConcurrency === level.concurrency;
                    const isSaturated = receipt.knee.saturatedAtConcurrency === level.concurrency;
                    return (
                      <tr key={level.concurrency} className="border-b border-border last:border-b-0">
                        <td className="px-2.5 py-1.5 font-mono text-foreground">
                          {level.concurrency}
                          {isKnee ? " (knee)" : isSaturated ? " (saturated)" : ""}
                        </td>
                        <td className="px-2.5 py-1.5 font-mono text-foreground-subtle">
                          {level.completedStreams}/{level.concurrency}
                        </td>
                        <td className="px-2.5 py-1.5 font-mono text-foreground">{formatMetric(level.ttftP50Ms)} ms</td>
                        <td className="px-2.5 py-1.5 font-mono text-foreground">{formatMetric(level.ttftP95Ms)} ms</td>
                        <td className="px-2.5 py-1.5 font-mono text-foreground">
                          {formatMetric(level.meanItlMs, 1)} / {formatMetric(level.itlP95Ms, 1)} ms
                        </td>
                        <td className="px-2.5 py-1.5 font-mono text-foreground">
                          {level.aggregateTokensPerSecond.toFixed(1)} tok/s
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="space-y-1" data-testid="concurrency-knee-recommendations">
              <p className="text-ui-xs font-medium text-foreground">Tuning recommendations</p>
              <ul className="list-disc space-y-0.5 pl-4 text-ui-xs text-foreground-subtle">
                {receipt.recommendations.rationale.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>

            <details className="rounded-lg border border-border bg-surface px-3 py-2" data-testid="concurrency-knee-receipt">
              <summary className="cursor-pointer text-ui-xs font-medium text-foreground">
                JSON receipt ({receipt.object})
              </summary>
              <pre className="mt-2 max-h-48 overflow-auto font-mono text-ui-xs text-foreground-subtle">
                {JSON.stringify(receipt, null, 2)}
              </pre>
            </details>
          </div>
        ) : null}

        <p className="break-all font-mono text-ui-xs text-foreground-subtle" data-testid="concurrency-knee-cli-hint">
          CLI: {cliCommand}
        </p>
      </section>
    </SettingsGroupCard>
  );
}
