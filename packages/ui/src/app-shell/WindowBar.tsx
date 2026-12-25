import type { ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import { useWindowBarFit } from "@/app-shell/useWindowBarFit.js";

/**
 * The one window bar (DESIGN.md "Shell and pages", specs/clean-pro-ui.md phase 5): a 40px row with a 1px bottom
 * hairline on every destination. `leading` holds the mode switch or a back button, `title` the page title or task
 * breadcrumb, `actions` the utility actions. The content row (inside the bar's padding) is the window drag region; its
 * controls opt out. The padded box is not: with the sidebar hidden its left padding clears the top-left window controls,
 * and a later drag rectangle over them would swallow their native clicks (specs/sidebar-organization.md). Items marked
 * `data-window-bar-collapse` (status pills, then the Council toggle) are hidden whole before anything is clipped
 * (`useWindowBarFit`).
 */
export function WindowBar({
  leading,
  title,
  actions,
  showLeadingDivider = false,
  className,
  testId = "window-bar",
  ariaLabel,
  containerClassName = "@container/window-bar",
  children,
  dataAttributes,
}: {
  leading?: ReactNode;
  title?: ReactNode;
  actions?: ReactNode;
  /** Render a hairline vertical divider between leading navigation (e.g. Back) and the page title/breadcrumb. */
  showLeadingDivider?: boolean;
  /** Kept for call-site compatibility; full-page titles now share one consistent origin. */
  alignSubNav?: boolean;
  /** Extra classes, for example the macOS window-controls inset when the sidebar is hidden. */
  className?: string;
  testId?: string;
  ariaLabel?: string;
  /** The container-query class children size against; the task view keeps `@container/workspace-header`. */
  containerClassName?: string;
  /** Overlays (for example the draft drop mask), rendered inside the bar. */
  children?: ReactNode;
  dataAttributes?: Record<`data-${string}`, string | undefined>;
}) {
  const barRef = useWindowBarFit<HTMLElement>();
  return (
    <header
      ref={barRef}
      data-testid={testId}
      aria-label={ariaLabel}
      data-window-bar="true"
      {...dataAttributes}
      className={cn(
        containerClassName,
        "relative flex h-10 w-full shrink-0 items-center border-b border-border bg-background px-3",
        className,
      )}
    >
      {children}
      <div
        data-window-bar-content=""
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 [app-region:drag]"
      >
      {leading ? (
        <div className="flex shrink-0 items-center gap-1 [app-region:no-drag]">
          {leading}
        </div>
      ) : null}
      {showLeadingDivider && leading && title ? (
        <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-border" />
      ) : null}
      <div data-window-bar-title className={cn("flex min-w-0 flex-1 items-center text-ui-base", showLeadingDivider && "pl-0.5")}>{title}</div>
      {actions ? <div className="flex shrink-0 items-center gap-0.5 [app-region:no-drag]">{actions}</div> : null}
      </div>
    </header>
  );
}
