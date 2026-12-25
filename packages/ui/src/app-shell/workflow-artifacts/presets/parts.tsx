/**
 * Four small parts shared by preset renderers: label contract, empty state, field labels, reveal animation class names.
 *
 * These components **do not touch i18n at all**: the run side and `workflow-artifact` tab each own their intl,
 * and the translated `labels` are passed in because the renderer can be reused in the side panel, the tab, and (in the future) the central details page—
 * three places. Which message is called in which context is decided by the caller; if the component looked up message ids itself, it would couple those three.
 */

import type { ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";

/** The caller must provide three translations (the rest of the strings are labels / titles written by the spec author). */
export type PresetLabels = {
  /** The name of the column shown in the "not present" status. */
  otherColumn: string;
  /** Indicates that there is no data yet. */
  empty: string;
  /** "N items" — number of tables, number of cards. */
  itemsCount: (count: number) => string;
};

/**
 * Reveal animation for new elements. A stable React key + playing only once on **mount** means old points are not re-animated when a new point arrives;
 * `motion-reduce` disables it entirely.
 */
export const REVEAL_ANIMATION_CLASS =
  "animate-in fade-in duration-300 ease-out motion-reduce:animate-none";

/** Kept to a minimum: the badge itself is empty during the run. */
export function PresetEmpty({ label, compact }: { label: string; compact?: boolean }) {
  return (
    <div
      className={cn(
        "flex items-center justify-center rounded-lg border border-dashed border-border text-foreground-subtlest",
        compact ? "px-2 py-3 text-ui-xs" : "px-4 py-8 text-ui-sm",
      )}
      data-testid="artifact-preset-empty"
    >
      {label}
    </div>
  );
}

/** Field name + unit written together: the unit follows the number after the label, rather than being repeated on every value (the dataviz practice). */
export function fieldHeading(label: string, unit?: string): string {
  return unit ? `${label} (${unit})` : label;
}

/**
 * The full size of the title: spec of title / description Written by the author in the user language and presented here.
 * No time all three **the absence** (the outside distance disappears —
 * so the outer distance is from here, not calling a roof div.
 */
export function PresetHeading({
  title,
  description,
  trailing,
  className,
}: {
  title?: string;
  description?: string;
  trailing?: ReactNode;
  className?: string;
}) {
  if (!title && !description && !trailing) {
    return null;
  }
  return (
    <div className={cn("flex items-start justify-between gap-3", className)}>
      <div className="min-w-0">
        {title ? (
          <div className="truncate text-ui-base font-medium text-foreground">{title}</div>
        ) : null}
        {description ? (
          <div className="mt-0.5 text-ui-sm text-foreground-subtle">{description}</div>
        ) : null}
      </div>
      {trailing ? <div className="shrink-0">{trailing}</div> : null}
    </div>
  );
}
