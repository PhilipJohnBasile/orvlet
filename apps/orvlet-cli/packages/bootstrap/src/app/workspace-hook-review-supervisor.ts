import { SessionEventType } from "@orvlet/contracts";
import type { WorkspaceHookReviewFlow, WorkspaceHookReviewFlowRegistry } from "@orvlet/core";
import type { WorkspaceHookReviewHostPort } from "./workspace-hook-review-types.js";
import type { WorkspaceHookReviewTelemetry } from "./workspace-hook-review-telemetry.js";

/**
 * Monitors one review flow until it ends: follows the supersede chain, and on timeout completes
 * telemetry and ReviewSettled.
 *
 * This logic is **the only** place that awaits flow.result: if no one awaits it, after its 10-minute deadline the registry
 * will silently settle it as timed_out; the frontend never receives ReviewSettled, and the panel remains pending and rendering,
 * after each click registry.validate judges it as workspace_hooks_review_superseded
 * (testing nine consecutive clicks all rejected and it will not automatically reopen).
 *
 * Creating an independent module requestReview and revoke shares the following reopen route: any entry point of a new opening flow must
 * be given control, otherwise it will also produce unchecked orphan flows.
 */
export async function superviseWorkspaceHookReviewFlow(input: {
  flow: WorkspaceHookReviewFlow;
  host: WorkspaceHookReviewHostPort;
  registry: WorkspaceHookReviewFlowRegistry;
  sessionId: string;
  telemetry: WorkspaceHookReviewTelemetry;
}): Promise<void> {
  let flow = input.flow;
  while (true) {
    const outcome = await flow.result;
    if (outcome.reasonCode === "workspace_hooks_review_superseded") {
      const current = input.registry.getCurrentFlow(input.sessionId);
      if (!current || current === flow) return;
      flow = current;
      continue;
    }
    if (outcome.reasonCode === "workspace_hooks_interaction_timeout") {
      input.telemetry.timeout(flow.request);
      await input.host.emit({
        type: SessionEventType.WorkspaceHookReviewSettled,
        payload: {
          interactionId: flow.request.interactionId,
          state: "timed_out",
          reasonCode: outcome.reasonCode,
        },
      });
    }
    return;
  }
}
