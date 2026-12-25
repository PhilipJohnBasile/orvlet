// A sent message that starts with a quote (row 2439, specs/composer-v508-draft-history-quote-paste.md): the leading `> ` lines are a
// quoted reference that the transcript shows as a compact preview, the rest of the message is shown as written.

export interface SplitUserQuote {
  /** The quoted text without its `> ` markers, or null when the message does not start with a quote. */
  quote: string | null;
  /** Everything after the quote block (the message itself keeps its own text for copying and editing). */
  rest: string;
}

export function splitLeadingUserQuote(text: string): SplitUserQuote {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  const quoted: string[] = [];
  let index = 0;
  while (index < lines.length && /^>\s?/u.test(lines[index]!)) {
    quoted.push(lines[index]!.replace(/^>\s?/u, ""));
    index += 1;
  }
  const quote = quoted.join("\n").trim();
  if (quoted.length === 0 || quote.length === 0) return { quote: null, rest: text };
  return { quote, rest: lines.slice(index).join("\n").replace(/^\n+/u, "") };
}
