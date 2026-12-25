// Follow-up drafts from interactive answers (specs/intelligent-answers.md, "Follow-up drafts from
// answer choices"). The conversation pane owns the composer, so it alone decides whether an answer's
// draft may be placed: the request must carry this pane's workspace key and session, the composer
// must be empty and idle, and the draft goes through the existing composer restore request. The
// composer checks the scope again and applies it as editable text; nothing is ever submitted here.
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import type { ComposerRestoreRequest } from "@/v4/ConversationComposer.js";
import type {
  AnswerFollowUpOutcome,
  AnswerFollowUpRequest,
  AnswerFollowUpTarget,
} from "@/visualization/InteractiveAnswerFollowUp.js";

/** How long a placed draft may wait for the composer before it is withdrawn. */
export const ANSWER_FOLLOW_UP_PLACE_TIMEOUT_MS = 3_000;

/** The restore request a follow-up becomes: editable text only, with no attachments, settings or submit option. */
export function answerFollowUpRestoreRequest(
  requestId: number,
  request: Pick<AnswerFollowUpRequest, "sessionId" | "workspaceKey" | "text">,
): ComposerRestoreRequest {
  return {
    requestId,
    sessionId: request.sessionId,
    workspaceKey: request.workspaceKey,
    inputKind: "sendText",
    text: request.text,
    attachments: [],
  };
}

interface PendingFollowUp {
  requestId: number;
  resolve: (outcome: AnswerFollowUpOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface AnswerFollowUpTargetOptions {
  /** False where the pane has no composer (read-only views). */
  enabled: boolean;
  sessionId: string | null;
  /** `workspaceIdentity?.trim() || workspacePath` of this pane. */
  workspaceKey: string;
  /** What the composer last reported: any draft content, and whether it is submitting. */
  composerState: { readonly current: { hasContent: boolean; busy: boolean } };
  /** Connecting, rebuilding, a queued prompt being edited back, or another restore pending. */
  blocked: { readonly current: boolean };
  /** The pane's restore request id sequence, shared with its other restore requests. */
  requestIds: MutableRefObject<number>;
  setRestoreRequest: Dispatch<SetStateAction<ComposerRestoreRequest | null>>;
  placeTimeoutMs?: number;
}

export function useAnswerFollowUpTarget({
  enabled,
  sessionId,
  workspaceKey,
  composerState,
  blocked,
  requestIds,
  setRestoreRequest,
  placeTimeoutMs = ANSWER_FOLLOW_UP_PLACE_TIMEOUT_MS,
}: AnswerFollowUpTargetOptions): {
  target: AnswerFollowUpTarget | null;
  /** Called by the pane when the composer applied a restore request. */
  applied: (requestId: number) => void;
} {
  const pending = useRef<PendingFollowUp | null>(null);
  const finish = useCallback(
    (outcome: AnswerFollowUpOutcome, withdraw: boolean) => {
      const current = pending.current;
      if (!current) return;
      pending.current = null;
      clearTimeout(current.timer);
      // Only this follow-up's own request is removed; a newer restore request is left alone.
      if (withdraw)
        setRestoreRequest((request) => (request?.requestId === current.requestId ? null : request));
      current.resolve(outcome);
    },
    [setRestoreRequest],
  );
  const target = useMemo<AnswerFollowUpTarget | null>(() => {
    if (!enabled || !sessionId) return null;
    return {
      prepare: (request) => {
        if (request.sessionId !== sessionId || request.workspaceKey !== workspaceKey)
          return Promise.resolve("other-conversation");
        if (!request.text.trim()) return Promise.resolve("unavailable");
        if (pending.current || blocked.current || composerState.current.busy)
          return Promise.resolve("busy");
        if (composerState.current.hasContent) return Promise.resolve("draft-in-use");
        const restore = answerFollowUpRestoreRequest(requestIds.current++, request);
        return new Promise<AnswerFollowUpOutcome>((resolve) => {
          pending.current = {
            requestId: restore.requestId,
            resolve,
            timer: setTimeout(() => finish("unavailable", true), placeTimeoutMs),
          };
          setRestoreRequest(restore);
        });
      },
    };
  }, [
    blocked,
    composerState,
    enabled,
    finish,
    placeTimeoutMs,
    requestIds,
    sessionId,
    setRestoreRequest,
    workspaceKey,
  ]);
  // A request the composer has not applied is withdrawn when the pane changes conversation or closes.
  useEffect(() => () => finish("unavailable", true), [enabled, finish, sessionId, workspaceKey]);
  const applied = useCallback(
    (requestId: number) => {
      if (pending.current?.requestId === requestId) finish("placed", false);
    },
    [finish],
  );
  return { target, applied };
}
