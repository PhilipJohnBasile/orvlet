import type { ReactNode } from "react";
import { DatabaseIcon, TimerIcon } from "lucide-react";
import { describeProviderCacheControls, promptCacheMissCauseLabel, type SessionDebugRound } from "@orvlet/shared";
import type { OrvletEngineGpuCaptureOutcome } from "@orvlet/shared/orvlet-engine";
import { Button } from "@/components/ui/button.js";
import {
  cacheTimeline,
  formatMs,
  gapHeatmap,
  gapIntensity,
  gpuCaptureForRow,
  latencyRows,
  promptCacheWarmAvailability,
  type LatencySegments,
} from "@/developer-tools/requestTiming.js";
import { PromptCacheWarmControl } from "@/developer-tools/PromptCacheWarmControl.js";
import type { PromptCacheWarmState } from "@/hooks/usePromptCacheWarm.js";
import { formatBytes } from "@/settings/model-library/modelLibraryShared.js";

const SEGMENTS: Array<{ key: keyof LatencySegments; label: string; className: string }> = [
  { key: "queueMs", label: "Queue", className: "bg-foreground-subtlest/40" },
  { key: "connectMs", label: "Connect", className: "bg-foreground-subtlest" },
  { key: "prefillMs", label: "Prefill", className: "bg-foreground-subtle" },
  { key: "generateMs", label: "Generation", className: "bg-foreground" },
];

const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

function percent(value: number | null): string {
  return value === null || !Number.isFinite(value) ? "—" : `${Math.round(value * 100)}%`;
}

function SectionTitle({ icon, title }: { icon: ReactNode; title: string }) {
  return (
    <div className="flex items-center gap-2">
      {icon}
      <h3 className="text-ui-base font-semibold text-foreground">{title}</h3>
    </div>
  );
}

/**
 * Latency waterfall and delta-gap heatmap of the task's main-turn requests
 * (specs/request-timing.md). Measured locally by the agent; nothing leaves the Mac.
 */
export function RequestLatencySection({
  rounds,
  gpuCapture,
  onRevealTrace,
}: {
  rounds: readonly SessionDebugRound[];
  /** The Orvlet Engine's last GPU capture outcome; its request's row shows the trace (row 1346). */
  gpuCapture?: OrvletEngineGpuCaptureOutcome | null;
  onRevealTrace?: (path: string) => void;
}) {
  const { rows, scaleMs } = latencyRows(rounds);
  const heatmap = gapHeatmap(rounds);
  return (
    <section className="space-y-3" data-testid="developer-tools-latency">
      <SectionTitle
        icon={<TimerIcon className="size-4 text-foreground-subtle" aria-hidden="true" />}
        title="Latency"
      />
      {rows.length === 0 ? (
        <div className="rounded-md border border-border px-3 py-4 text-center text-ui-base text-foreground-subtle">
          No timed model request yet.
        </div>
      ) : (
        <>
          <div className="flex flex-wrap gap-3 text-ui-xs text-foreground-subtle" aria-hidden="true">
            {SEGMENTS.map((segment) => (
              <span key={segment.key} className="flex items-center gap-1">
                <span className={`inline-block size-2 rounded-sm ${segment.className}`} />
                {segment.label}
              </span>
            ))}
          </div>
          <div className="space-y-2">
            {rows.map((row) => (
              <div key={row.requestId} className="space-y-1" data-latency-request={row.requestId}>
                <div className="flex items-center justify-between gap-3 font-mono text-ui-xs text-foreground-subtle">
                  <span>#{row.requestIndex}</span>
                  <span>
                    first token {formatMs(row.firstTokenMs)} · total {formatMs(row.totalMs)}
                    {row.tokensPerSecond !== null ? ` · ${row.tokensPerSecond.toFixed(1)} tok/s` : ""}
                  </span>
                </div>
                <div
                  className="flex h-2 overflow-hidden rounded-sm bg-surface"
                  role="img"
                  aria-label={SEGMENTS.map((segment) => `${segment.label} ${formatMs(row.segments[segment.key])}`).join(", ")}
                >
                  {SEGMENTS.map((segment) => (
                    <span
                      key={segment.key}
                      className={segment.className}
                      title={`${segment.label}: ${formatMs(row.segments[segment.key])}`}
                      style={{ width: `${scaleMs > 0 ? (row.segments[segment.key] / scaleMs) * 100 : 0}%` }}
                    />
                  ))}
                </div>
                <div className="font-mono text-ui-xs text-foreground-subtle">
                  {row.gaps
                    ? `${integer.format(row.gaps.deltaCount)} deltas · gap p50 ${formatMs(row.gaps.p50Ms)} · p95 ${formatMs(row.gaps.p95Ms)} · max ${formatMs(row.gaps.maxMs)} · jitter ${formatMs(row.gaps.stddevMs)}`
                    : "No stream cadence (fewer than two streamed deltas)."}
                  {row.heldMs !== undefined && row.heldMs >= 1
                    ? ` · shown ${formatMs(row.heldMs)} after arrival (local tag parsing)`
                    : ""}
                </div>
                <GpuTraceMarker capture={gpuCaptureForRow(row, gpuCapture)} onReveal={onRevealTrace} />
              </div>
            ))}
          </div>
        </>
      )}
      {heatmap.rows.length > 0 ? (
        <div className="space-y-1.5" data-testid="developer-tools-gap-heatmap">
          <div className="text-ui-xs font-medium text-foreground-subtle">
            Gaps between streamed deltas (darker is slower; full at {formatMs(heatmap.scaleMs)})
          </div>
          {heatmap.rows.map((row) => (
            <div key={row.requestId} className="flex items-center gap-2">
              <span className="w-8 shrink-0 font-mono text-ui-xs text-foreground-subtle">#{row.requestIndex}</span>
              <div className="flex h-3 min-w-0 flex-1 gap-px">
                {row.cells.map((cell) => (
                  <span
                    key={cell.fromGap}
                    className="h-full min-w-0 flex-1 rounded-[1px] bg-foreground"
                    style={{ opacity: 0.06 + 0.94 * gapIntensity(cell.maxMs, heatmap.scaleMs) }}
                    title={`${cell.fromGap === cell.toGap ? `Gap ${cell.fromGap}` : `Gaps ${cell.fromGap}–${cell.toGap}`}: ${formatMs(cell.maxMs)}`}
                  />
                ))}
              </div>
              {row.truncated ? (
                <span className="shrink-0 text-ui-xs text-foreground-subtlest" title="Only the first 512 gaps are kept">
                  first 512
                </span>
              ) : null}
            </div>
          ))}
          <p className="text-ui-xs text-foreground-subtlest">
            A delta is one stream event from the provider; some providers send several tokens in one.
          </p>
        </div>
      ) : null}
    </section>
  );
}

/** The GPU trace of one waterfall row: its file, size and Reveal in Finder, or why none was written. */
function GpuTraceMarker({
  capture,
  onReveal,
}: {
  capture: OrvletEngineGpuCaptureOutcome | null;
  onReveal: ((path: string) => void) | undefined;
}) {
  if (!capture) return null;
  const path = capture.path;
  return (
    <div
      className="flex flex-wrap items-center gap-2 text-ui-xs"
      data-testid="developer-tools-latency-gpu-trace"
      data-gpu-trace-request={capture.requestId ?? undefined}
    >
      <span className="rounded-sm border border-border px-1 font-medium text-foreground">GPU trace</span>
      {path ? (
        <>
          <span className="min-w-0 break-all font-mono text-foreground-subtle">
            {path}
            {typeof capture.bytes === "number" ? ` (${formatBytes(capture.bytes)})` : ""}
          </span>
          {onReveal ? (
            <Button
              type="button"
              size="sm"
              variant="link"
              className="h-auto p-0 text-ui-xs"
              onClick={() => onReveal(path)}
              data-testid="developer-tools-latency-gpu-trace-reveal"
            >
              Reveal in Finder
            </Button>
          ) : null}
        </>
      ) : (
        <span className="text-destructive">Capture ended without a trace: {capture.error ?? "unknown error"}</span>
      )}
    </div>
  );
}

/**
 * Cached versus uncached prompt tokens of each main-turn request, in order
 * (specs/prompt-cache-visualizer.md).
 */
export function PromptCacheTimelineSection({
  rounds,
  warm,
}: {
  rounds: readonly SessionDebugRound[];
  /** The explicit Warm action; omitted where the client cannot warm. */
  warm?: { state: PromptCacheWarmState; onWarm: () => void };
}) {
  const { rows, scaleTokens, reportsCache, noReports } = cacheTimeline(rounds);
  return (
    <section className="space-y-3" data-testid="developer-tools-cache-timeline">
      <SectionTitle
        icon={<DatabaseIcon className="size-4 text-foreground-subtle" aria-hidden="true" />}
        title="Prompt cache timeline"
      />
      {warm ? (
        <PromptCacheWarmControl
          availability={promptCacheWarmAvailability(rounds)}
          state={warm.state}
          onWarm={warm.onWarm}
        />
      ) : null}
      {rows.length === 0 ? (
        <div className="rounded-md border border-border px-3 py-4 text-center text-ui-base text-foreground-subtle">
          No model request yet.
        </div>
      ) : (
        <>
          <div className="flex flex-wrap gap-3 text-ui-xs text-foreground-subtle" aria-hidden="true">
            <span className="flex items-center gap-1">
              <span className="inline-block size-2 rounded-sm bg-foreground" />
              Read from cache
            </span>
            <span className="flex items-center gap-1">
              <span className="inline-block size-2 rounded-sm bg-foreground-subtle" />
              Written to cache
            </span>
            <span className="flex items-center gap-1">
              <span className="inline-block size-2 rounded-sm bg-foreground-subtlest/40" />
              Not cached
            </span>
            <span className="flex items-center gap-1">
              <span className="inline-block size-2 rounded-sm border border-dashed border-foreground-subtlest" />
              Not reported (unknown)
            </span>
          </div>
          {noReports ? (
            <p className="text-ui-xs text-foreground-subtlest" data-cache-report-note="unknown">
              This provider did not report cache use for these requests; the amounts are unknown.
            </p>
          ) : !reportsCache ? (
            <p className="text-ui-xs text-foreground-subtlest" data-cache-report-note="zero">
              This provider reported no cached prompt tokens for these requests.
            </p>
          ) : null}
          <p className="text-ui-xs text-foreground-subtlest">
            Token counts are the provider&apos;s own report for each completed request. A likely cause is
            Orvlet&apos;s estimate; providers do not report causes.
          </p>
          <div className="space-y-1">
            {rows.map((row, index) => {
              const newTurn = index === 0 || rows[index - 1]!.turnId !== row.turnId;
              const width = (tokens: number) => `${scaleTokens > 0 ? (tokens / scaleTokens) * 100 : 0}%`;
              return (
                <div
                  key={row.requestId}
                  className={newTurn && index > 0 ? "border-t border-border pt-1" : undefined}
                  data-cache-request={row.requestId}
                  data-prefix-broken={row.prefixBroken ? "true" : undefined}
                  data-cache-report={row.cacheReport}
                  data-cache-account-changed={row.accountChanged ? "true" : undefined}
                >
                  <div className="flex items-center gap-2">
                    <span className="w-8 shrink-0 font-mono text-ui-xs text-foreground-subtle">#{row.requestIndex}</span>
                    <div
                      className="flex h-2.5 min-w-0 flex-1 overflow-hidden rounded-sm"
                      role="img"
                      aria-label={
                        row.cacheReport === "unknown"
                          ? `${integer.format(row.unknownTokens)} prompt tokens, cache use not reported`
                          : `${integer.format(row.cachedTokens)} cached, ${integer.format(row.writtenTokens)} written, ${integer.format(row.uncachedTokens)} not cached`
                      }
                    >
                      <span className="bg-foreground" style={{ width: width(row.cachedTokens) }} />
                      <span className="bg-foreground-subtle" style={{ width: width(row.writtenTokens) }} />
                      <span className="bg-foreground-subtlest/40" style={{ width: width(row.uncachedTokens) }} />
                      <span
                        className="rounded-sm border border-dashed border-foreground-subtlest"
                        style={{ width: width(row.unknownTokens) }}
                      />
                    </div>
                    <span className="w-28 shrink-0 text-right font-mono text-ui-xs text-foreground-subtle">
                      {integer.format(row.inputTokens)} · {percent(row.hitRate)}
                    </span>
                  </div>
                  <div className="pl-10 text-ui-xs text-foreground-subtlest" data-cache-source={row.cacheReport}>
                    {row.cacheReport === "reported"
                      ? `Provider reported ${integer.format(row.cachedTokens)} of ${integer.format(row.inputTokens)} prompt tokens read from cache.`
                      : "Cache use not reported by the provider (unknown)."}
                    {row.providerRequestId ? ` Response ${row.providerRequestId}.` : ""}
                    {row.cacheControls ? ` ${describeProviderCacheControls(row.cacheControls)}` : ""}
                    {row.accountChanged ? " Sent under a different provider account than the previous request." : ""}
                  </div>
                  {row.missCause ? (
                    <div className="pl-10 text-ui-xs text-foreground-subtle">
                      Likely cause: {promptCacheMissCauseLabel(row.missCause)}. Orvlet&apos;s estimate, not reported by the provider.
                    </div>
                  ) : row.prefixBroken ? (
                    <div className="pl-10 text-ui-xs text-foreground-subtle">
                      The previous prompt was not reused from the cache (its prefix changed or the cache expired).
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
