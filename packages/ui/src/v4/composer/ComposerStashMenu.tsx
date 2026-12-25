// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3137: the menu of stashed drafts, shown when the stash key is pressed in an empty composer and
// more than one draft (or an expired attachment) is waiting.
import { isStashAttachmentExpired, stashPreview } from "@/v4/composer/promptStashStore.js";
import type { ComposerStashState } from "@/v4/composer/useComposerV508.js";

function ago(savedAt: number): string {
  const minutes = Math.max(0, Math.round((Date.now() - savedAt) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
}

export function ComposerStashMenu({ stash }: { stash: ComposerStashState }) {
  if (!stash.menuOpen) return null;
  return (
    <div
      role="dialog"
      aria-label="Stashed drafts"
      data-testid="composer-stash-menu"
      className="mx-3 mb-1 rounded-md border border-border bg-card px-2 py-2 text-ui-sm text-foreground shadow-sm"
      onKeyDown={(event) => {
        if (event.key === "Escape") stash.close();
      }}
    >
      <div className="mb-1 flex items-center justify-between px-1">
        <span className="font-medium">Stashed drafts</span>
        <button type="button" className="text-foreground-subtle hover:text-foreground" onClick={stash.close} data-testid="composer-stash-close">
          Close
        </button>
      </div>
      <ul className="flex flex-col gap-1">
        {stash.entries.map((entry) => (
          <li key={entry.id} data-testid="composer-stash-entry" className="rounded border border-border px-2 py-1">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate" data-testid="composer-stash-preview">
                {stashPreview(entry)}
              </span>
              <span className="text-foreground-subtle">{ago(entry.savedAt)}</span>
              <button type="button" className="rounded px-2 py-0.5 hover:bg-surface-hover" data-testid="composer-stash-restore" onClick={() => stash.restore(entry.id)}>
                Restore
              </button>
              <button type="button" className="rounded px-2 py-0.5 hover:bg-surface-hover" data-testid="composer-stash-discard" onClick={() => stash.discard(entry.id)}>
                Discard
              </button>
            </div>
            {entry.attachments.map((item) => (
              <div key={item.localPath} className="flex items-center gap-2 pl-2 text-foreground-subtle" data-testid="composer-stash-attachment">
                <span className="min-w-0 flex-1 truncate">{item.filename}</span>
                {isStashAttachmentExpired(item) ? (
                  <button type="button" className="rounded px-2 py-0.5 text-foreground hover:bg-surface-hover" data-testid="composer-stash-attach-again" onClick={stash.attachAgain}>
                    Attach again
                  </button>
                ) : (
                  <span>kept</span>
                )}
              </div>
            ))}
          </li>
        ))}
      </ul>
    </div>
  );
}
