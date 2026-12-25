/**
 * Class recipe for the quiet one-line disclosure rows under an assistant answer (work history,
 * summary, coding taste, activity and checks): muted text, icon, label, chevron right after the label, then detail.
 * Phase 3a of the clean-pro climb (specs/clean-pro-ui.md).
 */
export const quietRowClass =
  "-ml-1.5 flex min-h-6 w-fit max-w-[calc(100%+0.375rem)] min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-ui-sm text-foreground-subtle hover:bg-hover/60 hover:text-foreground";
export const quietRowIconClass = "size-3.5 shrink-0 text-foreground-subtlest";
export const quietRowChevronClass =
  "size-3 shrink-0 text-foreground-subtlest transition-transform";
