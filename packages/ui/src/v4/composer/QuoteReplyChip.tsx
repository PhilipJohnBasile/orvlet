// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Inset quote card rendered in the composer tray and sent user messages for Hover Reply
// (specs/composer-and-thread-ergonomics.md).

import { memo } from "react";
import { CornerDownRightIcon, XIcon } from "lucide-react";
import type { QuoteReplyAttachment } from "@/lib/quoteReplyContext.js";
import { cn } from "@/components/lib/utils.js";

export const QuoteReplyChip = memo(function QuoteReplyChip({
  quote,
  onRemove,
  className,
}: {
  quote: QuoteReplyAttachment;
  onRemove?: (id: string) => void;
  className?: string;
}) {
  return (
    <div
      data-testid="quote-reply-chip"
      data-source-row-id={quote.sourceRowId !== undefined ? String(quote.sourceRowId) : undefined}
      className={cn(
        "flex w-full max-w-full items-start gap-2 rounded-lg border border-border border-l-2 border-l-primary bg-surface-subtle px-2.5 py-1.5 text-ui-xs text-foreground",
        className,
      )}
    >
      <CornerDownRightIcon className="mt-0.5 size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="font-medium text-foreground-subtle">
          Replying to {quote.authorLabel}
        </div>
        <p className="line-clamp-2 whitespace-pre-wrap break-words text-foreground">
          {quote.excerpt}
        </p>
      </div>
      {onRemove ? (
        <button
          type="button"
          onClick={() => onRemove(quote.id)}
          aria-label="Remove quoted reply"
          data-testid="quote-reply-remove"
          className="shrink-0 rounded p-0.5 text-foreground-subtle hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
});
