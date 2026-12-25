// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { cn } from "@/components/lib/utils.js";
import {
  buildLocationSegments,
  type LocationSegment,
  type LocationStep,
  type LocationStepId,
  type LocationStripInput,
} from "@/location-strip/locationStripModel.js";

/**
 * Captioned values for Project, Workspace, Branch, Remote and Pull request, with the single next
 * delivery step on the Remote and Pull request segments. It renders what its parent derives and
 * owns no host state; the parent runs the step.
 */
export function LocationStrip({
  input,
  onStep,
  className,
}: {
  input: LocationStripInput;
  onStep?: (stepId: LocationStepId) => void;
  className?: string;
}) {
  const segments = buildLocationSegments(input);
  return (
    <div
      role="group"
      aria-label="Location"
      data-testid="location-strip"
      className={cn("flex min-w-0 shrink items-center gap-4 overflow-hidden", className)}
    >
      {segments.map((segment) => (
        <LocationStripSegment
          key={segment.id}
          segment={segment}
          checkoutPath={input.checkoutPath}
          onStep={onStep}
        />
      ))}
    </div>
  );
}

function StepButton({
  step,
  onStep,
  primary,
}: {
  step: LocationStep;
  onStep?: (id: LocationStepId) => void;
  primary: boolean;
}) {
  return (
    <button
      type="button"
      data-location-step={step.id}
      className={cn(
        "[app-region:no-drag] shrink-0 whitespace-nowrap rounded-sm border border-border/60 px-1.5 text-ui-xs",
        primary ? "bg-accent text-foreground" : "text-foreground-subtle",
      )}
      onClick={() => onStep?.(step.id)}
    >
      {step.label}
    </button>
  );
}

function LocationStripSegment({
  segment,
  checkoutPath,
  onStep,
}: {
  segment: LocationSegment;
  checkoutPath?: string;
  onStep?: (id: LocationStepId) => void;
}) {
  // The Workspace and Branch values name the real checkout on hover, not only a label
  // (specs/worktrees.md "Worktree projects in the sidebar").
  const pathTitle =
    checkoutPath && (segment.id === "branch" || segment.id === "workspace")
      ? segment.id === "branch"
        ? `${segment.value} at ${checkoutPath}`
        : checkoutPath
      : undefined;
  return (
    <div
      data-location-segment={segment.id}
      className="flex min-w-0 flex-col justify-center leading-tight"
    >
      <span className="truncate text-ui-xs text-foreground-subtle">{segment.caption}</span>
      <span className="flex min-w-0 items-center gap-1">
        <span
          className="truncate text-ui-xs font-medium text-foreground"
          title={pathTitle}
          aria-description={pathTitle}
        >
          {segment.value}
        </span>
        {segment.primary ? <StepButton step={segment.primary} onStep={onStep} primary /> : null}
        {segment.more.map((step) => (
          <StepButton key={step.id} step={step} onStep={onStep} primary={false} />
        ))}
      </span>
    </div>
  );
}
