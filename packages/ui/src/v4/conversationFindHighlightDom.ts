import { foldTypographicQuotes, type ConversationFindMatch } from "@/v4/conversationFindIndex.js";

const FIND_HIGHLIGHT_NAME = "orvlet-v4-conversation-find";
const ACTIVE_FIND_HIGHLIGHT_NAME = "orvlet-v4-conversation-find-active";
const SEARCH_RESULT_HIGHLIGHT_NAME = "orvlet-v4-conversation-search-result";

const FIND_STYLE_ID = "orvlet-v4-conversation-find-highlight-style";
const FIND_HIGHLIGHT_STYLE = `
::highlight(${FIND_HIGHLIGHT_NAME}) {
  background-color: var(--color-find-highlight, #fde68a);
  color: var(--color-foreground);
}
::highlight(${ACTIVE_FIND_HIGHLIGHT_NAME}) {
  background-color: var(--color-find-highlight-active, #facc15);
  color: var(--color-foreground);
}
::highlight(${SEARCH_RESULT_HIGHLIGHT_NAME}) {
  background-color: var(--color-find-highlight-active, #facc15);
  color: var(--color-foreground);
}
`;

interface CssHighlightRegistryLike {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => void;
}

type CssHighlightLike = { priority?: number };
type HighlightConstructor = new (...ranges: Range[]) => unknown;

function ensureConversationFindHighlightStyle() {
  if (typeof document === "undefined") {
    return;
  }

  const style = document.getElementById(FIND_STYLE_ID) ?? document.createElement("style");
  style.id = FIND_STYLE_ID;
  if (style.textContent !== FIND_HIGHLIGHT_STYLE) {
    // developmental HMR The old will be recovered style Node: The content must be synchronized up to date when it changes.
    style.textContent = FIND_HIGHLIGHT_STYLE;
  }
  if (!style.isConnected) {
    document.head.append(style);
  }
}

function getCssHighlightSupport(): {
  highlights: CssHighlightRegistryLike;
  Highlight: HighlightConstructor;
} | null {
  if (typeof window === "undefined" || typeof CSS === "undefined") {
    return null;
  }

  const highlights = (CSS as unknown as { highlights?: CssHighlightRegistryLike }).highlights;
  const Highlight = (window as unknown as { Highlight?: HighlightConstructor }).Highlight;
  if (!highlights || !Highlight) {
    return null;
  }
  return { highlights, Highlight };
}

function createHighlight(
  Highlight: HighlightConstructor,
  ranges: Range[],
  priority: number,
): unknown {
  const highlight = new Highlight(...ranges.slice(0, 4096)) as CssHighlightLike & { add(range: Range): void };
  for (let i = 4096; i < ranges.length; i++) highlight.add(ranges[i]!);
  highlight.priority = priority;
  return highlight;
}

function shouldSkipTextNode(textNode: Text): boolean {
  const parent = textNode.parentElement;
  if (!parent) {
    return true;
  }
  if (parent.closest('input,textarea,select,[hidden],[contenteditable="true"],[data-conversation-find-ignore="true"]')) {
    return true;
  }
  return Boolean(parent.closest("button") && !parent.closest('[data-conversation-find-text="true"]'));
}

function collectTextRangesInElement(element: HTMLElement, normalizedQuery: string): Range[] {
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!(node instanceof Text) || shouldSkipTextNode(node)) {
        return NodeFilter.FILTER_REJECT;
      }
      return foldTypographicQuotes(node.data).toLocaleLowerCase().includes(normalizedQuery)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP;
    },
  });

  let currentNode = walker.nextNode();
  while (currentNode) {
    const textNode = currentNode as Text;
    const normalizedText = foldTypographicQuotes(textNode.data).toLocaleLowerCase();
    let searchStart = 0;
    while (searchStart < normalizedText.length) {
      const matchIndex = normalizedText.indexOf(normalizedQuery, searchStart);
      if (matchIndex === -1) {
        break;
      }
      const range = document.createRange();
      range.setStart(textNode, matchIndex);
      range.setEnd(textNode, matchIndex + normalizedQuery.length);
      ranges.push(range);
      searchStart = matchIndex + normalizedQuery.length;
    }
    currentNode = walker.nextNode();
  }

  return ranges;
}

function getMountedRowElement(root: HTMLElement, rowId: number): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-row-id="${rowId}"]`);
}

function cssAttributeValue(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/gu, "\\$&");
}

/** The element that shows a match: a tool call's own card when it is mounted, otherwise its row. */
export function getMountedMatchElement(root: HTMLElement, match: ConversationFindMatch): HTMLElement | null {
  if (match.rowKind === "toolCall" && match.toolCallId) {
    const card = root.querySelector<HTMLElement>(`[data-tool-call-id="${cssAttributeValue(match.toolCallId)}"]`);
    if (card) return card;
  }
  return getMountedRowElement(root, match.rowId);
}

/**
 * The range of a match. `exact` is false when a tool card shows fewer occurrences than its indexed text
 * (its details are collapsed): the first visible occurrence in the card stands in.
 */
function getMountedConversationFindRange(
  root: HTMLElement,
  query: string,
  match: ConversationFindMatch,
  rangesByElement?: Map<HTMLElement, Range[]>,
): { range: Range | null; exact: boolean } {
  const normalizedQuery = foldTypographicQuotes(query.trim()).toLocaleLowerCase();
  if (!normalizedQuery) {
    return { range: null, exact: true };
  }
  const element = getMountedMatchElement(root, match);
  if (!element) {
    return { range: null, exact: false };
  }
  const ranges = rangesByElement?.get(element) ?? collectTextRangesInElement(element, normalizedQuery);
  rangesByElement?.set(element, ranges);
  const exactRange = ranges[match.rowMatchIndex];
  if (exactRange) return { range: exactRange, exact: true };
  if (match.rowKind === "toolCall") {
    const hit = element.querySelector<HTMLElement>(
      `[data-conversation-find-excerpt] mark[data-find-occurrence="${match.rowMatchIndex}"]`,
    );
    if (hit && foldTypographicQuotes(hit.textContent ?? "").toLocaleLowerCase() === normalizedQuery) {
      const range = element.ownerDocument.createRange();
      range.selectNodeContents(hit);
      return { range, exact: true };
    }
    return { range: ranges[0] ?? null, exact: false };
  }
  return { range: null, exact: true };
}

/** Whether the row of a match is in the DOM (a collapsed work section unmounts its rows). */
export function isConversationFindRowMounted(root: HTMLElement, rowId: number): boolean {
  return getMountedRowElement(root, rowId) !== null;
}

/** Whether a tool-call match's own card is in the DOM (a collapsed group card unmounts its calls). */
export function isConversationFindToolCardMounted(root: HTMLElement, match: ConversationFindMatch): boolean {
  if (match.rowKind !== "toolCall" || !match.toolCallId) return isConversationFindRowMounted(root, match.rowId);
  return root.querySelector(`[data-tool-call-id="${cssAttributeValue(match.toolCallId)}"]`) !== null;
}

// Reveal requests: when find navigates to a tool call whose hit is not visible, whatever holds it opens:
// the collapsed work section, a group card holding the call, or the call's own card. A listener returns
// true when it holds the call and opened.
export interface ConversationFindRevealRequest {
  rowId: number;
  toolCallId?: string;
}
interface FindRevealScope {
  root: HTMLElement;
  signal: AbortSignal;
}
type ConversationFindRevealListener = (request: ConversationFindRevealRequest, scope?: FindRevealScope) => boolean;
const conversationFindRevealListeners = new Set<ConversationFindRevealListener>();

export function subscribeConversationFindReveal(listener: ConversationFindRevealListener): () => void {
  conversationFindRevealListeners.add(listener);
  return () => {
    conversationFindRevealListeners.delete(listener);
  };
}

/** Asks whatever holds the match to open; true when something did. */
export function requestConversationFindReveal(request: ConversationFindRevealRequest, scope?: FindRevealScope): boolean {
  let handled = false;
  for (const listener of conversationFindRevealListeners) {
    if (listener(request, scope)) handled = true;
  }
  return handled;
}

export function applyConversationFindHighlights({
  root,
  query,
  matches,
  activeMatch,
}: {
  root: HTMLElement;
  query: string;
  matches: readonly ConversationFindMatch[];
  activeMatch: ConversationFindMatch | null;
}): { activeRange: Range | null; activeExact: boolean } {
  ensureConversationFindHighlightStyle();
  const rangesByElement = new Map<HTMLElement, Range[]>();
  const active = activeMatch
    ? getMountedConversationFindRange(root, query, activeMatch, rangesByElement)
    : { range: null, exact: true };
  const support = getCssHighlightSupport();
  if (!support) {
    // Without CSS highlights the range still drives scrolling and revealing.
    return { activeRange: active.range, activeExact: active.exact };
  }

  // Many occurrences can share one card. Avoid a DOM walk and a selector lookup for every hit.
  const normalizedQuery = foldTypographicQuotes(query.trim()).toLocaleLowerCase();
  if (normalizedQuery) {
    for (const match of matches) {
      if (match.rowMatchIndex !== 0) continue;
      const element = getMountedMatchElement(root, match);
      if (element && !rangesByElement.has(element)) {
        rangesByElement.set(element, collectTextRangesInElement(element, normalizedQuery));
      }
    }
  }
  const ranges = [...rangesByElement.values()].flat();

  support.highlights.set(FIND_HIGHLIGHT_NAME, createHighlight(support.Highlight, ranges, 0));
  support.highlights.set(
    ACTIVE_FIND_HIGHLIGHT_NAME,
    createHighlight(support.Highlight, active.range ? [active.range] : [], 1),
  );
  return { activeRange: active.range, activeExact: active.exact };
}

export function applySearchResultHighlight({
  root,
  query,
  match,
}: {
  root: HTMLElement;
  query: string;
  match: ConversationFindMatch;
}): Range | null {
  ensureConversationFindHighlightStyle();
  const support = getCssHighlightSupport();
  if (!support) {
    return null;
  }
  const { range } = getMountedConversationFindRange(root, query, match);
  support.highlights.set(
    SEARCH_RESULT_HIGHLIGHT_NAME,
    createHighlight(support.Highlight, range ? [range] : [], 2),
  );
  return range;
}

export function scrollConversationFindRangeIntoView(range: Range) {
  const container = range.commonAncestorContainer;
  const element = container instanceof Element ? container : container.parentElement;
  element?.scrollIntoView?.({ block: "center", behavior: "smooth" });
}

export function clearConversationFindHighlights() {
  const support = getCssHighlightSupport();
  support?.highlights.delete(FIND_HIGHLIGHT_NAME);
  support?.highlights.delete(ACTIVE_FIND_HIGHLIGHT_NAME);
}

export function clearSearchResultHighlight() {
  getCssHighlightSupport()?.highlights.delete(SEARCH_RESULT_HIGHLIGHT_NAME);
}
