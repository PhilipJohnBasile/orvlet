/**
 * The resume warning (specs/prompt-cache-idle.md; ledger row 1646): before a message in an idle
 * task whose provider prompt cache has likely expired, the composer shows what resending the whole
 * prompt costs, estimated from local facts, and offers Resume anyway or Start fresh (a new task
 * whose draft links to this one). Nothing is sent until the user chooses.
 */
import {
  RESUME_PREFILL_NOTICE_MIN_IDLE_MS,
  RESUME_PREFILL_NOTICE_MIN_SECONDS,
  RESUME_WARNING_MIN_TOKENS,
  type SessionEstimateResumeResult,
} from "@orvlet/shared/prompt-cache-idle";
import { formatCostUsd } from "@orvlet/shared/model-cost";
import { create } from "zustand";

export type ResumeChoice = "resume" | "fresh" | "cancel";

/** Thrown when the user did not resume; the composer keeps the text. */
export class ResumeNotChosenError extends Error {
  readonly reasonCode = "guard.resumeNotChosen";
  constructor(message = "Not sent: the task was not resumed.") {
    super(message);
    this.name = "ResumeNotChosenError";
  }
}

export function resumeWarningText(
  estimate: SessionEstimateResumeResult["estimate"],
): { title: string; description: string } | undefined {
  if (estimate.kind !== "expired" || estimate.uncachedTokens < RESUME_WARNING_MIN_TOKENS) return undefined;
  const tokens = new Intl.NumberFormat("en-US").format(estimate.uncachedTokens);
  const idleMinutes = Math.max(1, Math.round(estimate.idleMs / 60_000));
  const cost = estimate.costUsd !== undefined ? ` (about ${formatCostUsd(estimate.costUsd)} at your price for this model)` : "";
  return {
    title: "Resume this long task?",
    description:
      `This task has been idle for ${idleMinutes} min, so the provider's prompt cache has likely expired. ` +
      `Your next message resends about ${tokens} input tokens uncached${cost}. ` +
      "Start fresh opens a new task whose draft links to this one.",
  };
}

/** "40 s", "2 min 5 s": a short, rounded duration for the prefill notice. */
function formatPrefillDuration(seconds: number): string {
  const rounded = Math.max(1, Math.round(seconds));
  if (rounded < 60) return `${rounded} s`;
  const minutes = Math.floor(rounded / 60);
  const rest = rounded % 60;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
}

/**
 * The local-engine resume notice (row 1646): a local engine has no provider bill, so instead of the
 * cost dialog the composer shows, without asking, how long re-reading the task's prompt is likely
 * to take. Only after an idle stretch, only with a measured prefill speed (never guessed) and only
 * when the estimate is long enough to notice.
 */
export function resumePrefillNoticeText(estimate: SessionEstimateResumeResult["estimate"]): string | undefined {
  if (estimate.kind !== "local" || estimate.prefillSeconds === undefined || estimate.idleMs === undefined) return undefined;
  if (estimate.idleMs < RESUME_PREFILL_NOTICE_MIN_IDLE_MS || estimate.prefillSeconds < RESUME_PREFILL_NOTICE_MIN_SECONDS) {
    return undefined;
  }
  const tokens = new Intl.NumberFormat("en-US").format(estimate.contextTokens);
  return (
    `Resuming a long local task: if the engine no longer holds this task's prompt, it re-reads about ${tokens} tokens first, ` +
    `an estimated ${formatPrefillDuration(estimate.prefillSeconds)} of prefill before the reply starts.`
  );
}

interface StartFreshRequest {
  requestId: string;
  initialPrompt: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

interface StartFreshBridgeState {
  pending: StartFreshRequest | null;
  request(input: Omit<StartFreshRequest, "requestId">): void;
  consume(requestId: string): void;
}

/** Window-level bridge to the root's new-task action (same pattern as the background tasks bridge). */
export const useStartFreshTaskBridge = create<StartFreshBridgeState>((set, get) => ({
  pending: null,
  request: (input) => set({ pending: { ...input, requestId: crypto.randomUUID() } }),
  consume: (requestId) => {
    if (get().pending?.requestId === requestId) set({ pending: null });
  },
}));

export function startFreshDraftText(taskLink: string, text: string): string {
  return `Continuing from an earlier task: ${taskLink}\n\n${text}`;
}
