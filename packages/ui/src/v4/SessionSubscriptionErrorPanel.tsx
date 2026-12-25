import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useIssueReporter } from "@/hooks/useIssueReporter.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { TID_V4_RETRY_SUBSCRIBE, classifyRestoreError } from "@orvlet/shared";
import { useCallback, type ReactNode } from "react";
import { autoReconnectMessage, type AutoReconnectState } from "@/v4/autoReconnect.js";

interface SessionSubscriptionErrorPanelProps {
  error: string;
  sessionId: string;
  workspacePath: string;
  onReconnect: () => void;
  /** Shown above the error, for example the agent start-blocked banner with Try again. */
  notice?: ReactNode;
  /** Automatic reconnect progress (specs/session-auto-reconnect.md, row 2555). */
  autoReconnect?: AutoReconnectState;
}

export function SessionSubscriptionErrorPanel({
  error,
  sessionId,
  workspacePath,
  onReconnect,
  notice,
  autoReconnect,
}: SessionSubscriptionErrorPanelProps) {
  const { intl } = useOrvletIntl();
  const openIssue = useIssueReporter();
  const handleOpenFeedback = useCallback(async () => {
    openIssue();
    toast(intl.formatMessage({ id: "chat.error.feedbackOpened" }));
  }, [error, intl, openIssue, sessionId, workspacePath]);

  // Route restore (specs/route-restore.md): only the host's own not-found answer says the task is gone;
  // a timeout or disconnect keeps the task link and waits for Reconnect.
  const read = classifyRestoreError(error);
  const restoreNote =
    read.status === "absent"
      ? "The host confirmed this task no longer exists. The workspace is open instead."
      : "The task could not be read right now. Its link is kept and is retried when the host reconnects; Reconnect tries now.";
  const reconnectMessage = autoReconnect ? autoReconnectMessage(autoReconnect) : null;
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-ui-base">
      {notice ? <div className="w-full max-w-2xl">{notice}</div> : null}
      {reconnectMessage ? (
        <p
          role="status"
          aria-live="polite"
          data-testid="session-auto-reconnect"
          data-reconnect-phase={autoReconnect?.phase ?? "idle"}
          data-reconnect-attempt={autoReconnect?.attempt ?? 0}
          className="max-w-full text-center text-foreground"
        >
          {reconnectMessage}
        </p>
      ) : null}
      <p className="max-w-full break-words text-center font-mono text-destructive">{error}</p>
      <p className="max-w-full text-center text-foreground-subtle" data-testid="session-restore-note" data-restore-state={read.status === "absent" ? "gone" : "kept"}>
        {restoreNote}
      </p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button type="button" variant="outline" onClick={handleOpenFeedback}>
          {intl.formatMessage({ id: "chat.error.feedback" })}
        </Button>
        <Button type="button" data-testid={TID_V4_RETRY_SUBSCRIBE} onClick={onReconnect}>
          {intl.formatMessage({ id: "workspaceSidebar.reconnect" })}
        </Button>
      </div>
    </div>
  );
}
