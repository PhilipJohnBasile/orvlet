import type { UserBrowserPage, UserBrowserShare, UserBrowserTab } from "@orvlet/shared/browser-use/user-chrome";

/** Pure model for open-tab mentions and browser shares (specs/browser-extension-page-share.md). */
export interface UserBrowserTabMention {
  label: string;
  url: string;
  tabId: number;
  /** Set only after the user chose "Include page text". */
  text?: string;
  truncated?: boolean;
}

export function tabMention(tab: UserBrowserTab): UserBrowserTabMention {
  const label = tab.title.trim() || hostOf(tab.url);
  return { label, url: tab.url, tabId: tab.tabId };
}

export function filterTabMentions(tabs: UserBrowserTab[], query: string): UserBrowserTabMention[] {
  const needle = query.trim().toLowerCase();
  return tabs
    .filter((tab) => !needle || `${tab.title} ${tab.url}`.toLowerCase().includes(needle))
    .map(tabMention);
}

export function withPageText(mention: UserBrowserTabMention, page: UserBrowserPage): UserBrowserTabMention {
  return {
    ...mention,
    ...(page.text !== undefined ? { text: page.text } : {}),
    ...(page.truncated ? { truncated: true } : {}),
  };
}

export function mentionContext(mention: UserBrowserTabMention): string {
  const lines = [`Browser tab: ${mention.label}`, mention.url];
  if (mention.text) {
    lines.push("", mention.text);
    if (mention.truncated) lines.push("", "[Page text truncated.]");
  }
  return lines.join("\n");
}

/** Draft prompt for the side chat. The user still sends it. */
export function shareDraft(share: UserBrowserShare): string {
  const head = `${share.page.title || hostOf(share.page.url)}\n${share.page.url}`;
  const text = share.page.text?.trim();
  if (share.kind === "selection") return `${head}\n\n> ${(text ?? "").split("\n").join("\n> ")}\n\n`;
  return text
    ? `Ask about this page: ${head}\n\n> ${text.split("\n").join("\n> ")}\n\n`
    : `Ask about this page: ${head}\n\n`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
