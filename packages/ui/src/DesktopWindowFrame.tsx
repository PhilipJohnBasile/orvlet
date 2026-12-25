import { memo, type ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";

export const DesktopWindowFrame = memo(function DesktopWindowFrameComponent({
  title: _title,
  children,
  actions: _actions,
  tabBar: _tabBar,
  isDesktop: _isDesktop = false,
  isMacDesktop: _isMacDesktop = false,
  headerTestId: _headerTestId,
  showHeader: _showHeader = _isDesktop,
}: {
  title: string;
  children: ReactNode;
  topBar?: ReactNode;
  actions?: ReactNode;
  /** The label bar gradient, rendered behind the header title */
  tabBar?: ReactNode;
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  headerTestId?: string;
  showHeader?: boolean;
}) {
  return (
    <div
      className={cn(
        // On mobile browsers, 100vh includes the address bar area in the page height,
        // The remote control page's bottom entry box is easily pushed out of the visible area. The dynamic viewport height can follow the browser chrome's display; the desktop view is unchanged.
        "flex h-dvh flex-col overflow-hidden border-border text-foreground",
        // One opaque surface for the whole window (owner, 2026-10-26): the sidebar, toolbar, every
        // title bar and tab strip, and the content all show bg-background. A translucent alt surface
        // over macOS vibrancy took the wallpaper's colour and made the title bars a different gray.
        "bg-background",
      )}
      data-desktop-window-frame="true"
    >
      <div className="relative flex-1 min-h-0 w-full">{children}</div>
    </div>
  );
});
