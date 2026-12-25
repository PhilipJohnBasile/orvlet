// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Removable composer chip for an attached `@side-chat` reference
// (specs/composer-and-thread-ergonomics.md).

import { memo } from "react";
import { MessageSquareQuoteIcon, XIcon } from "lucide-react";
import type { SideChatReferenceAttachment } from "@/lib/sideChatReference.js";
import { cn } from "@/components/lib/utils.js";

export const SideChatReferenceChip = memo(function SideChatReferenceChip({
  reference,
  onRemove,
  className,
}: {
  reference: SideChatReferenceAttachment;
  onRemove?: (id: string) => void;
  className?: string;
}) {
  return (
    <div
      data-testid="side-chat-reference-chip"
      data-child-session-id={reference.childSessionId}
      title={reference.summary}
      className={cn(
        "inline-flex max-w-xs items-center gap-1.5 rounded-lg border border-border bg-surface-subtle px-2 py-1 text-ui-xs text-foreground",
        className,
      )}
    >
      <MessageSquareQuoteIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
      <span className="truncate font-medium">@{reference.title}</span>
      {onRemove ? (
        <button
          type="button"
          onClick={() => onRemove(reference.id)}
          aria-label={`Remove side chat reference ${reference.title}`}
          data-testid="side-chat-reference-remove"
          className="ml-0.5 rounded p-0.5 text-foreground-subtle hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <XIcon className="size-3" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
});
