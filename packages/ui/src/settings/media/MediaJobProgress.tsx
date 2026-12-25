/**
 * A media job's own progress in Settings → Media → Create (specs/video-long-windows.md, "Desktop"): a
 * long clip made in overlapping windows shows its plan, every window's state and the time estimate.
 */
import type { MediaJobRecord } from "@orvlet/services";

const STATUS_LABEL = { pending: "waiting", running: "making", done: "done", failed: "failed" } as const;

function duration(seconds: number): string {
  if (seconds < 90) return `${Math.max(0, Math.round(seconds))} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} min ${Math.round(seconds - minutes * 60)} s`;
}

/** One line for the plan, e.g. "3 windows of 33 frames, overlap 9, crossfade 9 (81 frames at 24 fps)". */
export function windowPlanText(windows: NonNullable<NonNullable<MediaJobRecord["progress"]>["windows"]>): string {
  const count = windows.items.length;
  const fade = windows.blendFrames === 0 ? "hard cut" : `crossfade ${windows.blendFrames}`;
  return `${count} window${count === 1 ? "" : "s"} of ${windows.windowFrames} frames, overlap ${windows.overlapFrames}, ${fade} (${windows.totalFrames} frames at ${windows.fps} fps)`;
}

export function MediaJobProgressView({ job }: { job: MediaJobRecord }) {
  const progress = job.progress;
  if (!progress) return null;
  const windows = progress.windows;
  const running = job.state === "running" || job.state === "queued" || job.state === "canceling";
  const done = windows ? windows.items.filter((item) => item.status === "done").length : 0;
  return (
    <div className="mt-2 space-y-1" data-testid="media-job-progress" data-progress-percent={progress.percent}>
      {windows ? (
        <div className="text-ui-sm text-foreground" data-testid="media-job-window-plan" data-window-count={windows.items.length}>
          Plan: {windowPlanText(windows)}
        </div>
      ) : null}
      <div className="text-ui-sm text-foreground-subtle" data-testid="media-job-progress-line">
        {running ? `${progress.percent}%` : job.state === "succeeded" ? "Done" : `Stopped at ${progress.percent}%`}
        {windows ? ` · ${done} of ${windows.items.length} windows done` : ""}
        {running && progress.estimatedSecondsRemaining !== null ? ` · about ${duration(progress.estimatedSecondsRemaining)} left` : ""}
        {progress.step ? ` · ${progress.step}` : ""}
      </div>
      {running ? (
        <div className="h-1 w-full overflow-hidden rounded bg-border" aria-hidden>
          <div className="h-full bg-primary" style={{ width: `${Math.min(100, Math.max(0, progress.percent))}%` }} />
        </div>
      ) : null}
      {windows ? (
        <ol className="space-y-0.5 text-ui-xs text-foreground-subtle" data-testid="media-job-windows">
          {windows.items.map((item) => (
            <li key={item.index} data-testid="media-job-window" data-window-index={item.index} data-window-status={item.status} data-window-attempts={item.attempts}>
              Window {item.index + 1}: frames {item.startFrame + 1}–{item.startFrame + item.frames}
              {item.conditionFrames ? `, continues from the last ${item.conditionFrames} frames of window ${item.index}` : ""} · seed {item.seed} ·{" "}
              {STATUS_LABEL[item.status]}
              {item.kept ? " (kept from the earlier attempt)" : ""}
              {item.seconds !== undefined && item.status === "done" ? ` in ${duration(item.seconds)}` : ""}
              {item.attempts > 1 ? ` · attempt ${item.attempts}` : ""}
              {item.error ? ` · ${item.error}` : ""}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}
