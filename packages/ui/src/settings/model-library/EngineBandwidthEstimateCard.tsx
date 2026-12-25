/**
 * The Engine monitor's derived effective weight-bandwidth estimate (rows 1110 and 1228;
 * specs/orvlet-engine-effective-bandwidth-v153-row-1110.md). Every figure is labelled an estimate,
 * a published figure, or the measured throughput of a controlled workload; nothing here is a
 * memory-bus counter.
 */
import { Loader2Icon } from "lucide-react";
import type {
  OrvletEngineBandwidthEstimate,
  OrvletEngineBandwidthWindow,
} from "@orvlet/shared/orvlet-engine-monitor";
import type { OrvletEngineBandwidthReference } from "@orvlet/shared/orvlet-engine";
import { Button } from "@/components/ui/button.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

function formatGBps(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function oneDecimal(value: number): string {
  return value.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

function percent(fraction: number): string {
  return `${Math.round(fraction * 100)}%`;
}

function gigabytes(bytes: number): string {
  return (bytes / 1_000_000_000).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function seconds(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 3 });
}

function localTime(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleTimeString("en-US");
}

/** The chip, its GPU configuration when known, and the published peak. */
export function bandwidthPeakText(estimate: OrvletEngineBandwidthEstimate): string {
  const { chip, peakGBps, peakBasis, gpuCores } = estimate;
  const name = chip ?? "Apple chip";
  if (!peakGBps) return `${name} published peak unknown`;
  const range = peakGBps.low === peakGBps.high
    ? formatGBps(peakGBps.low)
    : `${formatGBps(peakGBps.low)}–${formatGBps(peakGBps.high)}`;
  const configuration = peakBasis === "configuration" && gpuCores ? ` (${gpuCores}-core GPU)` : "";
  const unknownConfiguration = peakBasis === "range" ? ", configuration not identified" : "";
  return `${name}${configuration} published peak: ${range} GB/s${unknownConfiguration}`;
}

function windowText(window: OrvletEngineBandwidthWindow | null | undefined): string | undefined {
  if (!window) return undefined;
  const span = `${window.decodeTokens.toLocaleString("en-US")} ${
    window.counts === "tokens" ? "tokens" : "output updates (about one per token)"
  } in ${seconds(window.decodeSeconds)} s`;
  return window.kind === "live-request"
    ? `Rate window: the current request, first output to now: ${span}.`
    : `Rate window: the last finished request, first to last token: ${span}.`;
}

function formulaText(estimate: OrvletEngineBandwidthEstimate): string | undefined {
  if (estimate.basis !== "dense" || estimate.activeWeightBytes == null || estimate.tokensPerSecond == null) return undefined;
  return `= ${gigabytes(estimate.activeWeightBytes)} GB of loaded weights × ${oneDecimal(estimate.tokensPerSecond)} measured decode tokens/s (1 GB = 10⁹ bytes).`;
}

/** The headline: live estimate, or why there is none. */
export function bandwidthReadoutText(estimate: OrvletEngineBandwidthEstimate): string {
  if (estimate.basis === "mixture-of-experts") {
    return "Effective weight bandwidth is not estimated for mixture-of-experts models.";
  }
  if (estimate.basis === "no-model") {
    return "No model is loaded; effective weight bandwidth is unavailable.";
  }
  if (!estimate.live) return "Live estimate unavailable: no decode in progress.";
  if (estimate.effectiveGBps === undefined || estimate.effectiveGBps === null) {
    return "The estimate is unavailable until decode throughput is measured.";
  }
  return `about ${oneDecimal(estimate.effectiveGBps)} GB/s effective (estimate) during decode`;
}

function lastDecodeText(estimate: OrvletEngineBandwidthEstimate): string | undefined {
  if (estimate.live || estimate.basis !== "dense") return undefined;
  if (estimate.effectiveGBps === undefined || estimate.effectiveGBps === null) {
    return "No current or previous measured decode rate is available.";
  }
  return `Last decode: about ${oneDecimal(estimate.effectiveGBps)} GB/s effective (estimate).`;
}

function shareText(estimate: OrvletEngineBandwidthEstimate): string | undefined {
  const share = estimate.peakShare;
  if (!share) return undefined;
  const value = share.low === share.high ? percent(share.low) : `${percent(share.low)}–${percent(share.high)}`;
  const over = share.low > 1 ? " The estimate is above the published peak, so it overcounts this model's weight reads." : "";
  return `Estimated share of published peak: ${value} (estimate, not a hardware counter).${over}`;
}

function referenceText(
  estimate: OrvletEngineBandwidthEstimate,
  reference: OrvletEngineBandwidthReference,
): string {
  const buffer = reference.bufferBytes >= 1 << 30
    ? `${(reference.bufferBytes / (1 << 30)).toLocaleString("en-US", { maximumFractionDigits: 2 })} GiB`
    : `${Math.round(reference.bufferBytes / (1 << 20))} MiB`;
  const base = `Reference read at ${localTime(reference.measuredAt)}: a controlled Metal kernel read ${buffer} at ${oneDecimal(reference.medianGBps)} GB/s (median of ${reference.runs} runs, best ${oneDecimal(reference.bestGBps)}; bytes ÷ GPU time). This measures that workload, not the memory bus.`;
  const comparisons: string[] = [];
  if (estimate.effectiveGBps != null && estimate.basis === "dense") {
    comparisons.push(`The ${estimate.live ? "live" : "last"} decode estimate is ${percent(estimate.effectiveGBps / reference.medianGBps)} of it.`);
  }
  if (estimate.peakGBps) {
    const low = reference.medianGBps / estimate.peakGBps.high;
    const high = reference.medianGBps / estimate.peakGBps.low;
    comparisons.push(`The reference reached ${low === high ? percent(low) : `${percent(low)}–${percent(high)}`} of the published peak.`);
  }
  return [base, ...comparisons].join(" ");
}

function countersText(sets: readonly string[] | null | undefined): string | undefined {
  if (!sets) return undefined;
  const listed = sets.length ? sets.join(", ") : "none";
  return `No memory-traffic counter is available to apps on this Mac; Metal exposes these GPU counter sets: ${listed}.`;
}

/** The estimate's share of the published peak as a bar; the reference read as a mark when the peak is exact. */
function ShareMeter({ estimate }: { estimate: OrvletEngineBandwidthEstimate }) {
  const share = estimate.peakShare;
  if (!share) return null;
  const low = Math.min(1, share.low);
  const high = Math.min(1, share.high);
  const reference = estimate.reference && estimate.peakGBps && estimate.peakGBps.low === estimate.peakGBps.high
    ? Math.min(1, estimate.reference.medianGBps / estimate.peakGBps.low)
    : undefined;
  const label = share.low === share.high ? percent(share.low) : `${percent(share.low)} to ${percent(share.high)}`;
  return (
    <div
      className="relative h-2 w-full overflow-hidden rounded-sm bg-surface"
      role="meter"
      aria-label="Estimated share of the published peak"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(share.low * 100)}
      aria-valuetext={`${label}, estimate`}
      data-testid="engine-monitor-bandwidth-meter"
    >
      <div className="absolute inset-y-0 left-0 bg-icon-blue" style={{ width: `${low * 100}%` }} />
      {high > low ? (
        <div className="absolute inset-y-0 bg-icon-blue/40" style={{ left: `${low * 100}%`, width: `${(high - low) * 100}%` }} />
      ) : null}
      {reference !== undefined ? (
        <div
          className="absolute inset-y-0 w-0.5 bg-foreground"
          style={{ left: `calc(${reference * 100}% - 1px)` }}
          title="Reference read throughput"
          data-testid="engine-monitor-bandwidth-reference-mark"
        />
      ) : null}
    </div>
  );
}

export function EngineBandwidthEstimateCard({
  estimate,
  onMeasureReference,
  measuring = false,
  measureError,
  canMeasure = false,
}: {
  estimate: OrvletEngineBandwidthEstimate | null | undefined;
  /** Engine page → Measure reference read; absent where the engine cannot run it. */
  onMeasureReference?: () => void;
  measuring?: boolean;
  measureError?: string;
  /** The engine runs and is idle. */
  canMeasure?: boolean;
}) {
  if (!estimate) return null;
  const formula = estimate.live ? formulaText(estimate) : undefined;
  const lastFormula = estimate.live ? undefined : formulaText(estimate);
  const lines = [
    estimate.live ? windowText(estimate.window) : undefined,
    lastDecodeText(estimate),
    lastFormula,
    estimate.live ? undefined : windowText(estimate.window),
  ].filter((line): line is string => Boolean(line));
  const share = shareText(estimate);
  const counters = countersText(estimate.gpuCounterSets);
  return (
    <SettingsGroupCard>
      <section className="space-y-2 px-4 py-3" data-testid="engine-monitor-bandwidth" aria-labelledby="engine-monitor-bandwidth-title">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h3 id="engine-monitor-bandwidth-title" className="text-ui-base font-medium text-foreground">
            Effective weight bandwidth (estimate)
          </h3>
          <span className="text-ui-sm text-foreground-subtle" data-testid="engine-monitor-bandwidth-peak">
            {bandwidthPeakText(estimate)}
          </span>
        </div>
        <p className="font-mono text-ui-lg text-foreground" data-testid="engine-monitor-bandwidth-readout">
          {bandwidthReadoutText(estimate)}
        </p>
        {formula ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="engine-monitor-bandwidth-formula">{formula}</p>
        ) : null}
        {lines.length ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="engine-monitor-bandwidth-window">{lines.join(" ")}</p>
        ) : null}
        {share ? (
          <div className="space-y-1" data-testid="engine-monitor-bandwidth-share">
            <ShareMeter estimate={estimate} />
            <p className="text-ui-xs text-foreground-subtle">{share}</p>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 flex-1 text-ui-xs text-foreground-subtle" data-testid="engine-monitor-bandwidth-reference">
            {estimate.reference
              ? referenceText(estimate, estimate.reference)
              : "No reference read yet. Measure one to compare the estimate with what a controlled Metal read workload achieves on this Mac."}
          </p>
          {onMeasureReference ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!canMeasure || measuring}
              onClick={onMeasureReference}
              data-testid="engine-monitor-bandwidth-measure"
            >
              {measuring ? <Loader2Icon className="size-4 animate-spin" aria-hidden="true" /> : null}
              {measuring ? "Measuring…" : "Measure reference read"}
            </Button>
          ) : null}
        </div>
        {measureError ? (
          <p role="alert" className="text-ui-xs text-destructive" data-testid="engine-monitor-bandwidth-measure-error">{measureError}</p>
        ) : null}
        <p className="text-ui-xs text-foreground-subtle" data-testid="engine-monitor-bandwidth-basis">
          {estimate.basis === "dense"
            ? "Loaded weight bytes × measured decode tokens per second. KV-cache reads, activations and prompt processing are excluded; it is not a memory-bus measurement."
            : "No hardware counters are read."}
          {counters ? ` ${counters}` : ""}
        </p>
      </section>
    </SettingsGroupCard>
  );
}
