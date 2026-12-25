import {
  VOICE_WORD_TIMESTAMPS_MAX_WORDS,
  type VoiceWordTimestamp,
} from "@orvlet/shared";

const MATCH_CHARACTER = /[\p{L}\p{M}\p{N}]/u;
const WORD_CHARACTER = /[\p{L}\p{M}\p{N}_]/u;
const NON_SPACE_DELIMITED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

interface NormalizedText {
  value: string;
  starts: number[];
  ends: number[];
}

function normalizeForMatching(text: string): string {
  return Array.from(text.normalize("NFKD").toLowerCase())
    .filter((character) => MATCH_CHARACTER.test(character))
    .join("");
}

function normalizeTranscript(text: string): NormalizedText {
  let value = "";
  const starts: number[] = [];
  const ends: number[] = [];

  for (let offset = 0; offset < text.length; ) {
    const codePoint = String.fromCodePoint(text.codePointAt(offset)!);
    const end = offset + codePoint.length;
    const normalized = normalizeForMatching(codePoint);
    for (const character of normalized) {
      value += character;
      for (let unit = 0; unit < character.length; unit += 1) {
        starts.push(offset);
        ends.push(end);
      }
    }
    offset = end;
  }

  return { value, starts, ends };
}

function codePointBefore(text: string, offset: number): string | undefined {
  if (offset <= 0) return undefined;
  const last = text.charCodeAt(offset - 1);
  const first = last >= 0xdc00 && last <= 0xdfff && offset >= 2 ? offset - 2 : offset - 1;
  return text.slice(first, offset);
}

function codePointAt(text: string, offset: number): string | undefined {
  if (offset >= text.length) return undefined;
  return String.fromCodePoint(text.codePointAt(offset)!);
}

function hasLexicalBoundaries(text: string, start: number, end: number): boolean {
  const before = codePointBefore(text, start);
  const after = codePointAt(text, end);
  return !(before && WORD_CHARACTER.test(before)) && !(after && WORD_CHARACTER.test(after));
}

function matchesWholeNormalizedCharacters(
  target: NormalizedText,
  start: number,
  length: number,
): boolean {
  const end = start + length;
  const cutsFirstCharacter = start > 0 && target.starts[start - 1] === target.starts[start];
  const cutsLastCharacter = end < target.value.length && target.starts[end - 1] === target.starts[end];
  return !cutsFirstCharacter && !cutsLastCharacter;
}

/**
 * Maps recognizer segments onto the filler-cleaned transcript while keeping recognizer timing.
 * Recognizer segments provide boundaries for scripts such as Chinese and Japanese, where splitting
 * the transcript on whitespace would collapse the entire sentence into one untimed token.
 */
export function mapVoiceWordTimestamps(
  text: string,
  words: readonly VoiceWordTimestamp[],
): VoiceWordTimestamp[] {
  if (!text || words.length === 0) return [];

  const target = normalizeTranscript(text);
  const mapped: VoiceWordTimestamp[] = [];
  let cursor = 0;

  for (const word of words.slice(0, VOICE_WORD_TIMESTAMPS_MAX_WORDS)) {
    const key = normalizeForMatching(word.text);
    if (!key || key.length > target.value.length - cursor) continue;

    const needsLexicalBoundaries = !NON_SPACE_DELIMITED_SCRIPT.test(word.text);
    let found = target.value.indexOf(key, cursor);
    while (found >= 0) {
      const end = found + key.length;
      const wholeCharacters = matchesWholeNormalizedCharacters(target, found, key.length);
      const lexicalMatch =
        !needsLexicalBoundaries ||
        hasLexicalBoundaries(text, target.starts[found]!, target.ends[end - 1]!);
      if (wholeCharacters && lexicalMatch) {
        mapped.push({
          text: text.slice(target.starts[found]!, target.ends[end - 1]!),
          start: word.start,
          end: word.end,
        });
        cursor = end;
        break;
      }
      found = target.value.indexOf(key, found + 1);
    }
  }

  return mapped;
}
