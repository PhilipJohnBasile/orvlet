// Link preview cards under a finished assistant message (specs/link-previews.md). Off by default:
// nothing is requested unless the setting allows it, and Main enforces the same policy. The card is
// text plus a data: image, so rendering it never contacts the site.
import { memo } from "react";
import type { LinkPreviewCard } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { hasLinkPreviewProvenance } from "./link-preview-provenance.js";
import { useLinkPreviewCards } from "./useLinkPreviewCards.js";

function PreviewCard({ card, onOpen }: { card: LinkPreviewCard; onOpen?: (url: string) => void }) {
  return (
    <button
      type="button"
      className="flex w-full max-w-[560px] items-stretch gap-3 overflow-hidden rounded-lg border border-card-border bg-card text-left transition-colors hover:bg-surface-hover"
      onClick={() => onOpen?.(card.url)}
      title={card.finalUrl}
    >
      <div className="min-w-0 flex-1 px-3 py-2">
        <div className="truncate text-ui-sm text-foreground-subtle">
          {card.siteName ?? card.host}
        </div>
        {card.title ? (
          <div className="line-clamp-2 text-ui-base font-medium text-foreground">{card.title}</div>
        ) : null}
        {card.description ? (
          <div className="mt-0.5 line-clamp-2 text-ui-sm text-foreground-subtle">
            {card.description}
          </div>
        ) : null}
      </div>
      {card.image?.startsWith("data:image/") ? (
        <img
          src={card.image}
          alt=""
          className="h-auto max-h-24 w-28 shrink-0 object-cover"
          draggable={false}
          referrerPolicy="no-referrer"
        />
      ) : null}
    </button>
  );
}

export const LinkPreviewCards = memo(function LinkPreviewCards({
  text,
  streaming,
  conversationId,
  onOpenUrl,
}: {
  text: string;
  streaming: boolean;
  /** Previews only addresses with provenance in this conversation (link-preview-provenance.ts). */
  conversationId?: string;
  onOpenUrl?: (url: string) => void;
}) {
  const platform = useOptionalPlatform();
  const { settings } = useSettings();
  const mode = settings?.linkPreviewMode ?? "off";
  const allowedDomains = settings?.linkPreviewAllowedDomains;
  const cards = useLinkPreviewCards(
    text,
    streaming,
    { mode, allowedDomains: allowedDomains ?? [] },
    platform?.fetchLinkPreview,
    (url) => hasLinkPreviewProvenance(conversationId, url),
  );

  if (cards.length === 0) return null;
  return (
    <div className="mt-2 flex flex-col gap-2" data-testid="link-preview-cards">
      {cards.map((card) => (
        <PreviewCard key={card.url} card={card} onOpen={onOpenUrl} />
      ))}
    </div>
  );
});
