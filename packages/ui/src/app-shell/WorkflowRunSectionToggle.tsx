import { type ReactNode } from "react";
import { ChevronRightIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";

/**
 * The workflow run detail page can overlap the section's tables.
 *
 * The question area and the product area share this column: their overlaps are exactly the same, each is written once and rounded later; hover color
 * or chevron. It was a prototype of the area toggle (this is the case, so this bar
 * **adds no new visual language**. Results / Event Log / Script three parts have been removed
 * The remaining two callers are opposite by default (problem collection, product development), and that is up to each section, not this component.
 *
 * The header is only responsible for "opening this thing": the original text's count, gating and layout are in their own hands.
 *
 * **intentionally not memo**: the caller is itself a memo component
 * rendered only when its state or props change — otherwise this bar's
 * `expanded`/`label`/`trailing` have just changed. Wrapping it in memo
 * would only take `onToggle` and
 * `trailing` forced into `useCallback`/`useMemo` (the reactStableReferences guard requires it,
 * and the change is a layer that can never be compared.
 */
export function WorkflowRunSectionToggle({
  expanded,
  label,
  onToggle,
  testId,
  title,
  trailing,
}: {
  expanded: boolean;
  /** aria-label: in the current state, "start X"/"resume X"; the title itself is taken from `title`. */
  label: string;
  onToggle: () => void;
  testId: string;
  title: string;
  /**
   * Additional information on the right side of the header (number of
   * segments; also present while loading — closing must not be allowed
   * "There's something in this section that's not visible."
   */
  trailing?: ReactNode;
}) {
  return (
    <button
      aria-expanded={expanded}
      aria-label={label}
      className="flex w-full items-center gap-1.5 px-4 py-2 text-left outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
      data-testid={testId}
      onClick={onToggle}
      type="button"
    >
      <ChevronRightIcon
        className={cn(
          "size-3.5 shrink-0 text-foreground-subtlest transition-transform",
          expanded ? "rotate-90" : undefined,
        )}
      />
      <span className="min-w-0 flex-1 truncate text-ui-xs font-medium text-foreground-subtle">
        {title}
      </span>
      {trailing}
    </button>
  );
}
