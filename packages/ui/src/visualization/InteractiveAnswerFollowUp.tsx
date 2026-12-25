import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { ReplyIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { logger } from "@/logger.js";
import { useHtmlWidgetScope } from "./HtmlWidgetBlock.js";
import { useAnswerInteractionState } from "./InteractiveAnswerState.js";
import type { AnswerComponent } from "./interactiveAnswer.js";
import {
  answerFollowUpDraft,
  answerFollowUpLabel,
  answerFollowUpReady,
  isFollowUpComponent,
} from "./interactiveAnswerFollowUpModel.js";

// Follow-up drafts from answer choices (specs/intelligent-answers.md, "Follow-up drafts from answer
// choices"). The card only asks: the conversation pane that owns the composer offers a target,
// checks the scope and the composer, and places the editable draft. Nothing here sends anything.

export type AnswerFollowUpOutcome =
  | "placed"
  | "draft-in-use"
  | "busy"
  | "other-conversation"
  | "unavailable";

/** The answer's assistant scope plus the draft. */
export interface AnswerFollowUpRequest {
  /** `workspaceIdentity?.trim() || workspacePath` of the answer. */
  workspaceKey: string;
  sessionId: string;
  /** The assistant row that holds the answer. */
  responseKey: string;
  componentId: string;
  text: string;
}

/** Offered by the conversation pane that owns the composer; elsewhere there is none and no button. */
export interface AnswerFollowUpTarget {
  prepare(request: AnswerFollowUpRequest): Promise<AnswerFollowUpOutcome>;
}

export const AnswerFollowUpTargetContext = createContext<AnswerFollowUpTarget | null>(null);

export const ANSWER_FOLLOW_UP_MESSAGES: Record<AnswerFollowUpOutcome, string> = {
  placed: "Draft ready in the message box. Review it, then send it yourself.",
  "draft-in-use": "The message box already has a draft. Send or clear it, then try again.",
  busy: "The message box is busy. Try again in a moment.",
  "other-conversation": "This answer belongs to another conversation.",
  unavailable: "The follow-up could not be placed. Try again.",
};
const STATUS_MS = 6_000;

export function AnswerFollowUpAction({
  component,
  stateKey,
}: {
  component: AnswerComponent;
  stateKey: string;
}) {
  const target = useContext(AnswerFollowUpTargetContext);
  const scope = useHtmlWidgetScope();
  const [state] = useAnswerInteractionState(stateKey);
  const hintId = useId();
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<AnswerFollowUpOutcome | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);
  const followUp = isFollowUpComponent(component) ? component : null;
  const responseKey = scope?.responseKey;
  const prepare = useCallback(async () => {
    if (!target || !scope || !responseKey || !followUp) return;
    // Built from what the card shows at the moment of the click.
    const text = answerFollowUpDraft(followUp, state);
    if (!text) return;
    setPending(true);
    let outcome: AnswerFollowUpOutcome;
    try {
      outcome = await target.prepare({
        workspaceKey: scope.workspaceKey,
        sessionId: scope.taskId,
        responseKey,
        componentId: followUp.id,
        text,
      });
    } catch (error) {
      // The draft may hold private choices; it is never logged.
      logger.warn("[interactive-answer] preparing a follow-up failed", { error: String(error) });
      outcome = "unavailable";
    }
    if (!mounted.current) return;
    setPending(false);
    clearTimeout(timer.current);
    setStatus(outcome);
    timer.current = setTimeout(() => setStatus(null), STATUS_MS);
  }, [followUp, responseKey, scope, state, target]);
  if (!target || !scope || !responseKey || !followUp) return null;
  const ready = answerFollowUpReady(followUp, state);
  const failed = status === "unavailable" || status === "other-conversation";
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3"
      data-answer-follow-up=""
    >
      <span id={hintId} className="text-ui-xs text-foreground-subtle">
        {ready
          ? "Opens an editable draft in the message box · nothing is sent until you send it"
          : followUp.type === "quiz"
            ? "Choose an answer first to ask about it"
            : "Enter a number within each field’s range to ask about these inputs"}
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <span
          role="status"
          data-answer-follow-up-status={status ?? ""}
          className={cn("text-ui-xs", failed ? "text-destructive" : "text-foreground-subtle")}
        >
          {status ? ANSWER_FOLLOW_UP_MESSAGES[status] : ""}
        </span>
        <Button
          type="button"
          variant="outline"
          size="xs"
          aria-describedby={hintId}
          aria-busy={pending}
          disabled={!ready || pending}
          onClick={() => void prepare()}
        >
          <ReplyIcon />
          {answerFollowUpLabel(followUp)}
        </Button>
      </div>
    </div>
  );
}
