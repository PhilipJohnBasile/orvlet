/**
 * Model library → Library → Memory by context (specs/orvlet-engine.md, "Memory estimate"): a slider
 * over context sizes and a KV cache precision choice, showing weights, KV cache and the engine's
 * overhead against this Mac's memory and what is left for everything else. Pure presentation: the
 * numbers come from `estimateModelFit`, the same function as every fit badge.
 */
import { useId, useState, type ReactNode } from "react";
import { ChevronRightIcon } from "lucide-react";
import type { OrvletEngineModel } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { engineFormatFamily, formatBytes, formatTokens, headroomStops, type HeadroomStop } from "./modelLibraryShared.js";

const KV_CHOICES: readonly (4 | 8 | 16)[] = [16, 8, 4];

function contextLabel(stop: HeadroomStop): string {
  return `${formatTokens(stop.contextTokens)}${stop.full ? " (full)" : ""}`;
}

/** The sentence under the slider. Pure. */
export function headroomSentence(stop: HeadroomStop, totalMemoryBytes: number, kvBits: 4 | 8 | 16): string {
  const estimate = stop.estimate;
  if (estimate.requiredBytes === undefined) return estimate.explanation;
  const parts = [
    `weights ${formatBytes(estimate.weightsBytes)}`,
    estimate.kvCacheBytes !== undefined ? `KV cache ${formatBytes(estimate.kvCacheBytes)}` : "KV cache unknown (the model's shape is not known)",
    estimate.overheadBytes !== undefined ? `engine overhead ${formatBytes(estimate.overheadBytes)}` : undefined,
  ].filter(Boolean);
  const left =
    stop.headroomBytes !== undefined && stop.headroomBytes > 0
      ? `leaves ${formatBytes(stop.headroomBytes)} for everything else`
      : `exceeds this Mac's memory by ${formatBytes(Math.abs(stop.headroomBytes ?? 0))}`;
  return `At ${contextLabel(stop)} with a ${kvBits}-bit KV cache: ${parts.join(" + ")} ≈ ${formatBytes(estimate.requiredBytes)}, ${Math.round((estimate.share ?? 0) * 100)}% of ${formatBytes(totalMemoryBytes)}; ${left}.`;
}

export function ModelHeadroomEstimator({
  model,
  totalMemoryBytes,
  defaultOpen = false,
  leading,
  extraDetails,
}: {
  model: OrvletEngineModel;
  totalMemoryBytes: number;
  defaultOpen?: boolean;
  /** Optional inline content (such as headline ratings) rendered beside the disclosure toggle to keep rows compact. */
  leading?: ReactNode;
  /** Optional verbose provenance / acceleration diagnostics folded inside this disclosure. */
  extraDetails?: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [kvBits, setKvBits] = useState<4 | 8 | 16>(16);
  const stops = headroomStops(model, totalMemoryBytes, kvBits);
  // 32K by default (typical for an agent conversation), else the model's full context.
  const [index, setIndex] = useState(() => {
    const found = stops.findIndex((stop) => stop.contextTokens >= 32_768);
    return found >= 0 ? found : Math.max(0, stops.length - 1);
  });
  const sliderId = useId();
  if (stops.length === 0) return leading ? <>{leading}</> : null;
  const shown = stops[Math.min(index, stops.length - 1)]!;
  const estimate = shown.estimate;
  const share = (bytes: number | undefined) => `${Math.min(100, ((bytes ?? 0) / totalMemoryBytes) * 100)}%`;
  const tone = estimate.level === "fits" ? "green" : estimate.level === "tight" ? "amber" : estimate.level === "too-large" ? "red" : "subtle";
  return (
    <div className="space-y-2" data-testid="model-headroom">
      <div className="flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1">
        {leading}
        <Button
          type="button"
          size="sm"
          variant="ghost-muted"
          className={cn(
            "h-6 shrink-0 gap-1 px-1 text-ui-xs font-normal text-foreground-subtle hover:text-foreground",
            leading ? "ml-auto" : "-ml-1",
          )}
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          data-testid="model-headroom-toggle"
        >
          <ChevronRightIcon className={cn("size-3.5 transition-transform", open && "rotate-90")} aria-hidden="true" />
          {extraDetails ? "Details & memory" : "Memory by context"}
        </Button>
      </div>
      {open ? (
        <div className="space-y-2 rounded-lg border border-border px-3 py-2" data-testid="model-headroom-panel">
          {extraDetails ? (
            <div className="border-b border-border pb-2">{extraDetails}</div>
          ) : null}
          <div className="flex flex-wrap items-center gap-3 text-ui-sm text-foreground-subtle">
            <label htmlFor={sliderId} className="shrink-0">
              Context {contextLabel(shown)}
            </label>
            <input
              id={sliderId}
              type="range"
              min={0}
              max={stops.length - 1}
              step={1}
              value={Math.min(index, stops.length - 1)}
              onChange={(event) => setIndex(Number(event.target.value))}
              aria-valuetext={contextLabel(shown)}
              className="min-w-[min(10rem,100%)] flex-1"
              data-testid="model-headroom-slider"
            />
            <span className="flex min-w-0 flex-wrap items-center gap-1" role="group" aria-label="KV cache precision">
              KV cache
              {KV_CHOICES.map((bits) => (
                <Button
                  key={bits}
                  type="button"
                  size="sm"
                  variant={kvBits === bits ? "secondary" : "ghost"}
                  aria-pressed={kvBits === bits}
                  disabled={engineFormatFamily(model.format) !== "mlx" && bits !== 16}
                  title={engineFormatFamily(model.format) !== "mlx" && bits !== 16 ? "GGUF models load with a 16-bit cache." : undefined}
                  onClick={() => setKvBits(bits)}
                >
                  {bits}-bit
                </Button>
              ))}
            </span>
          </div>
          <div
            className="flex h-3 w-full overflow-hidden rounded-sm bg-surface ring-1 ring-border ring-inset"
            role="img"
            aria-label={headroomSentence(shown, totalMemoryBytes, kvBits)}
          >
            <div className="bg-primary" style={{ width: share(estimate.weightsBytes) }} title="Weights" />
            <div className="bg-icon-blue" style={{ width: share(estimate.kvCacheBytes) }} title="KV cache" />
            <div className="bg-foreground-subtle" style={{ width: share(estimate.overheadBytes) }} title="Engine overhead" />
          </div>
          <p className="flex items-start gap-2 text-ui-sm text-foreground" data-testid="model-headroom-sentence">
            <StatusDot tone={tone} />
            <span>{headroomSentence(shown, totalMemoryBytes, kvBits)}</span>
          </p>
          <p className="text-ui-sm tabular-nums text-foreground-subtle" data-testid="model-headroom-all">
            {stops
              .map((stop) => `${contextLabel(stop)} ${stop.estimate.requiredBytes !== undefined ? formatBytes(stop.estimate.requiredBytes) : "unknown"}`)
              .join(" · ")}
          </p>
        </div>
      ) : null}
    </div>
  );
}
