// Banner for failed composer attachments: Retry all / Send without files
// (specs/conversation-actions.md "Failed attachments").
import { TriangleAlertIcon } from "lucide-react";
import { memo } from "react";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { FailedAttachmentActions } from "@/v4/composer/failedAttachments.js";

export const FailedAttachmentsBanner = memo(function FailedAttachmentsBanner({
  actions,
  sendDisabled,
  onRetryAll,
  onSendWithoutFailed,
}: {
  actions: FailedAttachmentActions;
  sendDisabled: boolean;
  onRetryAll: () => void;
  onSendWithoutFailed: () => void;
}) {
  const { intl } = useOrvletIntl();
  const count = actions.failedIds.length;
  if (count === 0) return null;
  return (
    <div
      role="alert"
      data-testid="v4-failed-attachments-banner"
      className="flex flex-wrap items-center gap-2 px-3 pb-2 text-ui-sm text-warning"
    >
      <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">
        {intl.formatMessage(
          {
            id:
              count === 1
                ? "chat.attachments.failedBanner.one"
                : "chat.attachments.failedBanner.other",
          },
          { count: String(count), name: actions.failedNames[0] ?? "" },
        )}
      </span>
      <Button type="button" variant="ghost" size="sm" className="h-7" onClick={onRetryAll}>
        {intl.formatMessage({ id: "chat.attachments.failedBanner.retryAll" })}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7"
        disabled={sendDisabled || !actions.canSendWithoutFailed}
        data-testid="v4-send-without-failed-attachments"
        onClick={onSendWithoutFailed}
      >
        {intl.formatMessage({ id: "chat.attachments.failedBanner.sendWithout" })}
      </Button>
    </div>
  );
});
