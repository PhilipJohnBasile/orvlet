/**
 * Lightweight frame-1 startup surface (@orvlet/ui/startup-shell).
 *
 * Keeps the desktop renderer entry chunk independent of the full @orvlet/ui barrel, Root, i18n
 * catalog, and workspace editors so StartupShell paints immediately while Root loads in parallel
 * (specs/standalone-desktop.md, "Startup").
 */
export { applyBootTheme } from "./lib/appearancePreferences.js";
export { markStartupPhase, readStartupTrace } from "./lib/startupTrace.js";
export type { StartupTraceMark } from "./lib/startupTrace.js";
export { GlobalDatabaseStartupLoading } from "./root/GlobalDatabaseStartupLoading.js";
export { StartupErrorBoundary } from "./root/StartupErrorBoundary.js";
export { StartupShell } from "./root/StartupShell.js";
export { getInitialStartupShellSnapshot } from "./root/startupShellInitialSnapshot.js";
