// Regenerate an assistant turn (specs/conversation-actions.md "Regenerate").
// Pure decisions shared by the action menu and SessionPane; no side effects here.
import type {
  CommandAck,
  ConversationRowTarget,
  TurnHeaderRow,
} from "@orvlet/shared/orvlet-protocol-v4";

export interface RegenerateModelChoice {
  provider: string;
  model: string;
}

export interface RetryTurnOptions {
  /** Run the retry on this model; the composer's model is updated to match. */
  model?: RegenerateModelChoice;
  /**
   * Set by "Also undo file changes…": the undo the user just applied advanced the session
   * revision, which the local projection may not show yet (see `dispatchRetryTurnWithRebase`).
   */
  followsFileRewind?: boolean;
}

export type ConversationRetryHandler = (
  target: ConversationRowTarget,
  options?: RetryTurnOptions,
) => void | Promise<unknown>;

export type RegenerateFilePrompt =
  | { kind: "none" }
  | { kind: "ask"; files: number; canUndo: boolean };

/**
 * Whether regenerating must first ask about the turn's file changes. Files that are still active
 * always ask; undo is offered only when the runtime says the turn can rewind files and the host
 * provides the preview/apply operations.
 */
export function resolveRegenerateFilePrompt(
  header: Pick<TurnHeaderRow, "fileChanges" | "actions"> | undefined,
  hostCanRewindFiles: boolean,
): RegenerateFilePrompt {
  const fileChanges = header?.fileChanges;
  if (!fileChanges || fileChanges.files <= 0 || fileChanges.state === "reverted") {
    return { kind: "none" };
  }
  return {
    kind: "ask",
    files: fileChanges.files,
    canUndo: hostCanRewindFiles && header?.actions?.canRewindFiles === true,
  };
}

/** Whether "Regenerate with" should switch models (a different provider or model was chosen). */
export function isDifferentRegenerateModel(
  current: { provider?: string; model?: string } | null | undefined,
  choice: RegenerateModelChoice | undefined,
): boolean {
  if (!choice) return false;
  return current?.provider !== choice.provider || current?.model !== choice.model;
}

/**
 * Dispatch `retryTurn` at `baseRevision`. Right after the user's own file undo the runtime is one
 * step ahead of the local projection, so a `stale` answer is sent again once at the revision the
 * runtime reported. Only then: any other answer, or a second `stale`, is returned unchanged (the
 * runtime still checks that the target is the last assistant turn).
 */
export async function dispatchRetryTurnWithRebase(
  dispatch: (baseRevision: number) => Promise<CommandAck>,
  baseRevision: number,
  followsFileRewind: boolean,
): Promise<CommandAck> {
  const ack = await dispatch(baseRevision);
  if (!followsFileRewind || ack.status !== "stale" || typeof ack.revisionAtDecision !== "number") {
    return ack;
  }
  return dispatch(ack.revisionAtDecision);
}
