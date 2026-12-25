// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The guide rail of the Review pane (specs/review-and-diff.md, "Guide rail"): the reviewer's verdict and
// summary, its numbered reading order and the open findings per file. Start, Next (N) and Back (P) walk
// the steps; steps whose file is outside the pane's scope are disabled and skipped.
import { ChevronLeftIcon, ChevronRightIcon, PlayIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import type { ReviewGuideRailController } from "@/GitPane/useReviewGuideRail.js";

export function ReviewGuideRail({ rail, summary }: { rail: ReviewGuideRailController; summary: string | null }) {
  const { model } = rail;
  if (!model || model.steps.length === 0) return null;
  const started = rail.current >= 0;
  return (
    <section
      className="mx-3 mb-2 flex flex-col gap-1.5 rounded-md border border-border bg-card px-3 py-2"
      aria-label="Review guide rail"
      data-testid="review-guide-rail"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate text-ui-base font-medium text-foreground" data-testid="review-guide-verdict" data-verdict={model.verdict.verdict}>
          {model.verdictText}
        </span>
        {started ? (
          <>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Back (P)" title="Back (P)" disabled={!rail.canBack} onClick={rail.back} data-testid="review-guide-back">
              <ChevronLeftIcon />
            </Button>
            <span className="shrink-0 text-ui-sm tabular-nums text-foreground-subtle" data-testid="review-guide-position">
              {rail.current + 1} of {model.steps.length}
            </span>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Next (N)" title="Next (N)" disabled={!rail.canNext} onClick={rail.next} data-testid="review-guide-next">
              <ChevronRightIcon />
            </Button>
          </>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={model.enabledCount === 0}
            title={model.enabledCount === 0 ? "None of the files in the reading order are in this view" : "Start at the first step (then N and P)"}
            onClick={rail.start}
            data-testid="review-guide-start"
          >
            <PlayIcon />
            Start
          </Button>
        )}
      </div>
      {summary ? (
        <p className="whitespace-pre-wrap text-ui-sm text-foreground-subtle" data-testid="review-guide-summary">
          {summary}
        </p>
      ) : null}
      <ol className="flex max-h-48 flex-col gap-0.5 overflow-auto" data-testid="review-guide-steps">
        {model.steps.map((step) => (
          <li key={step.path} data-testid="review-guide-step" data-enabled={step.enabled} data-current={step.index === rail.current}>
            <div
              className={cn(
                "flex min-w-0 items-baseline gap-1.5 rounded-sm px-1 py-0.5",
                step.index === rail.current && "bg-surface-hover",
                !step.enabled && "opacity-50",
              )}
              aria-disabled={!step.enabled}
              aria-current={step.index === rail.current ? "step" : undefined}
            >
              <span className="shrink-0 text-ui-sm tabular-nums text-foreground-subtle">{step.index + 1}.</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-mono text-ui-sm text-foreground" title={step.path}>
                  {step.path}
                </span>
                {step.why ? <span className="block truncate text-ui-sm text-foreground-subtle">{step.why}</span> : null}
              </span>
              <span className="shrink-0 text-ui-sm text-foreground-subtle">
                {!step.enabled ? "not in this view" : step.findings.length > 0 ? `${step.findings.length} open` : ""}
              </span>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
