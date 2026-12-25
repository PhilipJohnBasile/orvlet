/**
 * Integrated terminal search (specs/terminal-search.md): the pure parts, unit tested. The xterm
 * search addon does the matching; this module decides options, labels and keys.
 */
import type { ISearchOptions } from "@xterm/addon-search";

export interface TerminalSearchState {
  query: string;
  caseSensitive: boolean;
  regex: boolean;
}

export interface TerminalSearchColors {
  match: string;
  active: string;
}

const DEFAULT_COLORS: TerminalSearchColors = { match: "#fde68a", active: "#facc15" };
/** The addon stops counting here and reports -1 as the index. */
export const TERMINAL_SEARCH_HIGHLIGHT_LIMIT = 1000;

/** xterm decorations accept only `#RRGGBB`; anything else falls back to the default token value. */
export function normalizeDecorationColor(
  value: string | null | undefined,
  fallback: string,
): string {
  const trimmed = value?.trim() ?? "";
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(trimmed);
  if (short)
    return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
  return fallback;
}

export function readTerminalSearchColors(
  getVariable: (name: string) => string | null | undefined,
): TerminalSearchColors {
  return {
    match: normalizeDecorationColor(getVariable("--color-find-highlight"), DEFAULT_COLORS.match),
    active: normalizeDecorationColor(
      getVariable("--color-find-highlight-active"),
      DEFAULT_COLORS.active,
    ),
  };
}

export function isValidTerminalSearchRegex(query: string): boolean {
  try {
    new RegExp(query);
    return true;
  } catch {
    return false;
  }
}

/** Options for the addon, or null when nothing should be searched (empty query, invalid regex). */
export function buildTerminalSearchOptions(
  state: TerminalSearchState,
  colors: TerminalSearchColors,
  incremental: boolean,
): ISearchOptions | null {
  if (!state.query) return null;
  if (state.regex && !isValidTerminalSearchRegex(state.query)) return null;
  return {
    caseSensitive: state.caseSensitive,
    regex: state.regex,
    wholeWord: false,
    incremental,
    decorations: {
      matchBackground: colors.match,
      matchOverviewRuler: colors.match,
      activeMatchBackground: colors.active,
      activeMatchColorOverviewRuler: colors.active,
    },
  };
}

export interface TerminalSearchResults {
  resultIndex: number;
  resultCount: number;
}

export function formatTerminalSearchResultLabel(
  state: TerminalSearchState,
  results: TerminalSearchResults | null,
  messages: { noResults: string; invalidRegex: string },
): string {
  if (!state.query) return "";
  if (state.regex && !isValidTerminalSearchRegex(state.query)) return messages.invalidRegex;
  if (!results || results.resultCount === 0) return messages.noResults;
  const capped = results.resultCount >= TERMINAL_SEARCH_HIGHLIGHT_LIMIT;
  const total = capped ? `${TERMINAL_SEARCH_HIGHLIGHT_LIMIT}+` : String(results.resultCount);
  if (results.resultIndex < 0) return capped ? `${total} matches` : `${total}`;
  return `${results.resultIndex + 1} of ${total}`;
}

export type TerminalSearchKeyAction = "next" | "previous" | "close" | null;

type KeyLike = Pick<KeyboardEvent, "key" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey">;

/** Keys inside the find field. */
export function resolveTerminalSearchFieldKey(
  event: KeyLike,
  isApple: boolean,
): TerminalSearchKeyAction {
  if (event.key === "Escape") return "close";
  if (event.key === "Enter") return event.shiftKey ? "previous" : "next";
  if (event.key === "ArrowDown" && !event.shiftKey) return "next";
  if (event.key === "ArrowUp" && !event.shiftKey) return "previous";
  const primary = isApple ? event.metaKey : event.ctrlKey;
  if (primary && !event.altKey && event.key.toLowerCase() === "g")
    return event.shiftKey ? "previous" : "next";
  return null;
}

/** Keys the terminal itself handles for search: ⌘F opens, ⌘G / ⇧⌘G move while the bar is open. */
export function resolveTerminalKeyForSearch(
  event: KeyLike,
  isApple: boolean,
  searchOpen: boolean,
): "open" | "next" | "previous" | null {
  const primary = isApple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!primary || event.altKey) return null;
  const key = event.key.toLowerCase();
  if (key === "f" && !event.shiftKey) return "open";
  if (key === "g" && searchOpen) return event.shiftKey ? "previous" : "next";
  return null;
}

/** Whether keyboard focus is inside an integrated terminal (Find in Task steps aside then). */
export function isFocusInTerminal(
  doc: Pick<Document, "activeElement"> | undefined = globalThis.document,
): boolean {
  const active = doc?.activeElement as
    | (Element & { closest?: (selector: string) => Element | null })
    | null
    | undefined;
  return Boolean(
    active && typeof active.closest === "function" && active.closest("[data-terminal-session]"),
  );
}

/** What a mounted terminal exposes to Edit ▸ Find (specs/terminal-search.md, "Menu commands"). */
export interface TerminalSearchTarget {
  isOpen: () => boolean;
  run: (action: "open" | "next" | "previous") => void;
  /** Row 2386: open the bar with a query from the unified search. */
  openWithQuery?: (query: string) => void;
}

const menuSearchTargets = new Map<Element, TerminalSearchTarget>();
let lastKeyAction: { action: "open" | "next" | "previous"; at: number } | null = null;
/** A menu command this soon after the same action from the terminal's own key handler is that key press. */
const MENU_AFTER_KEY_MS = 300;

/** Registers the terminal whose `[data-terminal-session]` element is `element`; returns the unregister. */
export function registerTerminalSearchTarget(
  element: Element,
  target: TerminalSearchTarget,
): () => void {
  menuSearchTargets.set(element, target);
  return () => {
    if (menuSearchTargets.get(element) === target) menuSearchTargets.delete(element);
  };
}

/** The terminal's own key handler ran `action` (so a native menu echo of the same key is ignored). */
export function noteTerminalSearchKeyAction(
  action: "open" | "next" | "previous",
  now: number = Date.now(),
): void {
  lastKeyAction = { action, at: now };
}

/** An explicit toolbar action targets its own mounted terminal, independent of keyboard focus. */
export function runTerminalSearchForElement(
  element: Element | null | undefined,
  action: "open" | "next" | "previous",
  query?: string,
): boolean {
  const session = element?.closest("[data-terminal-session]");
  const target = session?.isConnected ? menuSearchTargets.get(session) : undefined;
  if (!target) return false;
  if (action === "open" && query !== undefined && target.openWithQuery) target.openWithQuery(query);
  else target.run(action === "open" || target.isOpen() ? action : "open");
  return true;
}

/**
 * Edit ▸ Find / Find Next / Find Previous while focus is in a terminal: runs the command in that
 * terminal's find bar (Find Next and Previous open the bar when it is closed). Returns false when
 * focus is not in a registered terminal. A command that repeats the terminal's own key handling of
 * the same key press (the menu accelerator firing after the page saw the key) is ignored.
 */
export function runFocusedTerminalSearch(
  action: "open" | "next" | "previous",
  doc: Pick<Document, "activeElement"> | undefined = globalThis.document,
  now: number = Date.now(),
): boolean {
  const active = doc?.activeElement as
    | (Element & { closest?: (selector: string) => Element | null })
    | null
    | undefined;
  const element =
    active && typeof active.closest === "function"
      ? active.closest("[data-terminal-session]")
      : null;
  const target = element ? menuSearchTargets.get(element) : undefined;
  if (!target) return false;
  if (
    lastKeyAction &&
    lastKeyAction.action === action &&
    now - lastKeyAction.at < MENU_AFTER_KEY_MS
  )
    return true;
  target.run(action === "open" || target.isOpen() ? action : "open");
  return true;
}
