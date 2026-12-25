// Large paste placeholders (specs/tui.md, "Large paste placeholders", row 1912): a single edit that inserts
// a very large block of text into the prompt editor (a paste) leaves a compact placeholder in the draft,
// and the full text replaces the placeholder when the message is sent. Each paste gets its own placeholder.

/** An insertion of at least this many characters is a paste worth collapsing. */
export const LARGE_PASTE_MIN_CHARS = 1000;

export interface PastePlaceholderStore {
  /** Placeholder text -> the full pasted text. */
  readonly entries: Map<string, string>;
  /** The number the next placeholder takes. */
  nextNumber: number;
}

export function createPastePlaceholderStore(): PastePlaceholderStore {
  return { entries: new Map(), nextNumber: 1 };
}

function placeholderFor(number: number, text: string): string {
  const characters = [...text].length;
  const lines = text.split(/\r\n|\r|\n/u).length;
  const size = `${characters.toLocaleString("en-US")} chars${lines > 1 ? `, ${lines.toLocaleString("en-US")} lines` : ""}`;
  return `[Pasted text #${number}: ${size}]`;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a.charCodeAt(index) === b.charCodeAt(index)) index += 1;
  return index;
}

function commonSuffixLength(a: string, b: string, prefix: number): number {
  const limit = Math.min(a.length, b.length) - prefix;
  let index = 0;
  while (index < limit && a.charCodeAt(a.length - 1 - index) === b.charCodeAt(b.length - 1 - index)) index += 1;
  return index;
}

/**
 * The draft after an edit: when the edit inserted `LARGE_PASTE_MIN_CHARS` or more characters, that span is
 * replaced by a placeholder remembered in `store`; any other edit returns `next` unchanged. A draft that
 * becomes empty forgets its placeholders.
 */
export function collapseLargePaste(previous: string, next: string, store: PastePlaceholderStore): string {
  if (next === "") {
    store.entries.clear();
    store.nextNumber = 1;
    return next;
  }
  const prefix = commonPrefixLength(previous, next);
  const suffix = commonSuffixLength(previous, next, prefix);
  const inserted = next.slice(prefix, next.length - suffix);
  if (inserted.length < LARGE_PASTE_MIN_CHARS) return next;
  const placeholder = placeholderFor(store.nextNumber, inserted);
  store.nextNumber += 1;
  store.entries.set(placeholder, inserted);
  return next.slice(0, prefix) + placeholder + next.slice(next.length - suffix);
}

/** The text with every placeholder this store issued replaced by its full pasted text. */
export function expandPastePlaceholders(text: string, store: PastePlaceholderStore): string {
  if (store.entries.size === 0) return text;
  let expanded = text;
  for (const [placeholder, full] of store.entries) {
    // split/join (not a replace pattern) keeps `$` sequences in the pasted text literal.
    expanded = expanded.split(placeholder).join(full);
  }
  return expanded;
}
