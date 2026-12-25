/**
 * Local startup timeline marks (specs/standalone-desktop.md, "Startup").
 *
 * Each mark is recorded once as a `performance.mark` and as an epoch timestamp on
 * `window.__ORVLET_STARTUP_TRACE__`, so a developer can read the timeline from DevTools or CDP.
 * Nothing is sent anywhere; there is no telemetry.
 */
export type StartupTraceMark =
  | "rendererStart"
  | "cachedShellCommit"
  | "cachedShellPainted"
  | "firstStartupState"
  | "databaseReady"
  | "servicePort"
  | "businessRootRender"
  | "rootRestoreDone"
  | "liveShellCommit"
  | "liveShellRevealed";

type StartupTraceWindow = Window & {
  __ORVLET_STARTUP_TRACE__?: Partial<Record<StartupTraceMark, number>>;
};

export function markStartupPhase(mark: StartupTraceMark, at: number = Date.now()): void {
  if (typeof window === "undefined") return;
  const target = window as StartupTraceWindow;
  const trace = (target.__ORVLET_STARTUP_TRACE__ ??= {});
  if (trace[mark] !== undefined) return;
  trace[mark] = at;
  try {
    performance.mark(`orvlet:startup:${mark}`);
  } catch {
    // performance.mark is unavailable in some test environments.
  }
}

export function readStartupTrace(): Partial<Record<StartupTraceMark, number>> {
  if (typeof window === "undefined") return {};
  return { ...(window as StartupTraceWindow).__ORVLET_STARTUP_TRACE__ };
}
