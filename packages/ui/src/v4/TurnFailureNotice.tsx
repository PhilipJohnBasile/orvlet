// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The notice a failed turn leaves in the transcript (specs/failed-turn-notice.md, ledger row 2165). It is
// part of the turn, so it is never folded into the worked history, and only the latest turn offers
// "Try again", which re-sends that turn's own prompt once through the normal edit-rerun path. The latest
// failed turn also offers "Continue" (one follow-up that keeps the work so far), so the recovery choice sits
// in one block and the composer's stopped-run banner stays hidden while this notice shows.
import { InfoIcon } from "lucide-react";
import { createContext, memo, useCallback, useContext, useRef, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { ConversationRowTarget, TurnFailure } from "@orvlet/shared/orvlet-protocol-v4";

export type TurnFailureKind = "usageLimit" | "authentication" | "contextTooLong" | "modelUnavailable" | "network";

// Code families, matched on the free-string error code the CLI recorded (an HTTP status, a provider code
// or an Orvlet fault code). Anything else shows the recorded message without a hint.
const TURN_FAILURE_KIND_PATTERNS: ReadonlyArray<readonly [TurnFailureKind, RegExp]> = [
  ["usageLimit", /^429$|rate.?limit|quota|usage.?limit|insufficient.?(?:quota|credit|balance)|billing/i],
  ["authentication", /^40[13]$|auth|unauthori[sz]ed|forbidden|api.?key|credential/i],
  ["contextTooLong", /context.?(?:length|window|too)|too.?long|token.?limit|max.?tokens|prompt.?too|^413$/i],
  ["modelUnavailable", /model.?(?:unavailable|not.?found|config.?missing|missing)|unknown.?model|^404$/i],
  ["network", /network|timeout|timed.?out|unreachable|econn|enotfound|socket|(?:^|[^a-z])sse|fetch.?failed|^50[234]$/i],
];

/** The hint family for a recorded failure code, or undefined for an unrecognized code. */
export function classifyTurnFailureCode(code: string): TurnFailureKind | undefined {
  for (const [kind, pattern] of TURN_FAILURE_KIND_PATTERNS) if (pattern.test(code)) return kind;
  return undefined;
}

/**
 * The Continue action of the latest failed turn, provided by the session pane (it owns the dispatch). Absent
 * (or `available: false`): the notice offers Try again alone.
 */
export interface TurnFailureContinueAction {
  available: boolean;
  busy: boolean;
  onContinue: () => void;
}
export const TurnFailureContinueContext = createContext<TurnFailureContinueAction | null>(null);

export interface TurnFailureNoticeProps {
  /** The user input row of the failed turn; Try again re-sends its prompt. Absent: no button. */
  promptTarget?: ConversationRowTarget;
  /** The prompt of the failed turn as the user wrote it. */
  promptText?: string;
  /** Only the latest turn can be retried; an older failure shows the notice alone. */
  canRetry: boolean;
  onRetry?: (target: ConversationRowTarget, promptText: string) => Promise<unknown> | unknown;
  /** The recorded reason (turn header `failure`); absent on older transcripts, which keep the generic sentence. */
  failure?: TurnFailure;
}

function TurnFailureNoticeImpl({ promptTarget, promptText, canRetry, onRetry, failure }: TurnFailureNoticeProps) {
  const { intl } = useOrvletIntl();
  const [sent, setSent] = useState(false);
  const sentRef = useRef(false);
  const retry = useCallback(() => {
    if (!promptTarget || promptText === undefined || !onRetry || sentRef.current) return;
    // Exactly once: the button stays disabled after the first press (the ref also covers two clicks in one tick).
    sentRef.current = true;
    setSent(true);
    void Promise.resolve(onRetry(promptTarget, promptText)).catch(() => {
      sentRef.current = false;
      setSent(false);
    });
  }, [onRetry, promptTarget, promptText]);
  const failureKind = failure ? classifyTurnFailureCode(failure.code) : undefined;
  const failureHint = failureKind ? intl.formatMessage({ id: `chat.turnFailed.reason.${failureKind}` }) : undefined;
  const failureMessage = failure?.message.trim() ?? "";
  const reasonLine =
    failureHint && failureMessage
      ? intl.formatMessage({ id: "chat.turnFailed.reasonWithMessage" }, { hint: failureHint, message: failureMessage })
      : (failureHint ?? (failureMessage || undefined));
  const continueAction = useContext(TurnFailureContinueContext);
  const showButton = canRetry && promptTarget !== undefined && promptText !== undefined && onRetry !== undefined;
  // Continue belongs to the latest turn only, like Try again.
  const showContinue = canRetry && continueAction !== null && continueAction.available;
  // One line says what each offered action means; Try again alone keeps the original single-button notice.
  const choicesHintId = showContinue ? (showButton ? "chat.turnFailed.choicesHint" : "chat.turnFailed.continueHint") : undefined;
  return (
    <div
      role="status"
      data-testid="turn-failure-notice"
      className="flex w-full items-start gap-2 rounded-lg border border-border bg-surface-subtle px-3 py-2 text-ui-sm text-foreground-subtle"
    >
      <InfoIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span>{intl.formatMessage({ id: "chat.turnFailed.notice" })}</span>
        {reasonLine ? (
          <span data-testid="turn-failure-reason" className="break-words text-ui-xs text-foreground-subtle">
            {reasonLine}
          </span>
        ) : null}
        {choicesHintId ? (
          <span data-testid="turn-failure-choices" className="text-ui-xs text-foreground-subtle">
            {intl.formatMessage({ id: choicesHintId })}
          </span>
        ) : null}
      </span>
      {showButton || showContinue ? (
        <span className="flex shrink-0 items-center gap-1.5">
          {showButton ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={sent}
              onClick={retry}
              title={intl.formatMessage({ id: "chat.turnFailed.retryTitle" })}
              data-testid="turn-failure-retry"
            >
              {intl.formatMessage({ id: sent ? "chat.turnFailed.retrying" : "chat.turnFailed.retry" })}
            </Button>
          ) : null}
          {showContinue && continueAction ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={continueAction.busy || sent}
              onClick={continueAction.onContinue}
              title={intl.formatMessage({ id: "chat.turnFailed.continueTitle" })}
              data-testid="turn-failure-continue"
            >
              {intl.formatMessage({ id: "chat.turnFailed.continue" })}
            </Button>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

export const TurnFailureNotice = memo(TurnFailureNoticeImpl);
