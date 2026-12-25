// `/review` delivered as a turn in the current task (inline) or as a separate review task (detached)
// (specs/multi-agent-commands.md, "Review delivery"). The Host resolves the revision first, so a bad
// target is refused before anything is sent. Commands go through the task's own dispatch path.
import type { IGitService } from "@orvlet/services";
import type { CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";
import { buildReviewTurnPrompt } from "@/lib/revisionReview.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

export type ReviewDeliveryOutcome =
  | { ok: true; delivery: "inline"; prompt: string }
  | { ok: true; delivery: "detached"; prompt: string; taskId: string }
  | { ok: false; message: string };

export async function deliverReviewCommand(input: {
  delivery: "inline" | "detached";
  /** The `/review` target as typed; empty for the current branch. */
  revision: string;
  reviewModel: { providerId: string; modelId: string } | null;
  /** The open task; inline needs one. */
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
  gitService: Pick<IGitService, "getRevisionReviewDiff">;
  dispatchCommand: (type: CommandType, payload: Record<string, unknown>, targetSessionId: string | null) => Promise<CommandAck>;
  /** The composer's frozen model and mode for this send; the review model replaces the model. */
  submission: { modelSelection?: unknown; mode?: unknown } | null;
}): Promise<ReviewDeliveryOutcome> {
  if (input.delivery === "inline" && !input.sessionId) {
    return { ok: false, message: "An inline review runs in an open task. Send a first message, or choose another review delivery in Settings → Git." };
  }
  let prompt: string;
  try {
    const diff = await input.gitService.getRevisionReviewDiff({
      workspacePath: input.workspacePath,
      ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
      ...(input.revision.trim() ? { target: input.revision.trim() } : {}),
    });
    prompt = buildReviewTurnPrompt(diff);
  } catch (error) {
    return { ok: false, message: getErrorMessage(error) };
  }
  const accepted = (ack: CommandAck) => ack.status === "accepted" || ack.status === "duplicate";
  if (input.delivery === "inline") {
    // The review model answers this turn only (`selectionScope: "execution"`); the task keeps its model.
    const ack = await input.dispatchCommand(
      "sendText",
      {
        text: prompt,
        ...(input.submission?.mode ? { mode: input.submission.mode } : {}),
        planEnabled: false,
        ...(input.reviewModel
          ? { modelSelection: input.reviewModel, modelExecution: { selectionScope: "execution" } }
          : input.submission?.modelSelection
            ? { modelSelection: input.submission.modelSelection }
            : {}),
      },
      input.sessionId,
    );
    return accepted(ack)
      ? { ok: true, delivery: "inline", prompt }
      : { ok: false, message: ack.message ?? `The task did not take the review (${ack.reasonCode ?? ack.status}).` };
  }
  const model = input.reviewModel ?? (input.submission?.modelSelection as { providerId: string; modelId: string } | undefined) ?? null;
  const ack = await input.dispatchCommand(
    "createSession",
    {
      workspaceId: input.workspaceKey,
      ...(model ? { config: { modelSelection: model } } : {}),
      firstInput: { text: prompt, ...(model ? { modelSelection: model } : {}) },
    },
    null,
  );
  const result = ack.result as { type?: string; sessionId?: string } | undefined;
  if (!accepted(ack) || result?.type !== "createSession" || !result.sessionId) {
    return { ok: false, message: ack.message ?? `The review task could not be started (${ack.reasonCode ?? ack.status}).` };
  }
  return { ok: true, delivery: "detached", prompt, taskId: result.sessionId };
}
