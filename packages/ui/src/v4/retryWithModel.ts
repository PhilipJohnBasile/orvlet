// "Retry with another model" after a refusal (specs/model-routing-and-review-loops.md, "Refusal
// retry"): the latest retryable turn is sent again on the chosen model with retryTurn. The chosen
// model becomes the task's model, so once the agent accepts the retry the composer's model picker
// (the renderer's draft selection, which every later message carries) switches to it too; otherwise
// the next message would silently switch the task back.
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";

export interface RetryWithModelRow {
  rowId: number;
  entityId?: string;
  actions?: { canRetry?: boolean } | null;
}

export type RetryWithModelOutcome =
  | { status: "accepted" }
  | { status: "noTarget" }
  | { status: "rejected"; message?: string };

/** The row whose Retry action the refusal notice stands for: the latest retryable one. */
export function findRetryTarget(rows: readonly RetryWithModelRow[]): { rowId: number; entityId: string } | undefined {
  const row = [...rows].reverse().find((candidate) => candidate.actions?.canRetry === true && Boolean(candidate.entityId));
  return row?.entityId ? { rowId: row.rowId, entityId: row.entityId } : undefined;
}

export async function retryWithModel(input: {
  rows: readonly RetryWithModelRow[];
  choice: { providerId: string; modelId: string };
  dispatch: (payload: {
    target: { rowId: number; entityId: string };
    modelSelection: { providerId: string; modelId: string };
  }) => Promise<CommandAck>;
  /** Moves the composer's model picker to the chosen model. */
  selectComposerModel: (providerId: string, modelId: string) => void;
}): Promise<RetryWithModelOutcome> {
  const target = findRetryTarget(input.rows);
  if (!target) return { status: "noTarget" };
  const ack = await input.dispatch({ target, modelSelection: input.choice });
  if (ack.status !== "accepted" && ack.status !== "duplicate") {
    return { status: "rejected", ...(ack.message ? { message: ack.message } : {}) };
  }
  input.selectComposerModel(input.choice.providerId, input.choice.modelId);
  return { status: "accepted" };
}
