// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Mention provider for open tabs in the paired user browser extension
// (specs/browser-extension-page-share.md). Asks the extension for tabs only when the `@` panel
// opens; never polls in the background and never reads page text until the user clicks "Include page text".

import { useEffect, useMemo, useState } from "react";
import type { UserBrowserTab } from "@orvlet/shared/browser-use/user-chrome";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import type { MentionItem } from "@/mentions/mentionTypes.js";
import { filterTabMentions, mentionContext } from "@/mentions/userBrowserMentions.js";

export function buildUserBrowserTabMentionItems(
  tabs: readonly UserBrowserTab[],
  query: string,
): MentionItem[] {
  if (tabs.length === 0) return [];
  const trimmed = query.trim();
  const normalizedQuery = /^(?:tab|browser|chrome)(?:\s+|:)(.*)$/iu.exec(trimmed)?.[1] ?? trimmed;
  const mentions = filterTabMentions([...tabs], normalizedQuery);
  return mentions.map((mention) => ({
    id: `browser-tab:${mention.tabId}`,
    category: "context",
    label: mention.label,
    displayLabel: mention.label,
    description: mention.url,
    value: `browser-tab:${mention.tabId}`,
    markdown: mentionContext(mention),
    keywords: ["tab", "browser", "chrome", mention.label, mention.url],
    data: {
      browserTab: mention,
    },
  }));
}

export function useUserBrowserTabsMentionProvider(
  query: string,
  enabled: boolean,
): { items: MentionItem[]; loading: boolean } {
  const platform = useOptionalPlatform();
  const listTabs = platform?.listUserBrowserTabs;
  const [tabs, setTabs] = useState<UserBrowserTab[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!enabled || !listTabs) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    listTabs()
      .then((next) => {
        if (!cancelled) setTabs(Array.isArray(next) ? next : []);
      })
      .catch(() => {
        // Extension not paired or optional tabs permission not granted: fail closed cleanly.
        if (!cancelled) setTabs([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, listTabs]);

  const items = useMemo(
    () => (enabled ? buildUserBrowserTabMentionItems(tabs, query) : []),
    [enabled, query, tabs],
  );

  return {
    items,
    loading: enabled && loading,
  };
}
