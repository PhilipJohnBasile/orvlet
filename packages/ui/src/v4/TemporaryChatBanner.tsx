/**
 * Shown at the top of a temporary chat and of its draft (specs/temporary-chat.md): says that nothing is
 * saved and offers Discard, which leaves the chat through the normal New Task path (with confirmation).
 */
import { Ghost } from "lucide-react";
import { TID_TEMPORARY_CHAT_BANNER, TID_TEMPORARY_CHAT_DISCARD } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export function TemporaryChatBanner({ onDiscard }: { onDiscard?: () => void }) {
  const { intl } = useOrvletIntl();
  return (
    <div
      data-testid={TID_TEMPORARY_CHAT_BANNER}
      role="note"
      className="mx-3 mt-2 flex items-center gap-2 rounded-xl border border-border bg-card px-3 py-2"
    >
      <span className="flex shrink-0 items-center gap-1 rounded-md bg-accent px-1.5 py-0.5 text-ui-xs font-medium text-foreground">
        <Ghost className="size-3.5" aria-hidden="true" />
        {intl.formatMessage({ id: "temporaryChat.badge" })}
      </span>
      <span className="min-w-0 flex-1 text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "temporaryChat.bannerText" })}
      </span>
      {onDiscard ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={TID_TEMPORARY_CHAT_DISCARD}
          onClick={onDiscard}
        >
          {intl.formatMessage({ id: "temporaryChat.discardEllipsis" })}
        </Button>
      ) : null}
    </div>
  );
}
