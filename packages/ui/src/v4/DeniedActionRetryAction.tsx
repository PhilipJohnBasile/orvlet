// One fresh retry of a tool call the user denied (specs/denied-action-retry.md): "Retry once" on
// the denied row, an inline confirmation naming the action, and "Retried once" after it was used.
import { useState } from "react";
import { RotateCcwIcon } from "lucide-react";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { describePermissionRequest, formatPermissionSummary } from "@/lib/permissionPresentation.js";
import { logger } from "@/logger.js";

export type RetryDeniedToolCallHandler = (
  target: { rowId: number; entityId: string },
  actionDigest: string,
) => Promise<boolean>;

export const DENIED_ACTION_RETRY_EXPLANATION =
  "Orvlet runs exactly this action one more time. Rules, Plan mode and special approvals still apply.";
export const DENIED_ACTION_RETRY_UNAVAILABLE = "This retry is no longer available.";

export function DeniedActionRetryAction({
  row,
  onRetry,
}: {
  row: ToolCallRow;
  onRetry: RetryDeniedToolCallHandler | undefined;
}) {
  const { intl } = useOrvletIntl();
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const denied = row.userDenied;
  if (!denied) return null;
  if (denied.retriedAs) {
    return (
      <p className="mt-1 text-ui-sm text-foreground-subtle" data-testid="denied-action-retried">
        Denied · Retried once
      </p>
    );
  }
  const digest = denied.retryActionDigest;
  if (!digest || !onRetry) return null;
  if (unavailable) {
    return (
      <p className="mt-1 text-ui-sm text-foreground-subtle" data-testid="denied-action-retry-unavailable">
        Denied · {DENIED_ACTION_RETRY_UNAVAILABLE}
      </p>
    );
  }
  if (!confirming) {
    return (
      <div className="mt-1 flex items-center gap-2 text-ui-sm text-foreground-subtle">
        <span>Denied</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="denied-action-retry"
          onClick={() => setConfirming(true)}
        >
          <RotateCcwIcon data-icon="inline-start" />
          Retry once
        </Button>
      </div>
    );
  }
  const summary = formatPermissionSummary(
    describePermissionRequest({ toolName: row.toolName, input: row.input }),
    intl.formatMessage,
  );
  const send = async () => {
    setSending(true);
    let ok = false;
    try {
      ok = await onRetry({ rowId: row.rowId, entityId: row.toolCallId }, digest);
    } catch (error) {
      logger.warn("Denied action retry failed", { error: error instanceof Error ? error.message : String(error) });
    }
    setSending(false);
    setConfirming(false);
    if (!ok) setUnavailable(true);
  };
  return (
    <div
      className="mt-1 flex flex-col gap-2 rounded-lg border border-border bg-background-alt px-3 py-2 text-ui-base text-foreground"
      data-testid="denied-action-retry-confirm"
      role="group"
      aria-label="Retry this denied action once"
    >
      <p className="font-medium">Run this again: {summary}</p>
      <p className="text-foreground-subtle">{DENIED_ACTION_RETRY_EXPLANATION}</p>
      <div className="flex gap-2">
        <Button type="button" size="sm" disabled={sending} data-testid="denied-action-retry-send" onClick={() => void send()}>
          Retry once
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={sending} onClick={() => setConfirming(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
