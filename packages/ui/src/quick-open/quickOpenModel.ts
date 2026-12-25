// Quick open file finder (specs/quick-open-file-finder.md, rows 2688): the query is pre-filled from the text selected in
// the editor, the page or a terminal, and the finder is opened by a window event so the shortcut, the command palette
// and tests share one entry. Pure except for the selection readers it is given.
const OPEN_EVENT = "orvlet:quick-open-file";
const MAX_PREFILL_CHARS = 120;

type SelectionReader = () => string | null | undefined;
const readers = new Set<SelectionReader>();

/** A terminal (or any surface whose selection is not in the DOM) registers a reader of its own selection. */
export function registerQuickOpenSelectionReader(reader: SelectionReader): () => void {
  readers.add(reader);
  return () => readers.delete(reader);
}

/**
 * A selection becomes a query only when it is one line of ordinary text: the first non-empty line, trimmed, at most
 * 120 characters; a multi-line block, a very long run or whitespace gives no prefill.
 */
export function selectionToQuery(selection: string | null | undefined): string {
  if (!selection) return "";
  const lines = selection.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 1) return "";
  const line = lines[0] ?? "";
  return line.length <= MAX_PREFILL_CHARS ? line : "";
}

/** The text the user has selected right now: a registered reader's selection first, else the page's own. */
export function readCurrentSelection(
  documentSelection: () => string | null | undefined = () => (typeof window === "undefined" ? "" : window.getSelection()?.toString()),
): string {
  for (const reader of readers) {
    const text = reader();
    if (text && text.trim()) return text;
  }
  return documentSelection() ?? "";
}

export interface QuickOpenRequest {
  query: string;
}

/** Opens the finder with the current selection as its query. */
export function requestQuickOpen(selection: () => string = readCurrentSelection): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<QuickOpenRequest>(OPEN_EVENT, { detail: { query: selectionToQuery(selection()) } }));
}

export function addQuickOpenListener(listener: (request: QuickOpenRequest) => void): () => void {
  const handler = (event: Event) => listener((event as CustomEvent<QuickOpenRequest>).detail ?? { query: "" });
  window.addEventListener(OPEN_EVENT, handler);
  return () => window.removeEventListener(OPEN_EVENT, handler);
}

/** Arrow-key movement inside the result list, wrapping at both ends. */
export function moveQuickOpenSelection(index: number, count: number, key: string): number {
  if (count <= 0) return 0;
  if (key === "ArrowDown") return (index + 1) % count;
  if (key === "ArrowUp") return (index - 1 + count) % count;
  return Math.min(Math.max(index, 0), count - 1);
}
