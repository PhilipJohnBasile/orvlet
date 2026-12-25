import type { SelectedTextAiActionCompletion } from "@orvlet/shared/selected-text-ai-actions";

interface PendingCompletion {
  ownerWebContentsId: number;
  /** `replaceRefused`: the renderer chose Replace, but the request is no longer current. */
  finish: (result: string | null, replaceRefused?: boolean) => void;
  isCurrent: () => boolean;
}

export interface SelectedTextAiActionCompletionRouter {
  /** Reserve one request for exactly one live Host-owning renderer. */
  register(
    requestId: string,
    ownerWebContentsId: number,
    finish: (result: string | null, replaceRefused?: boolean) => void,
    isCurrent?: () => boolean,
  ): (() => void) | null;
  /** Complete only when the same live Host-owning renderer returns the matching request ID. */
  complete(senderWebContentsId: number, completion: SelectedTextAiActionCompletion): boolean;
}

/** Correlate transient Services responses without allowing one window to answer another's request. */
export function createSelectedTextAiActionCompletionRouter(
  isHostOwner: (webContentsId: number) => boolean,
): SelectedTextAiActionCompletionRouter {
  const pending = new Map<string, PendingCompletion>();

  return {
    register(requestId, ownerWebContentsId, finish, isCurrent = () => true) {
      if (
        !requestId.trim() ||
        !Number.isSafeInteger(ownerWebContentsId) ||
        ownerWebContentsId <= 0 ||
        !isHostOwner(ownerWebContentsId) ||
        pending.has(requestId)
      ) {
        return null;
      }

      const entry = { ownerWebContentsId, finish, isCurrent };
      pending.set(requestId, entry);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (pending.get(requestId) === entry) pending.delete(requestId);
      };
    },

    complete(senderWebContentsId, completion) {
      if (!isHostOwner(senderWebContentsId)) return false;
      const entry = pending.get(completion.requestId);
      if (!entry || entry.ownerWebContentsId !== senderWebContentsId) return false;
      pending.delete(completion.requestId);
      if (!entry.isCurrent()) {
        entry.finish(null, completion.result !== null);
        return false;
      }
      entry.finish(completion.result);
      return true;
    },
  };
}
