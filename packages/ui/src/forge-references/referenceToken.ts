// Intended Orvlet Markdown exclusions, beyond R7's comparator token detector.
export interface ReferenceToken { start: number; end: number; sigil: "@" | "#" | "!"; query: string }

export function referenceToken(text: string, caret: number, selectionEnd = caret): ReferenceToken | null {
  const prefix = text.slice(0, caret);
  const match = /(?:^|[\s(])([@#!])([\p{L}\p{N}_.-]{1,100})$/u.exec(prefix);
  if (!match) return null;
  const sigil = match[1] as ReferenceToken["sigil"];
  const start = caret - match[2]!.length - 1;
  if (sigil !== "@" && match[2]!.includes(".")) return null;
  if (match[2]!.endsWith(".")) return null;
  const suffix = (sigil === "@" ? /^[\p{L}\p{N}_.-]*/u : /^[\p{L}\p{N}_-]*/u)
    .exec(text.slice(caret))![0].replace(/\.+$/u, "");
  const end = caret + suffix.length;
  if (selectionEnd > end || end - start > 101) return null;
  const lines = text.slice(0, start).split("\n");
  const line = lines.at(-1)!;
  const container = (value: string) => {
    let depth = 0;
    while (/^ {0,3}>[\t ]?/u.test(value)) { value = value.replace(/^ {0,3}>[\t ]?/u, ""); depth++; }
    return { value, depth };
  };
  let fence: { char: string; length: number; quoteDepth: number } | null = null;
  for (const previous of lines.slice(0, -1)) {
    const { value, depth } = container(previous);
    if (fence && depth < fence.quoteDepth) fence = null;
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(value);
    if (!match) continue;
    const marker = match[1]!;
    if (!fence) {
      if (marker[0] !== "`" || !match[2]!.includes("`")) fence = { char: marker[0]!, length: marker.length, quoteDepth: depth };
    } else if (depth === fence.quoteDepth && marker[0] === fence.char && marker.length >= fence.length && /^[\t ]*$/u.test(match[2]!)) fence = null;
  }
  if (fence && container(line).depth < fence.quoteDepth) fence = null;
  if (fence || /^(?: {4}|\t)/u.test(line) || /^\s*(?:>\s*)*(?:[-+*]\s+)?#{1,6}\s/u.test(line)) return null;
  // An unmatched inline-code delimiter keeps all sigils ordinary text.
  let delimiter = "";
  for (const marker of line.matchAll(/`+/gu)) {
    if (!delimiter) delimiter = marker[0];
    else if (delimiter === marker[0]) delimiter = "";
  }
  if (delimiter || /!\[[^\]]*$/u.test(line) || /!?\[[^\]]*\]\([^)]*$/u.test(line)) return null;
  return { start, end, sigil, query: match[2]! };
}
