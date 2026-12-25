import type { ReactNode } from "react";
import { OrvletAppIcon } from "@/components/ui/OrvletLogo.js";

interface RootStartupLoadingProps {
  label: string;
  children?: ReactNode;
  busy?: boolean;
}

export function RootStartupLoading({ label, children, busy = true }: RootStartupLoadingProps) {
  return (
    <div
      // On the web side, html/body/#root serve as Electron's transparent background, letting React take over after the HTML shell boots.
      // The theme background must be painted here to block it off; otherwise the remote-control link keeps exposing the browser bottom during Root recovery.
      className="flex h-full min-h-dvh flex-col items-center justify-center gap-6 bg-background text-foreground"
      role="status"
      aria-busy={busy}
      aria-label={label}
      data-testid="root-startup-loading"
    >
      <OrvletStartupLogoBadge />
      {children}
    </div>
  );
}

/**
 * The startup app icon shared by initialization and onboarding. It is the same tile as the dock icon and the
 * HTML startup shell in packages/desktop/src/renderer/index.html, so the hand-off to React does not change shape.
 */
export function OrvletStartupLogoBadge({ animated = true }: { animated?: boolean }) {
  return (
    <OrvletAppIcon
      className="size-24 shadow-xl/20 ring-1 ring-white/10"
      pulseWhileWaiting={animated}
    />
  );
}
