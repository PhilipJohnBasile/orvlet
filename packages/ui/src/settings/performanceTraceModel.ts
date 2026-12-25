import type { PerformanceTraceState } from "@orvlet/shared";

/** A late initial IPC read must not replace a newer Main event. */
export function acceptPerformanceTraceState(
  current: PerformanceTraceState | null,
  next: PerformanceTraceState,
): PerformanceTraceState {
  return !current || next.revision >= current.revision ? next : current;
}

export function describePerformanceTrace(state: PerformanceTraceState): string {
  switch (state.phase) {
    case "idle":
      return state.savedPath ? `Saved to ${state.savedPath}` : "No recording is active.";
    case "starting":
      return "Starting performance recording…";
    case "recording":
      return "Recording all Orvlet processes. Reproduce the slow action, then stop recording.";
    case "stopping":
      return "Stopping and writing the local trace…";
    case "ready":
      return `Trace ready to save (${((state.sizeBytes ?? 0) / 1024).toFixed(1)} KiB).`;
    case "saving":
      return "Saving the trace…";
    case "stop-failed":
      return "Recording state is unknown. Retry stopping before starting another trace.";
    case "file-failed":
      return "Recording has stopped, but the trace file is unavailable.";
  }
}
