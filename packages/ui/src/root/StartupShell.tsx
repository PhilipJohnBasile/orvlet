import { cn } from "@/components/lib/utils.js";
import { OrvletAppIcon } from "@/components/ui/OrvletLogo.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import type { StartupShellSnapshot } from "@/lib/startupShellSnapshot.js";
import { formatStartupMessage } from "@/root/startupMessages.js";
import { readPersistedStartupSidebarWidthPx } from "@/root/startupShellInitialSnapshot.js";

const DEFAULT_SIDEBAR_WIDTH_PX = 264;
const MIN_SIDEBAR_WIDTH_PX = 264;
const MAX_SIDEBAR_WIDTH_PX = 640;

interface StartupShellProps {
  snapshot: StartupShellSnapshot | null;
  isMacDesktop?: boolean;
  /** Covers a live shell that is still filling in; the overlay blocks input until it is removed. */
  overlay?: boolean;
}

function resolveStartupSidebarWidthPx(snapshot: StartupShellSnapshot | null): number {
  if (isTaskWindow()) return 0;
  if (snapshot?.sidebar?.widthPx === 0) return 0;
  const persisted = readPersistedStartupSidebarWidthPx();
  if (persisted !== null) return persisted;
  const fromSnapshot = snapshot?.sidebar?.widthPx;
  if (typeof fromSnapshot === "number" && Number.isFinite(fromSnapshot) && fromSnapshot > 0) {
    return Math.round(Math.max(MIN_SIDEBAR_WIDTH_PX, Math.min(fromSnapshot, MAX_SIDEBAR_WIDTH_PX)));
  }
  return DEFAULT_SIDEBAR_WIDTH_PX;
}

/**
 * Full-bleed Orvlet chrome painted before the window's Local Host and lazy business root are ready
 * (specs/standalone-desktop.md, "Startup"). Matches WorkspaceShellLayout geometry and semantic tokens
 * across Light, Dim, and Dark — left full-height frosted/recessed sidebar, full-bleed top window bar,
 * panoramic theme-backdrop stage with calm Orvlet identity + composer rhythm, and bottom status bar.
 * Inert until the live shell replaces it in a single frame.
 */
export function StartupShell({
  snapshot,
  isMacDesktop = false,
  overlay = false,
}: StartupShellProps) {
  const sidebarWidth = resolveStartupSidebarWidthPx(snapshot);
  const showSidebar = sidebarWidth > 0;
  const label = formatStartupMessage("startup.global.silent");

  return (
    <div
      data-testid="startup-shell"
      data-workspace-shell="true"
      data-startup-shell={snapshot ? "cached" : "skeleton"}
      role="status"
      aria-busy="true"
      aria-label={label}
      inert
      className={cn(
        "fixed inset-0 flex overflow-hidden bg-background text-foreground select-none [app-region:drag]",
        overlay ? "z-[2147483000]" : "z-0",
      )}
    >
      {showSidebar ? (
        <aside
          aria-hidden="true"
          data-startup-shell-sidebar="true"
          className="flex h-full shrink-0 flex-col overflow-hidden border-r border-border bg-sidebar"
          style={{ width: sidebarWidth }}
        >
          {/* Top 40px strip matching DesktopTopOverlay h-10 (reserving macOS traffic lights). */}
          <div
            className={cn(
              "flex h-10 shrink-0 items-center gap-1.5 px-3",
              isMacDesktop && "pl-22",
            )}
          >
            <div className="size-6 rounded-md bg-surface" />
            <div className="size-6 rounded-md bg-surface" />
            <div className="size-6 rounded-md bg-surface" />
          </div>

          {/* Calm neutral sidebar rhythm matching WorkspaceSidebar without scraped fragments or fake names. */}
          <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-hidden px-3 pt-2 pb-3">
            <div className="h-8 w-full rounded-lg bg-surface-hover" />
            <div className="flex flex-col gap-2">
              <div className="h-3 w-16 rounded-sm bg-surface-hover" />
              <div className="flex flex-col gap-1.5 pt-0.5">
                <div className="h-7 w-full rounded-lg bg-surface-hover" />
                <div className="h-6 w-4/5 rounded-md bg-surface" />
                <div className="h-6 w-3/4 rounded-md bg-surface" />
                <div className="h-6 w-5/6 rounded-md bg-surface" />
                <div className="h-6 w-2/3 rounded-md bg-surface" />
              </div>
            </div>
          </div>

          {/* Bottom 36px footer strip matching WorkspaceSidebarFooter h-9: the live sidebar is one tonal surface, so no rule. */}
          <div data-startup-shell-sidebar-footer="true" className="flex h-9 shrink-0 items-center justify-between px-3">
            <div className="h-4 w-16 rounded-sm bg-surface" />
            <div className="h-4 w-16 rounded-sm bg-surface" />
          </div>
        </aside>
      ) : null}

      {/* Full-bleed right workspace column (no inset margins, no rounded-xl floating card). */}
      <div
        aria-hidden="true"
        data-startup-shell-frame="true"
        className="flex min-w-0 flex-1 flex-col overflow-hidden bg-transparent"
      >
        {/* Top 40px full-bleed WindowBar matching WorkspaceHeader / WindowBar geometry & frosted fill. */}
        <div
          data-window-bar="true"
          data-startup-shell-header="true"
          className={cn(
            "flex h-10 w-full shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-3",
            isMacDesktop && !showSidebar && "pl-22",
          )}
        >
          <div className="flex items-center gap-1.5">
            <div className="h-7 w-28 rounded-lg bg-surface-hover" />
          </div>
          <div className="flex items-center gap-1.5">
            <div className="h-6 w-16 rounded-md bg-surface" />
            <div className="h-6 w-20 rounded-md bg-surface" />
            <div className="size-7 rounded-lg bg-surface" />
          </div>
        </div>

        {/* Full-bleed stage preserving --theme-stage-backdrop & subtle veil, matching Draft layout. */}
        <div
          data-startup-shell-stage="true"
          className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden px-6"
        >
          <div className="flex w-full max-w-3xl flex-col items-center gap-6">
            <OrvletAppIcon
              className="size-12 shadow-md/10 ring-1 ring-border"
              pulseWhileWaiting
            />
            {/* One heading line, like the live draft heading (text-ui-xl, 28px line, no kicker line above it). */}
            <div data-startup-shell-heading="true" className="h-7 w-64 max-w-full rounded-lg bg-surface-hover" />
            <div
              data-startup-shell-composer="true"
              className="flex h-28 w-full max-w-3xl flex-col justify-between rounded-2xl border border-border bg-card p-4 shadow-sm"
            >
              <div className="h-4 w-48 rounded-md bg-surface" />
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <div className="h-6 w-20 rounded-md bg-surface" />
                  <div className="h-6 w-24 rounded-md bg-surface" />
                </div>
                <div className="size-7 rounded-lg bg-surface-hover" />
              </div>
            </div>
          </div>
        </div>

        {/* Bottom 36px full-width status bar matching WorkspaceStatusBar h-9 border-t border-border. */}
        <div
          data-startup-shell-status-bar="true"
          className="flex h-9 w-full shrink-0 items-center justify-between border-t border-border bg-background px-3"
        >
          <div className="flex items-center gap-2">
            <div className="h-4 w-24 rounded-sm bg-surface" />
            <div className="h-4 w-20 rounded-sm bg-surface" />
          </div>
          <div className="h-4 w-16 rounded-sm bg-surface" />
        </div>
      </div>
    </div>
  );
}
