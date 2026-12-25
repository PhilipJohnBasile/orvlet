// What can be said about an orvlet-ui record that is still streaming: the top-level `type` and
// `title` strings once they are complete. Read-only text for a skeleton; nothing here is trusted
// as a card.

export interface PendingCardHint {
  type: string | null;
  title: string | null;
}

const TYPE_PATTERN = /^[a-z][a-z0-9-]{0,39}$/u;
const TITLE_MAX_CHARS = 120;

export const EMPTY_PENDING_HINT: PendingCardHint = { type: null, title: null };

/** Reads complete top-level string values of `type` and `title` from a partial JSON object line. */
export function pendingCardHint(partial: string): PendingCardHint {
  const hint: PendingCardHint = { type: null, title: null };
  let depth = 0;
  let previous = "";
  let key: string | null = null;
  for (let index = 0; index < partial.length; index++) {
    const character = partial[index]!;
    if (character === '"') {
      let end = index + 1;
      while (end < partial.length && partial[end] !== '"') end += partial[end] === "\\" ? 2 : 1;
      if (end >= partial.length) break;
      let value: string | null = null;
      try {
        value = JSON.parse(partial.slice(index, end + 1)) as string;
      } catch {
        value = null;
      }
      if (depth === 1 && value !== null) {
        if (previous === "{" || previous === ",") key = value;
        else if (previous === ":" && key === "type" && TYPE_PATTERN.test(value)) hint.type = value;
        else if (previous === ":" && key === "title" && value.trim()) hint.title = value.trim().slice(0, TITLE_MAX_CHARS);
      }
      previous = '"';
      index = end;
      continue;
    }
    if (character === "{" || character === "[") depth++;
    else if (character === "}" || character === "]") depth--;
    if (!/\s/u.test(character)) previous = character;
  }
  return hint;
}
