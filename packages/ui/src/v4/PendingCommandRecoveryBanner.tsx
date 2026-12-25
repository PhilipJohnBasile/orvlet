import { memo } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { PendingCommandEntry } from "@/v4/pendingCommandRegistry.js";

interface PendingCommandRecoveryBannerProps {
  entry: PendingCommandEntry;
  onResend?: () => void;
  onDismiss: () => void;
}

/** The explicitly confirmed restart/abandon startNow input provides only the user's explicit decision; the component itself is not reinstalled automatically. */
export const PendingCommandRecoveryBanner = memo(function PendingCommandRecoveryBanner({
  entry,
  onResend,
  onDismiss,
}: PendingCommandRecoveryBannerProps) {
  const { intl } = useOrvletIntl();
  const hasReplayPayload = entry.replay.kind === "input";
  const neverStarted = entry.recovery === "neverStarted";
  const message = neverStarted
    ? "This message was accepted but its run never started. Retry it once, or dismiss it."
    : intl.formatMessage({ id: "chat.pendingCommand.discarded" });
  // Cause: the recovery message used the old solid warning yellow, the same as ordinary errors in the bottom dock
  // This created the wrong visual hierarchy. Here we replicate ChatErrorBanner's assumed surface/border/foreground.
  return (
    <div
      role="status"
      className="mb-3 flex w-full shrink-0 flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-ui-base text-foreground backdrop-blur-md"
    >
      <p className="min-w-0 flex-1">{message}</p>
      {hasReplayPayload && onResend ? (
        <button
          type="button"
          className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-primary-foreground hover:bg-primary/80"
          onClick={onResend}
        >
          {neverStarted ? "Retry once" : intl.formatMessage({ id: "chat.pendingCommand.resend" })}
        </button>
      ) : null}
      <button
        type="button"
        className="shrink-0 rounded-md px-2 py-1 text-foreground-subtle hover:bg-hover"
        onClick={onDismiss}
      >
        {intl.formatMessage({ id: "chat.pendingCommand.dismiss" })}
      </button>
    </div>
  );
});
