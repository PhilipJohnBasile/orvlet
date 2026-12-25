// Sentence chunking and Markdown reduction for speaking a streaming reply
// (specs/voice-conversation.md, "Speaking the reply"). Pure: fed with a row's whole text as it
// grows, it returns the sentences that are complete and have not been returned before.

/**
 * With `clauses`, a reply that is still streaming is spoken in clause-sized pieces: text up to a comma, semicolon, colon or
 * dash followed by a space once it has this many characters, so speech can start before the sentence is finished.
 */
export const VOICE_CLAUSE_MIN_CHARS = 28;

/** A sentence longer than this is cut at the last comma, semicolon, colon or space before it. */
export const VOICE_SENTENCE_MAX_CHARS = 220;

const CODE_PLACEHOLDER = "(code on screen)";
const TABLE_PLACEHOLDER = "(table on screen)";
const ABBREVIATIONS = new Set(["e.g", "i.e", "mr", "mrs", "ms", "dr", "vs", "etc", "st", "no", "fig", "approx"]);

/** Markdown reduced to what should be said: no markers, links as their text, URLs as "(link)". */
export function reduceMarkdownForSpeech(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/<https?:\/\/[^>\s]+>/gu, "(link)")
    .replace(/\bhttps?:\/\/[^\s)]+/gu, "(link)")
    .replace(/<\/?[a-z][^>]*>/giu, "")
    .replace(/`([^`]*)`/gu, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gmu, "")
    .replace(/^\s{0,3}>\s?/gmu, "")
    .replace(/^\s*(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?/gmu, "")
    .replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gmu, "")
    .replace(/(\*\*|__|~~)(\S(?:[\s\S]*?\S)?)\1/gu, "$2")
    .replace(/(^|[\s(])[*_](\S(?:[^*_\n]*?\S)?)[*_](?=[\s).,!?;:]|$)/gmu, "$1$2")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Cuts an over-long sentence at a comma, semicolon, colon or space. */
function splitLong(sentence: string, max = VOICE_SENTENCE_MAX_CHARS): string[] {
  const pieces: string[] = [];
  let rest = sentence.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "), window.lastIndexOf(": "));
    cut = cut > max / 3 ? cut + 1 : window.lastIndexOf(" ");
    if (cut <= 0) cut = max;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

/**
 * The end index (exclusive) of the first complete sentence in prose `text`, or -1. A sentence ends
 * at `.`, `!`, `?` or `…` followed by whitespace, at a blank line, or before a list item or heading.
 */
export function findSentenceEnd(text: string): number {
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "\n") {
      const next = text.slice(index + 1);
      if (/^\s*\n/u.test(next) || /^\s*(?:[-*+]\s|\d{1,3}[.)]\s|#{1,6}\s|>\s?)/u.test(next)) {
        if (text.slice(0, index).trim()) return index + 1;
      }
      continue;
    }
    if (char !== "." && char !== "!" && char !== "?" && char !== "…") continue;
    let end = index + 1;
    while (end < text.length && /[.!?…"'”’)\]]/u.test(text[end]!)) end += 1;
    if (end >= text.length) return -1;
    const run = text.slice(index, end);
    // The whole run of terminators is judged once; scanning resumes after it.
    const runStart = index;
    index = end - 1;
    if (!/\s/u.test(text[end]!)) continue;
    const after = text.slice(end).trimStart();
    if (char === ".") {
      const before = /([A-Za-z.]+|\d+)$/u.exec(text.slice(0, runStart))?.[1] ?? "";
      if (ABBREVIATIONS.has(before.toLowerCase())) continue;
      // "1. First" at the start of a line is a list marker, not a sentence.
      if (/^\d+$/u.test(before) && /(^|\n)\s*\d+$/u.test(text.slice(0, runStart))) continue;
    }
    // An ellipsis followed by a lowercase word continues the sentence; wait for that word.
    if (run.startsWith("…") || run.startsWith("...")) {
      if (!after) return -1;
      if (/^[a-z]/u.test(after)) continue;
    }
    return end;
  }
  return -1;
}

export interface SpeechChunker {
  /** The row's whole text so far; returns the newly complete sentences, ready to speak. */
  push(fullText: string): string[];
  /** The row finished: returns everything not yet returned. */
  flush(): string[];
}

/** One chunker per reply row. Code blocks and tables are announced once per chunker. */
export function createSpeechChunker(options: { clauses?: boolean } = {}): SpeechChunker {
  let consumed = 0;
  let saidCode = false;
  let saidTable = false;
  let latest = "";

  const say = (raw: string, out: string[]) => {
    const reduced = reduceMarkdownForSpeech(raw);
    if (reduced && /[\p{L}\p{N}]/u.test(reduced)) out.push(...splitLong(reduced));
  };

  const drain = (final: boolean): string[] => {
    const out: string[] = [];
    for (;;) {
      const pending = latest.slice(consumed);
      const leading = /^\s*/u.exec(pending)?.[0].length ?? 0;
      const body = pending.slice(leading);
      if (!body) {
        consumed = latest.length;
        return out;
      }
      // Fenced code: wait for the closing fence (or the end of the row).
      const fence = /^(`{3,}|~{3,})[^\n]*\n?/u.exec(body);
      if (fence) {
        const marker = fence[1]!;
        const close = body.indexOf(`\n${marker}`, fence[0].length - 1);
        if (close < 0 && !final) return out;
        if (!saidCode) out.push(CODE_PLACEHOLDER);
        saidCode = true;
        if (close < 0) {
          consumed = latest.length;
          return out;
        }
        const lineEnd = body.indexOf("\n", close + 1 + marker.length);
        consumed += leading + (lineEnd < 0 ? body.length : lineEnd + 1);
        continue;
      }
      // A table: complete lines that start with "|".
      if (body.startsWith("|")) {
        let end = 0;
        while (end < body.length && body[end] === "|") {
          const lineEnd = body.indexOf("\n", end);
          if (lineEnd < 0) {
            if (!final) return out;
            end = body.length;
            break;
          }
          end = lineEnd + 1;
        }
        if (!saidTable) out.push(TABLE_PLACEHOLDER);
        saidTable = true;
        consumed += leading + end;
        continue;
      }
      // Prose up to the next fence or table line.
      const blockStart = body.search(/\n\s*(?:`{3,}|~{3,}|\|)/u);
      const prose = blockStart < 0 ? body : body.slice(0, blockStart + 1);
      const sentenceEnd = findSentenceEnd(prose);
      if (sentenceEnd > 0) {
        say(prose.slice(0, sentenceEnd), out);
        consumed += leading + sentenceEnd;
        continue;
      }
      if (blockStart >= 0 || final) {
        say(prose, out);
        consumed += leading + prose.length;
        if (final && blockStart < 0) return out;
        continue;
      }
      // No sentence end yet: a clause that is long enough is spoken now; the rest waits for its end.
      if (options.clauses && !final) {
        let spoken = 0;
        for (const boundary of prose.matchAll(/(?:[,;:]|\s[—–-])\s/gu)) {
          const end = boundary.index + boundary[0].length;
          if (reduceMarkdownForSpeech(prose.slice(0, end)).length >= VOICE_CLAUSE_MIN_CHARS) {
            spoken = end;
            break;
          }
        }
        if (spoken > 0) {
          say(prose.slice(0, spoken), out);
          consumed += leading + spoken;
          continue;
        }
      }
      // A very long run is spoken early, at a comma or space.
      if (reduceMarkdownForSpeech(prose).length > VOICE_SENTENCE_MAX_CHARS * 1.5) {
        const cut = Math.max(prose.lastIndexOf(", ", VOICE_SENTENCE_MAX_CHARS), prose.lastIndexOf(" ", VOICE_SENTENCE_MAX_CHARS));
        if (cut > 0) {
          say(prose.slice(0, cut + 1), out);
          consumed += leading + cut + 1;
          continue;
        }
      }
      return out;
    }
  };

  return {
    push(fullText) {
      // Text only grows while it streams; a rewrite restarts from what was already said.
      if (!fullText.startsWith(latest.slice(0, consumed))) consumed = Math.min(consumed, fullText.length);
      latest = fullText;
      return drain(false);
    },
    flush() {
      return drain(true);
    },
  };
}
