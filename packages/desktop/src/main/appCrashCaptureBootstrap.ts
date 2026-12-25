import { logger } from "./logger.js";
import { startLocalCrashCapture } from "./desktopCrashCapture.js";

// Main imports this module right after desktopEarlyDataBaseDirBootstrap, so crash dumps land in the
// configured data directory, and before the app is ready, so Crashpad covers every child process
// (specs/standalone-desktop.md, "Local crash capture"). Crash capture is local-only: dumps are never
// uploaded. A failure here is logged and never stops Orvlet from starting.
export const crashCapturePaths = startLocalCrashCapture(logger);
