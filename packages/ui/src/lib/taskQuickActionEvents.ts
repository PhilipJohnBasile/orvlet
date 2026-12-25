// Window events between the shell's window commands and the pane that owns the open task
// (specs/task-quick-actions.md). The pane that handles an event calls preventDefault, so the shell
// knows whether anything took it. Pure DOM plumbing; no state is kept here.

export const PROMPT_JUMP_EVENT = "orvlet:prompt-jump";
export const FORK_SESSION_EVENT = "orvlet:fork-session";
export const REGENERATE_TASK_TITLE_EVENT = "orvlet:regenerate-task-title";
export const ANNOTATE_IMAGE_FOR_CHAT_EVENT = "orvlet:annotate-image-for-chat";

export type PromptJumpDirection = "previous" | "next";

export interface PromptJumpDetail {
  taskId: string;
  direction: PromptJumpDirection;
}

export interface ForkSessionDetail {
  taskId: string;
}

export interface AnnotateImageForChatDetail {
  /** Project identity: `workspaceIdentity?.trim() || workspacePath`. */
  workspaceKey: string;
  /** Object URL of the captured PNG; the composer revokes it when the editor closes. */
  imageUrl: string;
  imageName: string;
}

/** Dispatches a cancelable window event and returns true when a listener handled it. */
function dispatchHandled<T>(type: string, detail: T): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent<T>(type, { detail, cancelable: true });
  return !window.dispatchEvent(event);
}

export function requestPromptJump(detail: PromptJumpDetail): boolean {
  return dispatchHandled(PROMPT_JUMP_EVENT, detail);
}

export function requestForkSession(detail: ForkSessionDetail): boolean {
  return dispatchHandled(FORK_SESSION_EVENT, detail);
}

export function requestRegenerateTaskTitle(detail: { taskId: string }): boolean {
  return dispatchHandled(REGENERATE_TASK_TITLE_EVENT, detail);
}

export function requestAnnotateImageForChat(detail: AnnotateImageForChatDetail): boolean {
  return dispatchHandled(ANNOTATE_IMAGE_FOR_CHAT_EVENT, detail);
}

export interface PromptJumpQuery {
  unitIndex: number;
  rowId: number;
}

/**
 * The prompt to scroll to. `activeRowId` is the prompt nearest the viewport top and
 * `activeRowOffsetPx` its top relative to the viewport top (null when it is not mounted). When the
 * viewport is below the start of the active prompt, "previous" returns to that prompt first.
 */
export function resolvePromptJumpTarget(input: {
  queries: readonly PromptJumpQuery[];
  activeRowId: number | undefined;
  activeRowOffsetPx: number | null;
  direction: PromptJumpDirection;
}): PromptJumpQuery | null {
  const { queries, direction } = input;
  if (queries.length === 0) return null;
  const index =
    input.activeRowId === undefined
      ? -1
      : queries.findIndex((query) => query.rowId === input.activeRowId);
  if (index < 0) {
    return direction === "previous" ? (queries.at(-1) ?? null) : null;
  }
  if (direction === "previous") {
    const scrolledIntoActive = input.activeRowOffsetPx !== null && input.activeRowOffsetPx < -8;
    if (scrolledIntoActive) return queries[index] ?? null;
    return index > 0 ? (queries[index - 1] ?? null) : null;
  }
  const below = input.activeRowOffsetPx !== null && input.activeRowOffsetPx > 8;
  if (below) return queries[index] ?? null;
  return queries[index + 1] ?? null;
}

/** The latest row that offers Fork (the latest finished assistant turn), as the fork target. */
export function resolveLatestForkTarget(
  rows: readonly { rowId: number; entityId?: string; actions?: { canFork?: true } }[],
): { rowId: number; entityId: string } | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row?.actions?.canFork === true && row.entityId) {
      return { rowId: row.rowId, entityId: row.entityId };
    }
  }
  return null;
}
