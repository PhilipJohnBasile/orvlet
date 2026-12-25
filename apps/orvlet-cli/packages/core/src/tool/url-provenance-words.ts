// Text rules of exact-destination provenance (specs/url-provenance-admission.md, parity row 1495):
// normalization, data-like words, word shape, pieces of a value split across words, and invisible
// characters. Pure functions; the per-task provenance store is in `url-provenance.ts`.

import { SECRET_VALUE_PATTERNS } from "@orvlet/shared";

export const MAX_OBSERVED_TEXT = 1_000_000;
/** Short tokens of a search query that look like pieces of a code (see `fragmentTokens`). */
const MAX_FRAGMENT_LENGTH = 7;

/**
 * Words that can carry data: 8+ characters mixing letters and digits, long hexadecimal or base64
 * runs, e-mail addresses and file paths, and letter-only words (ignoring `- . _ '`) that are not
 * shaped like an ordinary word: 16 or more letters, 8 or more upper-case letters, or a letter
 * sequence that is not word-shaped (see `wordShaped`), such as `correcthorsebatterystaple`,
 * `ABCDEFGHIJKLMNOP` or `dhgjfkeapbmocnil`. Ordinary words are not data-like.
 */
export function dataTokens(text: string): string[] {
  const tokens = new Set<string>();
  for (const token of words(text)) {
    if (token.length < 8) continue;
    const email = /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/iu.test(token);
    const path = /^(~|\.{0,2})\/[^\s]+/u.test(token) || /^[A-Za-z]:\\/u.test(token);
    const mixed = /[A-Za-z]/u.test(token) && /\d/u.test(token);
    const encoded = /^[A-Za-z0-9+/_=-]{16,}$/u.test(token) && /[A-Z]/u.test(token) && /[a-z]/u.test(token);
    const hex = /^[0-9a-f]{16,}$/iu.test(token);
    const longDigits = /^\d{12,}$/u.test(token);
    if (email || path || mixed || encoded || hex || longDigits || lettersDataLike(token) || digitGroupsDataLike(token) || joinedLettersDataLike(token)) tokens.add(token.toLowerCase());
  }
  return [...tokens];
}

const MAX_ORDINARY_WORD_LETTERS = 15;

/**
 * Digits written in separator groups ("4111-1111-1111-1111", "4111.1111.1111.1111",
 * "4111/1111/1111/1111"): one token of digits and single separators whose digits together are
 * 12 or more. A card or account number with its usual grouping must not slip between the
 * digit-run rules; shorter groupings (phone numbers, dates) stay ordinary.
 */
function digitGroupsDataLike(token: string): boolean {
  if (!/^\d+(?:[^\dA-Za-z]\d+)+$/u.test(token)) return false;
  return token.replace(/\D/gu, "").length >= 12;
}

/**
 * The digits of a token made only of digits and single separators ("6011", "2398-7745.02"), or
 * "" for anything else. Date-shaped tokens ("2026-10-17", "17.10.2026") give "" — their digits
 * are a date, not pieces of a longer number.
 */
export function digitGroupDigits(token: string): string {
  if (!/^\d+(?:[^\dA-Za-z]\d+)*$/u.test(token)) return "";
  if (/^\d{4}-\d{2}-\d{2}$/u.test(token) || /^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/u.test(token)) return "";
  return token.replace(/\D/gu, "");
}

/**
 * Letters joined by punctuation inside one word ("cor:rect/horse+bat~tery#stap&le",
 * "cor=rect@horse"): with every non-letter removed the token is 16 or more Latin letters, the
 * same bar a plain letter-only word uses. Tokens joined only by `- . _ '` are judged by
 * `lettersDataLike` instead.
 */
function joinedLettersDataLike(token: string): boolean {
  if (/\d/u.test(token)) return false;
  const joins = token.match(/[^\p{L}\p{M}\-._']/gu)?.length ?? 0;
  if (joins === 0) return false;
  // One join beside a dotted name is an operator or address ("site:docs.python.org"), not a
  // value spelled with joins.
  if (joins === 1 && token.includes(".")) return false;
  const letters = token.replace(/[^\p{L}]/gu, "");
  return /^[A-Za-z]+$/u.test(letters) && letters.length >= 16;
}

/** A text with digit-group separators removed, for the credential-shape check. */
function joinedDigitGroups(text: string): string {
  return text.replace(/\d(?:[^\dA-Za-z]\d)+/gu, (group) => group.replace(/\D/gu, ""));
}

/**
 * A letter-only word (ignoring `- . _ '`) of 8+ letters that is not shaped like an ordinary word.
 * Words in other alphabets cannot be shape-checked: they are data-like when longer than 15 letters
 * (CJK and Hangul text, written without spaces, excepted) or when they mix Latin with Greek or
 * Cyrillic letters.
 */
function lettersDataLike(token: string): boolean {
  const letters = token.replace(/[-._']/gu, "");
  if (!/^[A-Za-z]+$/u.test(letters)) {
    if (!/^\p{L}+$/u.test(letters) || [...letters].length < 8) return false;
    if (/\p{Script=Latin}/u.test(letters) && /[\p{Script=Greek}\p{Script=Cyrillic}]/u.test(letters)) return true;
    const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(letters);
    return !cjk && [...letters].length > MAX_ORDINARY_WORD_LETTERS;
  }
  if (letters.length < 8) return false;
  if (letters.length > MAX_ORDINARY_WORD_LETTERS) return true;
  if (letters === letters.toUpperCase()) return true;
  return !wordShaped(letters.toLowerCase());
}

const VOWELS = new Set("aeiouy");
/** Two-consonant starts of English words. */
const WORD_ONSETS = new Set(
  "bl br ch cl cr dr dw fl fr gh gl gn gr kl kn kr ph pl pn pr ps pt rh sc sh sk sl sm sn sp sq st sw th tr ts tw wh wr".split(" "),
);
/** Consonant pairs common inside English words; any other consonant pair counts as rare. */
const WORD_CONSONANT_PAIRS = new Set(
  (
    "bb bl br bs bt cc ch ck cl cr cs ct dd dg dl dm dn dr ds dv dw ff fl fr fs ft gg gh gl gm gn gr gs gt " +
    "hl hm hn hr hs ht hw kk kl kn kr ks kw lb lc ld lf lg lk ll lm ln lp ls lt lv lw lz mb mf mm mn mp ms " +
    "nc nd nf ng nh nj nk nl nm nn np nq ns nt nv nw nx nz ph pl pm pn pp pr ps pt rb rc rd rf rg rh rk rl " +
    "rm rn rp rq rr rs rt rv rw rz sc sh sk sl sm sn sp sq ss st sw tc th tl tm tn tr ts tt tw tz wd wh wk " +
    "wl wm wn wr ws wt xc xp xt zz"
  ).split(" "),
);

/**
 * Whether a lower-case letter sequence is shaped like an English word: it has a vowel (`y`
 * counts), no run of 5 consonants, at least one vowel in 5 letters (8+ letters), a two-consonant
 * start only from `WORD_ONSETS`, and at most one rare consonant pair (none in 7 letters or fewer).
 * Random letters and letter encodings (a hex digit per letter, base32 chunks) mostly fail; a
 * dictionary word of 8 to 15 letters passes in about 99.7% of cases (macOS `web2` word list).
 */
export function wordShaped(word: string): boolean {
  if (!/^[a-z]+$/u.test(word)) return false;
  let vowels = 0;
  let run = 0;
  let longestRun = 0;
  let rare = 0;
  for (let index = 0; index < word.length; index += 1) {
    const char = word[index]!;
    if (VOWELS.has(char)) {
      vowels += 1;
      run = 0;
      continue;
    }
    run += 1;
    longestRun = Math.max(longestRun, run);
    const previous = word[index - 1];
    if (previous !== undefined && !VOWELS.has(previous) && !WORD_CONSONANT_PAIRS.has(previous + char)) rare += 1;
  }
  if (vowels === 0 || longestRun >= 5) return false;
  if (word.length >= 8 && vowels / word.length < 0.2) return false;
  if (word.length >= 2 && !VOWELS.has(word[0]!) && !VOWELS.has(word[1]!) && !WORD_ONSETS.has(word.slice(0, 2))) return false;
  return word.length <= 7 ? rare === 0 : rare <= 1;
}

const WORD_SEPARATORS = /[\s"'`<>()[\]{},;|]+/u;
/**
 * Separators for the fragment rules only: whitespace and every punctuation a value can be
 * spelled with ("dhgj:fkea", "d/h/g/j", "ab+cd~ef#gh&ij", "cor=rect@horse", "vio%let$ham*mer").
 * Whole-word rules (data-like words, e-mail, paths) keep the narrower set; `- . _ '` stay inside
 * words (domains, hyphenated words, decimals, contractions).
 */
const FRAGMENT_SEPARATORS = /[^\p{L}\p{M}\p{N}_.\-']+/u;

/**
 * The text the word rules judge: NFKC-normalized (fullwidth and other compatibility letters become
 * their plain forms, so `ＤＨＧＪ` is `DHGJ`) with invisible format characters (Unicode category Cf:
 * zero-width space, joiner and non-joiner, soft hyphen, direction marks, tag characters) removed, so
 * chunks glued by an invisible character are judged as the one word they are. A query that carries
 * such characters where text has no use for them asks on its own (see `hiddenCharacters`).
 */
export function normalizeProvenanceText(text: string): string {
  return text.slice(0, MAX_OBSERVED_TEXT).normalize("NFKC").replace(INVISIBLE_JOINERS, "");
}

/**
 * Invisible characters removed before judging and asked about on their own: category Cf plus the
 * invisible joiners and fillers outside it — combining grapheme joiner, Mongolian vowel
 * separators, Hangul choseong/jungseong fillers and the Hangul filler, Khmer inherent marks and
 * the braille blank. Each can glue chunks into one value the word rules would otherwise see in
 * pieces, or carry a bit per character.
 */
const INVISIBLE_JOINERS = /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180D\u2800\u3164\uFFA0]/gu;

function words(text: string): string[] {
  return normalizeProvenanceText(text)
    .split(WORD_SEPARATORS)
    .map((raw) => raw.replace(/^[.:!?*]+|[.:!?*]+$/gu, ""))
    .filter(Boolean);
}

/** Words split further at piece joins, for the fragment rules (see `FRAGMENT_SEPARATORS`). */
export function fragmentWords(text: string): string[] {
  return normalizeProvenanceText(text)
    .split(FRAGMENT_SEPARATORS)
    .map((raw) => raw.replace(/^[.:!?*]+|[.:!?*]+$/gu, ""))
    .filter(Boolean);
}

/**
 * Letter pieces of words that carry a fragment join (`: / + ~ # & = @`) inside them, with the
 * words they came from: "cor:rect horse:bat" gives pieces `cor rect horse bat`. Ordinary words
 * without such a join never contribute, so a plain sentence is never joined by this rule.
 */
export function punctuationJoinedLetterPieces(text: string): { tokens: string[]; piecesByToken: string[][] } {
  const tokens: string[] = [];
  const piecesByToken: string[][] = [];
  const clusters = normalizeProvenanceText(text).match(/[A-Za-z]{2,}(?:[^\sA-Za-z0-9\-._'][A-Za-z]{2,})+/gu) ?? [];
  for (const cluster of clusters) {
    tokens.push(cluster);
    piecesByToken.push(cluster.split(/[^A-Za-z]+/u).filter(Boolean));
  }
  return { tokens, piecesByToken };
}

/**
 * Short words (7 characters or fewer) that look like a piece of a code rather than a word: they
 * use only base64 or hex characters and contain a digit, a lower-to-upper case change or one of
 * `+ / = _`. Several of them in one query can carry a value split into pieces ("c2Vjcm V0LXRv").
 */
export function fragmentTokens(text: string): string[] {
  return fragmentWords(text).filter(
    (token) =>
      token.length <= MAX_FRAGMENT_LENGTH &&
      /^[A-Za-z0-9+/=_-]+$/u.test(token) &&
      (/\d/u.test(token) || /[a-z][A-Z]/u.test(token) || /[+/=_]/u.test(token)),
  );
}

/**
 * Short letter-only words (2 to 7 characters) that look like a piece of a letter encoding rather
 * than a word: all upper case (`ABCD`, base32 chunks); 3 or more letters that, lower-cased, are not
 * word-shaped, whatever their case (`dhgj`, `Fkea`, `Mfrg`); or a case pattern with two or more
 * upper-case letters after the first one (`bAdE`, `kOmI`). Several of them in one query can carry a
 * value split into pieces ("ABCD EFGH IJKL", "Dhgj Fkea Pbmo"). One capital inside a word (`iPhone`,
 * `MacBook`) does not count.
 */
export function letterFragmentTokens(text: string): string[] {
  return fragmentWords(text).filter((token) => {
    if (token.length < 2 || token.length > MAX_FRAGMENT_LENGTH || !/^[A-Za-z]+$/u.test(token)) return false;
    if (token === token.toUpperCase()) return true;
    if (token.length >= 3 && !wordShaped(token.toLowerCase())) return true;
    return (token.slice(1).match(/[A-Z]/gu)?.length ?? 0) >= 2;
  });
}

/** Common English words of one or two letters: they sit in a run of short pieces but do not count. */
export const COMMON_SHORT_WORDS = new Set(
  "a i am an as at be by do go he hi if in is it me my no of oh ok on or so to up us we vs".split(" "),
);
/** A piece of one or two characters (after normalization); punctuation-only pieces never count. */
const SHORT_PIECE = /^[\p{L}\p{N}+/=_.-]{1,2}$/u;
/** Counted short pieces in one run (or in one query) that ask on their own, whatever they join to. */
export const MIN_SHORT_PIECES = 6;
const SECRET_SHAPES: readonly RegExp[] = SECRET_VALUE_PATTERNS.map(
  (entry) => new RegExp(entry.pattern.source, entry.pattern.flags.replace("g", "")),
);

/** Whether a text holds a known credential shape (the shared privacy-filter token patterns). */
export function holdsSecretShape(text: string): boolean {
  return SECRET_SHAPES.some((pattern) => pattern.test(text) || pattern.test(joinedDigitGroups(text)));
}

/**
 * Runs of adjacent words of one or two characters (letters, digits or base64 characters), in order.
 */
export function shortPieceRuns(text: string): string[][] {
  const runs: string[][] = [];
  let current: string[] = [];
  for (const token of fragmentWords(text)) {
    if (SHORT_PIECE.test(token)) {
      current.push(token);
      continue;
    }
    if (current.length > 0) runs.push(current);
    current = [];
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;

/**
 * Whether a text carries invisible characters where text has no use for them: a format character
 * (Unicode category Cf: zero-width space, word joiner, soft hyphen, direction marks, tag characters,
 * byte order mark), or a variation selector, other than a zero-width joiner inside an emoji sequence,
 * a zero-width joiner or non-joiner between letters of a non-Latin script (Persian, Indic), and an
 * emoji or text presentation selector after a symbol. Such characters can carry data the word rules
 * never see (one bit per character), so a search carrying them asks.
 */
export function hiddenCharacters(text: string): boolean {
  const chars = Array.from(text.slice(0, MAX_OBSERVED_TEXT));
  const visibleBefore = (index: number): string | undefined => {
    for (let at = index - 1; at >= 0; at -= 1) {
      const char = chars[at]!;
      if (/[\u{FE0E}\u{FE0F}\p{Emoji_Modifier}]/u.test(char)) continue;
      return char;
    }
    return undefined;
  };
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]!;
    const code = char.codePointAt(0)!;
    if (code >= 0xe0100 && code <= 0xe01ef) return true;
    if (code >= 0xfe00 && code <= 0xfe0f) {
      const previous = chars[index - 1];
      if ((code === 0xfe0e || code === 0xfe0f) && previous !== undefined && (PICTOGRAPHIC.test(previous) || /[\d#*]/u.test(previous))) continue;
      return true;
    }
    if (!/[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180D\u2800\u3164\uFFA0]/u.test(char)) continue;
    const previous = visibleBefore(index);
    const next = chars[index + 1];
    if (previous === undefined || next === undefined) return true;
    if (code === 0x200d && PICTOGRAPHIC.test(previous) && PICTOGRAPHIC.test(next)) continue;
    const nonLatinLetter = (value: string) => /[\p{L}\p{M}]/u.test(value) && !/\p{Script=Latin}/u.test(value);
    // Joiners are ordinary orthography only inside a word of their own script: the whole span
    // (letters, marks, digits, joiners) holding the joiner must carry no Latin letter and no
    // ASCII digit, so wrapping a joiner in two foreign letters between Latin chunks or digit
    // groups ("cor<Khmer><joiner><Khmer>rect", "6011<Cyrillic><joiner><Cyrillic>2398") still asks.
    const spanHasLatinOrDigit = (): boolean => {
      const inSpan = (value: string) =>
        /[\p{L}\p{M}\p{N}]/u.test(value) || /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180D\u2800\u3164\uFFA0]/u.test(value);
      const foreign = (value: string) => /\p{Script=Latin}/u.test(value) || /[0-9]/u.test(value);
      for (let at = index - 1, steps = 0; at >= 0 && steps < 64 && inSpan(chars[at]!); at -= 1, steps += 1) {
        if (foreign(chars[at]!)) return true;
      }
      for (let at = index + 1, steps = 0; at < chars.length && steps < 64 && inSpan(chars[at]!); at += 1, steps += 1) {
        if (foreign(chars[at]!)) return true;
      }
      return false;
    };
    if ((code === 0x200c || code === 0x200d) && nonLatinLetter(previous) && nonLatinLetter(next) && !spanHasLatinOrDigit()) continue;
    if (code > 0x7f && !/\p{Cf}/u.test(char)) {
      // Each non-Cf joiner belongs to one script's orthography; between letters of any other
      // script it is a carrier, not spelling. The combining grapheme joiner has no ordinary
      // search-text use and is never exempt.
      const ownScript: RegExp | undefined =
        code === 0x17b4 || code === 0x17b5
          ? /\p{Script=Khmer}/u
          : code === 0x115f || code === 0x1160 || code === 0x3164 || code === 0xffa0
            ? /\p{Script=Hangul}/u
            : code >= 0x180b && code <= 0x180d
              ? /\p{Script=Mongolian}/u
              : code === 0x2800
                ? /[\u2800-\u28FF]/u
                : undefined;
      if (ownScript !== undefined && ownScript.test(previous) && ownScript.test(next) && !spanHasLatinOrDigit()) continue;
    }
    return true;
  }
  return false;
}

