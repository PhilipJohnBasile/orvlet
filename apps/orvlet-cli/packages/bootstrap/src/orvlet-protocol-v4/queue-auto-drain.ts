import type { GoalStatus } from "@orvlet/contracts";

/**
 * The normal queue's only automatic lift gate. fail-open is not opened here: the verifier continues to take the first
 * target "persistence as complete", and again shares this judgment with the manifestation pass.
 */
export function shouldAutoDrainV4QueueHead(input: {
  autoDrain: boolean;
  dispatchState: "queued" | "reserved" | "promoting";
  sessionBusy: boolean;
  targetStatus: GoalStatus | null;
}): boolean {
  return (
    input.autoDrain &&
    input.dispatchState === "queued" &&
    !input.sessionBusy &&
    (input.targetStatus === null || input.targetStatus === "complete")
  );
}
