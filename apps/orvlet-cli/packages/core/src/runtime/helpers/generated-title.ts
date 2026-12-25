// Extracts a session title from whatever a (often small, local) model returned. Models are asked
// for {"title":"..."} but return fenced JSON, truncated JSON, reasoning blocks, "Title: ..." lines
// or quoted text. The result is plain text, never raw JSON; null means nothing usable was found.

export const MAX_GENERATED_TITLE_CHARS = 80;

const TITLE_KEY_PATTERN = /["']?title["']?\s*:\s*/i;

/**
 * The title in a finished title reply, or null. A reply cut off by the output limit is never used:
 * it is usually reasoning the model had not finished (a template that opens the think block in the
 * prompt leaves the text unmarked), not a title.
 */
export function extractCompletedGeneratedTitle(text: string, finishReason: string | undefined): string | null {
  return finishReason === "length" ? null : extractGeneratedTitle(text);
}

export function extractGeneratedTitle(
  raw: string,
  maxChars = MAX_GENERATED_TITLE_CHARS,
): string | null {
  const text = stripReasoning(raw);
  const candidate =
    titleFromJson(text) ?? titleFromKey(text) ?? firstMeaningfulLine(stripCodeFences(text));
  return candidate === null ? null : finalizeTitle(candidate, maxChars);
}

/** Fallback title from the user's first message: whitespace collapsed and cut at a word boundary. */
export function titleFromFirstMessage(
  input: string,
  maxChars = MAX_GENERATED_TITLE_CHARS,
): string | null {
  return finalizeTitle(input, maxChars);
}

function stripReasoning(raw: string): string {
  // Reasoning and scratchpad blocks (<think>, <thinking>, a summary's <analysis>) are never a title.
  let text = raw.replace(/<(think(?:ing)?|analysis)>[\s\S]*?<\/\1>/gi, "");
  // An unterminated opening tag means the answer never left the reasoning block.
  text = text.replace(/<think(?:ing)?>[\s\S]*$/i, "");
  // A closing tag without an opening one: keep only what follows it.
  const close = text.search(/<\/think(?:ing)?>/i);
  if (close >= 0) text = text.slice(close).replace(/^<\/think(?:ing)?>/i, "");
  return text.trim();
}

function stripCodeFences(text: string): string {
  return text.replace(/```[a-z]*[ \t]*/gi, "").trim();
}

function titleFromJson(text: string): string | null {
  const unfenced = stripCodeFences(text);
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  const candidates = [unfenced, start >= 0 && end > start ? unfenced.slice(start, end + 1) : ""];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (typeof parsed === "string") return parsed;
      if (parsed && typeof parsed === "object" && "title" in parsed) {
        const title = (parsed as { title?: unknown }).title;
        if (typeof title === "string") return title;
      }
    } catch {
      // Malformed or truncated JSON is handled by titleFromKey.
    }
  }
  return null;
}

/** Tolerates truncated or malformed JSON such as {"title":"Say hello (beta one)} */
function titleFromKey(text: string): string | null {
  const match = TITLE_KEY_PATTERN.exec(text);
  if (!match) return null;
  let rest = text.slice(match.index + match[0].length).trimStart();
  const quote = rest[0];
  if (quote === '"' || quote === "'" || quote === "“") {
    rest = rest.slice(1);
    const closing = quote === "“" ? "”" : quote;
    let value = "";
    for (let index = 0; index < rest.length; index += 1) {
      const char = rest[index]!;
      if (char === "\\" && index + 1 < rest.length) {
        value += rest[index + 1];
        index += 1;
        continue;
      }
      if (char === closing || char === "\n") break;
      value += char;
    }
    return value;
  }
  const line = rest.split(/\r?\n/)[0] ?? "";
  return line;
}

function firstMeaningfulLine(text: string): string | null {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^title\s*[:\uff1a-]\s*/i, "");
    if (line && /[\p{L}\p{N}]/u.test(line)) return line;
  }
  return null;
}

function finalizeTitle(value: string, maxChars: number): string | null {
  let cleaned = value
    .replace(/\s+/g, " ")
    .replace(/^#+\s*/, "")
    // Leftover markup tags (<summary>, </analysis>) never belong in a title.
    .replace(/<\/?[a-z][\w-]*>/gi, "")
    .replace(/[*_`]+/g, "")
    // Stray JSON punctuation from partial output never belongs in a title.
    .replace(/[{}[\]]/g, "")
    .replace(/^\s*["']?title["']?\s*:\s*/i, "")
    .replace(/^[\s"'“”‘’«»]+|[\s"'“”‘’«»]+$/g, "")
    .replace(/[\s.,;:!?\u3002\uff0c\uff1b\uff1a\uff01\uff1f\u3001]+$/u, "")
    .trim();
  if (!/[\p{L}\p{N}]/u.test(cleaned)) return null;
  const chars = Array.from(cleaned);
  if (chars.length > maxChars) {
    const cut = chars.slice(0, maxChars - 1).join("");
    const boundary = cut.lastIndexOf(" ");
    cleaned = `${(boundary > maxChars / 2 ? cut.slice(0, boundary) : cut).trimEnd()}…`;
  }
  return cleaned;
}
