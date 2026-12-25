import { StartupShell } from "@/root/StartupShell.js";
import { getInitialStartupShellSnapshot } from "@/root/startupShellInitialSnapshot.js";
import {
  useStartupShellReveal,
  useStartupShellSnapshotCapture,
} from "@/root/useStartupShell.js";

/**
 * Root's startup overlay: the full-bleed startup shell over a live shell that is still restoring
 * or filling in. Owns its reveal state so removing it re-renders only this component, and records
 * the shell geometry afterwards for the next start.
 */
export function StartupShellOverlay({
  enabled,
  blocked,
  hasWorkspaceSurface,
  isMacDesktop,
}: {
  enabled: boolean;
  blocked: boolean;
  hasWorkspaceSurface: boolean;
  isMacDesktop?: boolean;
}) {
  const visible = useStartupShellReveal({ enabled, blocked, hasWorkspaceSurface });
  useStartupShellSnapshotCapture(enabled && !visible);
  if (!visible) return null;
  return (
    <StartupShell
      snapshot={getInitialStartupShellSnapshot()}
      isMacDesktop={isMacDesktop}
      overlay
    />
  );
}
