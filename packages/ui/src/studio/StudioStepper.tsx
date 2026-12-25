/**
 * Shared Studio chrome primitives: a 3-node Clean Pro step indicator, an upfront prerequisite/status
 * row using semantic status tokens (`--color-warning` / `--color-success`), and a segmented memory
 * headroom bar for training plans.
 */
import type { ReactNode } from "react";
import { AlertTriangleIcon, CheckCircle2Icon, InfoIcon } from "lucide-react";
import { formatBytes } from "@/settings/model-library/modelLibraryShared.js";

export interface StudioStepDescriptor {
  readonly step: 1 | 2 | 3;
  readonly label: string;
}

export function StudioStepper({
  steps,
  current,
  onSelectStep,
}: {
  steps: readonly [StudioStepDescriptor, StudioStepDescriptor, StudioStepDescriptor];
  current: 1 | 2 | 3;
  onSelectStep?: (step: 1 | 2 | 3) => void;
}) {
  return (
    <ol
      className="flex flex-wrap items-center gap-1.5"
      aria-label="Progress"
      data-testid="studio-stepper"
    >
      {steps.map((item, index) => {
        const done = item.step < current;
        const active = item.step === current;
        const clickable = done && Boolean(onSelectStep);
        const content = (
          <>
            {done ? (
              <CheckCircle2Icon
                className="size-4 shrink-0 text-[var(--color-success)]"
                aria-hidden="true"
              />
            ) : (
              <span
                className={`flex size-4 shrink-0 items-center justify-center rounded-full text-ui-xs font-medium tabular-nums ${
                  active
                    ? "bg-foreground text-background"
                    : "border border-border-hover text-foreground-subtle"
                }`}
              >
                {item.step}
              </span>
            )}
            <span
              className={`text-ui-sm ${
                active
                  ? "font-medium text-foreground"
                  : done
                    ? "text-foreground-subtle"
                    : "text-foreground-subtle"
              }`}
            >
              {item.label}
            </span>
          </>
        );
        return (
          <li key={item.step} className="flex items-center gap-1.5">
            {clickable ? (
              <button
                type="button"
                onClick={() => onSelectStep?.(item.step)}
                className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
              >
                {content}
              </button>
            ) : (
              <span
                aria-current={active ? "step" : undefined}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2 py-1 ${
                  active ? "bg-selected" : ""
                }`}
              >
                {content}
              </span>
            )}
            {index < steps.length - 1 ? (
              <span className="h-px w-4 bg-border-hover" aria-hidden="true" />
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

export function StudioStatusRow({
  tone,
  title,
  description,
  action,
  inline = false,
  testId,
}: {
  tone: "warning" | "success" | "info";
  title?: string;
  description: ReactNode;
  action?: ReactNode;
  /** Render borderless tonal strip when nested inside an existing card. */
  inline?: boolean;
  testId?: string;
}) {
  const toneClasses =
    tone === "warning"
      ? inline
        ? "bg-[color-mix(in_srgb,var(--color-warning)_10%,transparent)]"
        : "border border-[color-mix(in_srgb,var(--color-warning)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_9%,transparent)]"
      : tone === "success"
        ? inline
          ? "bg-[color-mix(in_srgb,var(--color-success)_10%,transparent)]"
          : "border border-[color-mix(in_srgb,var(--color-success)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-success)_9%,transparent)]"
        : inline
          ? "bg-surface"
          : "border border-border bg-surface";
  const Icon =
    tone === "warning"
      ? AlertTriangleIcon
      : tone === "success"
        ? CheckCircle2Icon
        : InfoIcon;
  const iconColor =
    tone === "warning"
      ? "text-[var(--color-warning)]"
      : tone === "success"
        ? "text-[var(--color-success)]"
        : "text-foreground-subtle";
  return (
    <div
      role="status"
      data-testid={testId}
      className={`flex flex-wrap items-center justify-between gap-3 rounded-lg px-3.5 py-2.5 ${toneClasses}`}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <Icon className={`mt-0.5 size-3.5 shrink-0 ${iconColor}`} aria-hidden="true" />
        <div className="min-w-0 space-y-0.5 text-ui-sm">
          {title ? <div className="font-medium text-foreground">{title}</div> : null}
          <div className="text-foreground-subtle">{description}</div>
        </div>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

export function StudioMemoryHeadroomBar({
  totalBytes,
  engineBytes,
  trainingBytes,
  fits,
}: {
  totalBytes: number;
  engineBytes: number;
  trainingBytes: number;
  fits: boolean;
}) {
  if (!(totalBytes > 0)) return null;
  const enginePct = Math.min(100, (Math.max(0, engineBytes) / totalBytes) * 100);
  const trainPct = Math.min(100 - enginePct, (Math.max(0, trainingBytes) / totalBytes) * 100);
  const freeBytes = Math.max(0, totalBytes - engineBytes - trainingBytes);
  return (
    <div className="space-y-1.5 rounded-lg border border-border bg-surface px-3.5 py-2.5" data-testid="studio-memory-bar">
      <div className="flex flex-wrap items-center justify-between gap-2 text-ui-xs">
        <span className="font-medium text-foreground">Unified memory footprint</span>
        <span className="tabular-nums text-foreground-subtle">
          {formatBytes(trainingBytes)} training
          {engineBytes > 0 ? ` · ${formatBytes(engineBytes)} engine` : ""} · {formatBytes(freeBytes)} free of {formatBytes(totalBytes)}
        </span>
      </div>
      <div className="flex h-2 w-full overflow-hidden rounded-full bg-background">
        {enginePct > 0 ? (
          <div
            className="h-full bg-foreground-subtlest"
            style={{ width: `${Math.max(enginePct, 1)}%` }}
            title={`Orvlet Engine: ${formatBytes(engineBytes)}`}
          />
        ) : null}
        <div
          className={`h-full ${fits ? "bg-primary" : "bg-destructive"}`}
          style={{ width: `${Math.max(trainPct, 1.5)}%` }}
          title={`Estimated training peak: ${formatBytes(trainingBytes)}`}
        />
      </div>
      <div className="flex flex-wrap items-center gap-4 text-ui-xs text-foreground-subtle">
        <span className="inline-flex items-center gap-1.5">
          <span className={`size-2 rounded-full ${fits ? "bg-primary" : "bg-destructive"}`} />
          Training peak
        </span>
        {engineBytes > 0 ? (
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-foreground-subtlest" />
            Loaded Engine
          </span>
        ) : null}
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2 rounded-full border border-border bg-background" />
          Headroom
        </span>
      </div>
    </div>
  );
}
