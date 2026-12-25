// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Removable composer chip + hook for `@`-mentioned open browser tabs
// (specs/browser-extension-page-share.md). Attaches title + URL by default; fetches page text only
// when the user explicitly clicks "Include page text".

import { memo, useCallback, useEffect, useState } from "react";
import { FileTextIcon, GlobeIcon, XIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { withPageText, type UserBrowserTabMention } from "@/mentions/userBrowserMentions.js";

const MAX_BROWSER_TAB_MENTIONS = 6;

export function useBrowserTabMentions(options: {
  workspaceKey: string;
  sessionId: string | null;
}) {
  const platform = useOptionalPlatform();
  const [mentions, setMentions] = useState<UserBrowserTabMention[]>([]);
  const [loadingTabIds, setLoadingTabIds] = useState<Record<number, boolean>>({});
  const [errorByTabId, setErrorByTabId] = useState<Record<number, string>>({});

  useEffect(() => {
    setMentions([]);
    setLoadingTabIds({});
    setErrorByTabId({});
  }, [options.workspaceKey, options.sessionId]);

  const addBrowserTabMention = useCallback((mention: UserBrowserTabMention) => {
    setMentions((current) => {
      const filtered = current.filter((item) => item.tabId !== mention.tabId);
      return [...filtered, mention].slice(-MAX_BROWSER_TAB_MENTIONS);
    });
    setErrorByTabId((current) => {
      if (!(mention.tabId in current)) return current;
      const next = { ...current };
      delete next[mention.tabId];
      return next;
    });
  }, []);

  const removeBrowserTabMention = useCallback((tabId: number) => {
    setMentions((current) => current.filter((item) => item.tabId !== tabId));
    setErrorByTabId((current) => {
      if (!(tabId in current)) return current;
      const next = { ...current };
      delete next[tabId];
      return next;
    });
  }, []);

  const includeBrowserTabText = useCallback(
    async (tabId: number) => {
      if (!platform?.getUserBrowserTabText) {
        setErrorByTabId((current) => ({
          ...current,
          [tabId]: "Connect the Orvlet browser extension first.",
        }));
        return;
      }
      setLoadingTabIds((current) => ({ ...current, [tabId]: true }));
      setErrorByTabId((current) => {
        if (!(tabId in current)) return current;
        const next = { ...current };
        delete next[tabId];
        return next;
      });
      try {
        const page = await platform.getUserBrowserTabText(tabId);
        setMentions((current) =>
          current.map((item) => (item.tabId === tabId ? withPageText(item, page) : item)),
        );
      } catch (error) {
        const message =
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : "This page cannot be read.";
        setErrorByTabId((current) => ({ ...current, [tabId]: message }));
      } finally {
        setLoadingTabIds((current) => {
          const next = { ...current };
          delete next[tabId];
          return next;
        });
      }
    },
    [platform],
  );

  return {
    browserTabMentions: mentions,
    loadingBrowserTabIds: loadingTabIds,
    browserTabErrorById: errorByTabId,
    addBrowserTabMention,
    removeBrowserTabMention,
    includeBrowserTabText,
  };
}

export const BrowserTabMentionChip = memo(function BrowserTabMentionChip({
  mention,
  loading = false,
  error,
  onIncludePageText,
  onRemove,
  className,
}: {
  mention: UserBrowserTabMention;
  loading?: boolean;
  error?: string;
  onIncludePageText?: (tabId: number) => void;
  onRemove?: (tabId: number) => void;
  className?: string;
}) {
  const hasText = mention.text !== undefined;
  return (
    <div
      data-testid="browser-tab-mention-chip"
      data-tab-id={mention.tabId}
      data-has-page-text={hasText ? "true" : "false"}
      title={mention.url}
      className={cn(
        "inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-lg border border-border bg-surface-subtle px-2 py-1 text-ui-xs text-foreground",
        className,
      )}
    >
      <GlobeIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
      <span className="max-w-44 truncate font-medium">{mention.label}</span>
      {hasText ? (
        <span
          data-testid="browser-tab-text-included"
          className="inline-flex items-center gap-1 rounded bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle"
        >
          <FileTextIcon className="size-3 shrink-0" aria-hidden="true" />
          {mention.truncated ? "Page text (truncated)" : "Page text included"}
        </span>
      ) : onIncludePageText ? (
        <button
          type="button"
          disabled={loading}
          onClick={() => onIncludePageText(mention.tabId)}
          data-testid="browser-tab-include-text"
          className="inline-flex items-center gap-1 rounded border border-border bg-surface px-1.5 py-0.5 text-ui-xs font-medium text-foreground hover:bg-surface-hover disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <FileTextIcon className="size-3 shrink-0" aria-hidden="true" />
          {loading ? "Reading…" : "Include page text"}
        </button>
      ) : null}
      {error ? (
        <span role="alert" data-testid="browser-tab-text-error" className="text-ui-xs text-destructive">
          {error}
        </span>
      ) : null}
      {onRemove ? (
        <button
          type="button"
          onClick={() => onRemove(mention.tabId)}
          aria-label={`Remove browser tab ${mention.label}`}
          data-testid="browser-tab-mention-remove"
          className="ml-0.5 rounded p-0.5 text-foreground-subtle hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <XIcon className="size-3" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
});
