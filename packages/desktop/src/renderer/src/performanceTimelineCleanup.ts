const PERFORMANCE_TIMELINE_CLEANUP_INTERVAL_MS = 10_000;

let cleanupTimer: ReturnType<typeof window.setInterval> | undefined;

export function startPerformanceTimelineCleanup(): void {
  if (!import.meta.env.DEV || cleanupTimer != null) {
    return;
  }

  // React 19.2's development build renders a Performance timeline for components.
  // These PerformanceMeasure entries are strongly referenced by window.performance's underlying list; long-running development sessions will accumulate GBs;
  // This cleanup only affects DevTools Performance traces and does not affect business logic or the production bundle.
  cleanupTimer = window.setInterval(() => {
    window.performance.clearMeasures();
    window.performance.clearMarks();
  }, PERFORMANCE_TIMELINE_CLEANUP_INTERVAL_MS);
}
