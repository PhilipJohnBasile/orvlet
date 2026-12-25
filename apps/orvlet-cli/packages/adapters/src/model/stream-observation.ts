import { logModelLatencyMilestone } from "./runner-status.js";
import type { StreamAttemptContext } from "./stream-attempt-context.js";

export async function publishStreamVisibleMilestones(
  context: StreamAttemptContext,
  observation: { contentMs?: number; textMs?: number },
): Promise<void> {
  if (context.timeToFirstContentMs === undefined && observation.contentMs !== undefined) {
    context.timeToFirstContentMs = observation.contentMs;
    logModelLatencyMilestone(context.statusContext, "model_first_content", {
      attempt: context.attempt,
      elapsedMs: observation.contentMs,
      logger: context.input.logger,
    });
  }
  if (context.timeToFirstTextMs === undefined && observation.textMs !== undefined) {
    context.timeToFirstTextMs = observation.textMs;
    logModelLatencyMilestone(context.statusContext, "model_first_text", {
      attempt: context.attempt,
      elapsedMs: observation.textMs,
      logger: context.input.logger,
    });
  }
}
