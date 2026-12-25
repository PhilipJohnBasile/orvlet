// The non-blocking notice for attachments macOS privacy protection refuses
// (specs/attachment-privacy-blocks.md). It never requests a permission; the button opens System
// Settings only when the user presses it.
import { ShieldAlertIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import type { AttachmentPrivacyNotice as Notice } from "@/v4/composer/useComposerAttachments.js";

export function AttachmentPrivacyNotice({
  notice,
  onDismiss,
}: {
  notice: Notice | null;
  onDismiss: () => void;
}) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  if (!notice) return null;
  const locations = new Intl.ListFormat("en", { style: "long", type: "conjunction" }).format(
    notice.locations,
  );
  return (
    <div
      className="flex items-start gap-2 p-3 text-ui-base text-warning"
      data-testid="attachment-privacy-notice"
      role="status"
    >
      <ShieldAlertIcon className="mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="font-medium">
          {intl.formatMessage({ id: "chat.attachments.privacyBlocked.title" }, { locations })}
        </span>
        <span className="text-foreground-subtle">
          {intl.formatMessage({ id: "chat.attachments.privacyBlocked.body" })}
        </span>
        {platform?.openPrivacyAndSecuritySettings ? (
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="attachment-privacy-open-settings"
              onClick={() => {
                void platform.openPrivacyAndSecuritySettings?.().catch((error: unknown) => {
                  logger.warn("[attachment-privacy] Could not open System Settings", error);
                });
              }}
            >
              {intl.formatMessage({ id: "chat.attachments.privacyBlocked.openSettings" })}
            </Button>
          </div>
        ) : null}
      </div>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        aria-label={intl.formatMessage({ id: "chat.attachments.privacyBlocked.dismiss" })}
        onClick={onDismiss}
      >
        <XIcon />
      </Button>
    </div>
  );
}
