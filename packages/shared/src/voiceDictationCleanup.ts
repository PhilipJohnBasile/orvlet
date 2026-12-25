// Dictation cleanup (specs/voice-input.md, "Dictation cleanup"): the optional pass that removes filler
// words and false starts from dictated text before it reaches the composer. One setting
// (`voiceRemoveFillerWords`) turns the whole pass off.
import { removeFillerWords } from "./voiceInput.js";

const WORD = /[\p{L}\p{N}_'’-]+/gu;
const PHRASE_MAX_WORDS = 4;
/** Single words that are legitimately doubled in English ("had had", "that that") or deliberate emphasis. */
const KEPT_REPEATS = new Set(["had", "that", "ha", "bye", "very", "so", "no", "yes", "go", "knock"]);

interface Token {
  word: string;
  start: number;
  end: number;
}

function tokens(text: string): Token[] {
  return [...text.matchAll(WORD)].map((m) => ({ word: m[0], start: m.index, end: m.index + m[0].length }));
}

/** Words may repeat across only spaces (a false start stutters without punctuation or newlines). */
function joinedBySpaces(text: string, left: Token, right: Token): boolean {
  return /^[ \t]+$/.test(text.slice(left.end, right.start));
}

function sameWords(a: readonly Token[], b: readonly Token[]): boolean {
  return a.every((token, i) => token.word.toLowerCase() === b[i]!.word.toLowerCase());
}

/**
 * Removes false starts: a word or short phrase (up to four words) that is immediately repeated with
 * nothing but spaces between the copies ("I I want", "we should we should go") keeps only its last copy.
 *  * repeat across punctuation or a line break is deliberate ("no, no", "ha ha." sentences) and kept.
 */
export function removeFalseStarts(text: string): string {
  if (!text) return text;
  let out = text;
  for (let pass = 0; pass < 8; pass += 1) {
    const found = findFalseStart(out);
    if (!found) break;
    out = out.slice(0, found.start) + out.slice(found.end);
  }
  return out;
}

function plainWord(word: string): boolean {
  return /^[\p{L}']+$/u.test(word);
}

function findFalseStart(text: string): { start: number; end: number } | null {
  const list = tokens(text);
  for (let i = 0; i < list.length; i += 1) {
    for (let n = PHRASE_MAX_WORDS; n >= 1; n -= 1) {
      const first = list.slice(i, i + n);
      const second = list.slice(i + n, i + 2 * n);
      if (first.length < n || second.length < n) continue;
      if (!first.every((token) => plainWord(token.word))) continue;
      if (!first.every((token, k) => k === 0 || joinedBySpaces(text, first[k - 1]!, token))) continue;
      if (!second.every((token, k) => k === 0 || joinedBySpaces(text, second[k - 1]!, token))) continue;
      if (!joinedBySpaces(text, first[n - 1]!, second[0]!)) continue;
      if (!sameWords(first, second)) continue;
      const before = text[first[0]!.start - 1];
      if (before !== undefined && !/[\s,;:("“]/u.test(before)) continue;
      if (n === 1 && KEPT_REPEATS.has(first[0]!.word.toLowerCase())) continue;
      return { start: first[0]!.start, end: second[0]!.start };
    }
  }
  return null;
}

/** The whole cleanup pass: filler words first, then false starts. Text without either is unchanged. */
export function cleanDictationText(text: string): string {
  return removeFalseStarts(removeFillerWords(text));
}
