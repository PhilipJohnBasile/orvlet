// Pin as chapter / Unpin chapter in a message's action bar (specs/session-chapters.md).
import { useState } from "react";
import { BookmarkIcon, BookmarkCheckIcon } from "lucide-react";
import { MessageAction } from "@/components/ai-elements/message.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { announce } from "@/lib/liveAnnouncer.js";
import { logger } from "@/logger.js";
import { useSessionAnnotations } from "@/v4/SessionAnnotationsContext.js";
import { chapterRowKey, pinnedChapterTitle } from "@/v4/sessionChapters.js";

export function PinChapterAction({
  rowId,
  entityId,
  text,
}: {
  rowId: number;
  entityId?: string;
  text: string;
}) {
  const { intl } = useOrvletIntl();
  const context = useSessionAnnotations();
  const [pending, setPending] = useState(false);
  if (!context || !text.trim()) return null;
  const rowKey = chapterRowKey({ rowId, entityId });
  const pinned = context.annotations.chapterPins.some((pin) => pin.rowKey === rowKey);
  const label = intl.formatMessage({
    id: pinned ? "sessionChapters.unpin" : "sessionChapters.pin",
  });
  const toggle = () => {
    if (pending) return;
    setPending(true);
    const title = pinnedChapterTitle(text);
    context.annotations
      .setChapterPin(rowKey, pinned ? null : title)
      .then(() => {
        announce(
          intl.formatMessage(
            { id: pinned ? "sessionChapters.unpinned" : "sessionChapters.pinned" },
            { title },
          ),
          "polite",
        );
      })
      .catch((error: unknown) => {
        logger.warn("[session-chapters] pin change failed", error);
        toast(
          intl.formatMessage(
            { id: "sessionChapters.pinFailed" },
            { message: error instanceof Error ? error.message : String(error) },
          ),
          { variant: "warning" },
        );
      })
      .finally(() => setPending(false));
  };
  return (
    <MessageAction
      aria-pressed={pinned}
      aria-busy={pending || undefined}
      label={label}
      tooltip={label}
      data-testid={`v4-pin-chapter-${rowId}`}
      disabled={pending}
      onClick={toggle}
    >
      {pinned ? (
        <BookmarkCheckIcon className="size-3.5" aria-hidden="true" />
      ) : (
        <BookmarkIcon className="size-3.5" aria-hidden="true" />
      )}
    </MessageAction>
  );
}
