// Optional local neural lane of the privacy filter (specs/privacy-filter.md, "Neural detection").
// Pure: turns a BERT token classifier's per-token labels (from the Orvlet Engine `token-classify`
// task) into exact character spans of the original text, maps model labels to the filter's neural
// categories, and measures precision and recall on labelled spans. No I/O.
import {
  PRIVACY_FILTER_NEURAL_CATEGORIES,
  type PrivacyFilterNeuralCategory,
} from "./categories.js";
import type { PrivacyFilterDetection } from "./detectors.js";

/** One decorated input token with its predicted label, as the engine returns it. */
export interface NeuralTokenLabel {
  token: string;
  special: boolean;
  label: string;
  probability: number;
}

export interface NeuralWord {
  start: number;
  end: number;
  /** The word as the tokenizer normalizes it (lower case and without accents for uncased models). */
  normalized: string;
}

export class NeuralAlignmentError extends Error {
  constructor(message: string) {
    super(`Neural detection: ${message}`);
    this.name = "NeuralAlignmentError";
  }
}

/** Model entity types (after the B-/I- prefix) and the neural category each one is redacted as. */
const ENTITY_CATEGORY: Readonly<Record<string, PrivacyFilterNeuralCategory>> = {
  PERSON: "person",
  PER: "person",
  LOCATION: "location",
  LOC: "location",
  ORGANIZATION: "organization",
  ORG: "organization",
  US_PASSPORT: "id_number",
  US_DRIVER_LICENSE: "id_number",
  US_ITIN: "id_number",
  US_BANK_NUMBER: "id_number",
  US_LICENSE_PLATE: "id_number",
};

/** The neural category of a model entity type, or undefined for types the lane does not redact. */
export function neuralCategoryOfEntity(entity: string): PrivacyFilterNeuralCategory | undefined {
  return ENTITY_CATEGORY[entity.toUpperCase()];
}

function isControl(code: number): boolean {
  if (code === 0x09 || code === 0x0a || code === 0x0d) return false;
  return /\p{Cc}|\p{Cf}/u.test(String.fromCodePoint(code));
}

function isWhitespace(char: string): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r" || /\p{Zs}/u.test(char);
}

function isPunctuation(code: number): boolean {
  if ((code >= 33 && code <= 47) || (code >= 58 && code <= 64) || (code >= 91 && code <= 96) || (code >= 123 && code <= 126)) return true;
  return /\p{P}/u.test(String.fromCodePoint(code));
}

function isCjk(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x20000 && code <= 0x2a6df) ||
    (code >= 0x2a700 && code <= 0x2b73f) || (code >= 0x2b740 && code <= 0x2b81f) || (code >= 0x2b820 && code <= 0x2ceaf) ||
    (code >= 0xf900 && code <= 0xfaff) || (code >= 0x2f800 && code <= 0x2fa1f)
  );
}

function normalizeWord(word: string, lowercase: boolean): string {
  if (!lowercase) return word;
  return word.toLowerCase().normalize("NFD").replace(/\p{Mn}/gu, "");
}

/**
 * The words of BERT's basic tokenizer, with their offsets in `text`: control characters, NUL and
 * U+FFFD are dropped, white space separates words, and each punctuation character and each CJK
 * ideograph is a word of its own.
 */
export function bertBasicWords(text: string, options: { lowercase: boolean }): NeuralWord[] {
  const words: NeuralWord[] = [];
  let start = -1;
  let last = -1;
  let raw = "";
  const flush = () => {
    if (start >= 0) {
      const normalized = normalizeWord(raw, options.lowercase);
      if (normalized.length > 0) words.push({ start, end: last, normalized });
    }
    start = -1;
    raw = "";
  };
  let index = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    const end = index + char.length;
    if (code === 0 || code === 0xfffd || isControl(code)) {
      // Dropped by the tokenizer: it neither ends a word nor belongs to its normalized text.
    } else if (isWhitespace(char)) {
      flush();
    } else if (isPunctuation(code) || isCjk(code)) {
      flush();
      const normalized = normalizeWord(char, options.lowercase);
      if (normalized.length > 0) words.push({ start: index, end, normalized });
    } else {
      if (start < 0) start = index;
      raw += char;
      last = end;
    }
    index = end;
  }
  flush();
  return words;
}

/**
 * Assigns the engine's tokens (without the boundary tokens) to the basic words. Each word must be
 * exactly its WordPiece tokens joined (`##` continuations), or a single unknown token. Anything else
 * means the tokenizer differs from this model of it, and alignment fails: the caller then falls back
 * to the deterministic filter rather than guessing offsets.
 */
export function alignNeuralTokens(
  words: readonly NeuralWord[],
  tokens: readonly NeuralTokenLabel[],
  options: { unknownToken?: string } = {},
): Array<{ word: NeuralWord; first: NeuralTokenLabel; tokens: NeuralTokenLabel[] }> {
  const unknown = options.unknownToken ?? "[UNK]";
  const inner = tokens.filter((token, index) => !(token.special && (index === 0 || index === tokens.length - 1)));
  const result: Array<{ word: NeuralWord; first: NeuralTokenLabel; tokens: NeuralTokenLabel[] }> = [];
  let cursor = 0;
  for (const word of words) {
    const first = inner[cursor];
    if (!first) throw new NeuralAlignmentError("the model returned fewer tokens than the text has words.");
    if (first.token === unknown) {
      result.push({ word, first, tokens: [first] });
      cursor += 1;
      continue;
    }
    let built = "";
    const used: NeuralTokenLabel[] = [];
    while (built.length < word.normalized.length) {
      const token = inner[cursor];
      if (!token) throw new NeuralAlignmentError("the model's tokens end inside a word.");
      const piece = used.length === 0 ? token.token : token.token.startsWith("##") ? token.token.slice(2) : null;
      if (piece === null || piece.length === 0) throw new NeuralAlignmentError(`unexpected token ${JSON.stringify(token.token)}.`);
      built += piece;
      used.push(token);
      cursor += 1;
    }
    if (built !== word.normalized) {
      throw new NeuralAlignmentError(`the tokens ${JSON.stringify(built)} do not spell the word ${JSON.stringify(word.normalized)}.`);
    }
    result.push({ word, first: used[0]!, tokens: used });
  }
  if (cursor !== inner.length) throw new NeuralAlignmentError("the model returned more tokens than the text has words.");
  return result;
}

export interface NeuralSpanOptions {
  categories: readonly PrivacyFilterNeuralCategory[];
  /** Spans whose mean word probability is below this are dropped. */
  minScore: number;
  lowercase: boolean;
}

export interface NeuralSpan extends PrivacyFilterDetection {
  category: PrivacyFilterNeuralCategory;
  score: number;
  /** The model's entity type, for inspection. */
  entity: string;
}

/**
 * Word-level BIO aggregation: a word takes the label of its first token; `B-X` starts an entity, `I-X`
 * continues an entity of the same type (or starts one after anything else). The span runs from its
 * first word's start to its last word's end in the original text.
 */
export function neuralSpansFromTokens(
  text: string,
  tokens: readonly NeuralTokenLabel[],
  options: NeuralSpanOptions,
): NeuralSpan[] {
  const aligned = alignNeuralTokens(bertBasicWords(text, { lowercase: options.lowercase }), tokens);
  type Entity = { entity: string; words: Array<{ start: number; end: number; score: number; punctuation: boolean }> };
  const entities: Entity[] = [];
  let open: Entity | undefined;
  for (const { word, first } of aligned) {
    const match = /^([BI])-(.+)$/u.exec(first.label);
    if (!match) {
      open = undefined;
      continue;
    }
    const [, tag, entity] = match;
    const item = { start: word.start, end: word.end, score: first.probability, punctuation: /^\p{P}+$/u.test(text.slice(word.start, word.end)) };
    if (tag === "I" && open && open.entity === entity) {
      open.words.push(item);
      continue;
    }
    open = { entity: entity!, words: [item] };
    entities.push(open);
  }
  // A leading or trailing comma or period the model labelled with the entity is not part of it.
  for (const entity of entities) {
    while (entity.words.length > 1 && entity.words.at(-1)!.punctuation) entity.words.pop();
    while (entity.words.length > 1 && entity.words[0]!.punctuation) entity.words.shift();
  }
  // Checkpoints that tag every word of a name `B-` ("Dana" B-PERSON, "Whitfield" B-PERSON) give one
  // entity per word; entities of the same type separated only by spaces or tabs are one span.
  const merged: Entity[] = [];
  for (const entity of entities.filter((item) => !item.words.every((word) => word.punctuation))) {
    const previous = merged.at(-1);
    const gap = previous ? text.slice(previous.words.at(-1)!.end, entity.words[0]!.start) : "";
    if (previous && previous.entity === entity.entity && /^[ \t]{1,2}$/u.test(gap)) previous.words.push(...entity.words);
    else merged.push({ entity: entity.entity, words: [...entity.words] });
  }
  const wanted = new Set(options.categories);
  const spans: NeuralSpan[] = [];
  for (const entity of merged) {
    if (entity.words.every((word) => word.punctuation)) continue;
    const category = neuralCategoryOfEntity(entity.entity);
    const score = entity.words.reduce((sum, word) => sum + word.score, 0) / entity.words.length;
    if (!category || !wanted.has(category) || score < options.minScore) continue;
    const start = entity.words[0]!.start;
    const end = entity.words.at(-1)!.end;
    spans.push({ start, end, value: text.slice(start, end), category, score, entity: entity.entity });
  }
  return spans;
}

/**
 * Splits a long text into pieces the encoder window can hold, at line breaks or white space, never
 * inside a word. Offsets of each piece are kept so spans map back to the whole text.
 */
export function neuralTextChunks(text: string, maxChars: number): Array<{ offset: number; text: string }> {
  const chunks: Array<{ offset: number; text: string }> = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + maxChars);
    if (end < text.length) {
      const window = text.slice(offset, end);
      const breakAt = Math.max(window.lastIndexOf("\n"), window.search(/\s\S*$/u));
      if (breakAt > 0) end = offset + breakAt + 1;
    }
    const piece = text.slice(offset, end);
    if (piece.trim().length > 0) chunks.push({ offset, text: piece });
    offset = end;
  }
  return chunks;
}

export interface NeuralEvaluation {
  category: PrivacyFilterNeuralCategory;
  gold: number;
  predicted: number;
  /** Predicted spans that exactly match a gold span of the same category. */
  exact: number;
  /** Predicted spans that overlap a gold span of the same category. */
  overlapping: number;
  precision: number;
  recall: number;
  overlapPrecision: number;
  overlapRecall: number;
}

/** Precision and recall per category, exact and overlap matching. */
export function evaluateNeuralSpans(
  gold: readonly Pick<NeuralSpan, "start" | "end" | "category">[],
  predicted: readonly Pick<NeuralSpan, "start" | "end" | "category">[],
): NeuralEvaluation[] {
  const ratio = (a: number, b: number) => (b === 0 ? 1 : a / b);
  return PRIVACY_FILTER_NEURAL_CATEGORIES.map((category) => {
    const g = gold.filter((span) => span.category === category);
    const p = predicted.filter((span) => span.category === category);
    const exact = p.filter((span) => g.some((item) => item.start === span.start && item.end === span.end)).length;
    const overlapping = p.filter((span) => g.some((item) => span.start < item.end && item.start < span.end)).length;
    const goldExact = g.filter((item) => p.some((span) => item.start === span.start && item.end === span.end)).length;
    const goldOverlap = g.filter((item) => p.some((span) => span.start < item.end && item.start < span.end)).length;
    return {
      category,
      gold: g.length,
      predicted: p.length,
      exact,
      overlapping,
      precision: ratio(exact, p.length),
      recall: ratio(goldExact, g.length),
      overlapPrecision: ratio(overlapping, p.length),
      overlapRecall: ratio(goldOverlap, g.length),
    };
  });
}
