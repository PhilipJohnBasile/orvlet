/**
 * Clickable `terminal://<id>` links from the chat to a terminal tab (row 2839, specs/interactive-terminals.md,
 * "Links to terminals"). The id is the one UserTerminalRead reports. Pure helpers plus the request event; the
 * window that owns the terminal listens (useAppPanels) and focuses the tab.
 */
export const OPEN_TERMINAL_LINK_EVENT = "orvlet:open-terminal-link";
const TERMINAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

export interface OpenTerminalLinkDetail {
  terminalId: string;
}

/** The terminal id of a `terminal://<id>` link, or null for any other text. */
export function parseTerminalLink(href: string): string | null {
  const trimmed = href.trim();
  if (!trimmed.toLowerCase().startsWith("terminal://")) return null;
  let id: string;
  try {
    id = decodeURIComponent(trimmed.slice("terminal://".length).replace(/\/+$/u, ""));
  } catch {
    return null;
  }
  return TERMINAL_ID_PATTERN.test(id) ? id : null;
}

export function requestOpenTerminalLink(terminalId: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<OpenTerminalLinkDetail>(OPEN_TERMINAL_LINK_EVENT, { detail: { terminalId } }));
}
