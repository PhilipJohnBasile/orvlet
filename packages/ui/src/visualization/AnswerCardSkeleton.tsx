import type { PendingCardHint } from "./interactiveAnswerPending.js";
import { recallAnyAnswerCardHeight, recallAnswerCardHeight } from "./answerCardHeights.js";

/**
 * Height in px the finished card of a type measured in a real run (row 1946), reserved so the
 * card replaces its skeleton without moving the text below. A card of the same type already
 * shown in this window wins; then the measured constant for its type; then the last finished
 * card of any type; then a generic card height. Every skeleton therefore reserves space.
 */
const DEFAULT_RESERVED_CARD_HEIGHT_PX = 240;
const RESERVED_CARD_HEIGHT_PX: Readonly<Record<string, number>> = {
  calculator: 454,
  table: 300,
  steps: 267,
  metrics: 240,
  comparison: 207,
  quiz: 180,
  chart: 398,
};

export function reservedSkeletonHeight(type: string | null | undefined): number | undefined {
  if (!type) return undefined;
  return (
    recallAnswerCardHeight(type) ??
    RESERVED_CARD_HEIGHT_PX[type] ??
    recallAnyAnswerCardHeight() ??
    DEFAULT_RESERVED_CARD_HEIGHT_PX
  );
}

/** Placeholder for the record still streaming: same card frame, text only, no controls. */
export function AnswerCardSkeleton({ hint }: { hint?: PendingCardHint }) {
  const label = hint?.type
    ? `Building a ${hint.type} card${hint.title ? `: ${hint.title}` : ""}…`
    : "Building the next part…";
  return (
    <section
      className="min-w-0 space-y-3 rounded-xl border border-border bg-card p-4"
      data-answer-skeleton={hint?.type ?? ""}
      data-testid="answer-card-skeleton"
      style={reservedSkeletonHeight(hint?.type) === undefined ? undefined : { minHeight: reservedSkeletonHeight(hint?.type) }}
      role="status"
      aria-label={label}
    >
      <p className="break-words text-ui-caption text-foreground-subtle">{label}</p>
      <div aria-hidden="true" className="space-y-2 motion-safe:animate-pulse">
        <div className="h-4 w-2/3 rounded bg-surface" />
        <div className="h-16 w-full rounded-lg bg-surface" />
        <div className="h-4 w-1/2 rounded bg-surface" />
      </div>
    </section>
  );
}

/** The refusal message in the same card frame, so an invalid record does not collapse the layout (row 1946). */
export function AnswerCardRefusalFallback({ errors, reservedHeight }: { errors: readonly string[]; reservedHeight?: number }) {
  return (
    <section
      className="min-w-0 space-y-2 rounded-xl border border-border bg-card p-4"
      data-answer-refusal=""
      style={reservedHeight === undefined ? undefined : { minHeight: reservedHeight }}
    >
      <div role="status" className="text-ui-caption text-foreground-subtle">
        Some parts could not be displayed. {errors.join(" ")}
      </div>
    </section>
  );
}
