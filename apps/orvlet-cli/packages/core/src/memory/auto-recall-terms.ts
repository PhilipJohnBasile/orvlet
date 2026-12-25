// Words of automatic memory recall (specs/memory-auto-recall.md, "Words"). Pure. The memory
// ranking's tokens (ranking.ts) with two additions that only the unrequested recall applies:
// request words that say nothing about a message's subject are stop words, and English inflections
// are normalized, so "Why does the build fail?" matches a memory that says "the build failed"
// while "Add a new button" does not match a memory about adding new dependencies.

import { tokenizeMemoryText } from "./ranking.js";

/**
 * Words found in almost any request (verbs of asking, filler, pronouns, polite forms). Subject
 * words such as "fix", "build", "deploy" or "test" are deliberately absent.
 */
export const AUTO_RECALL_REQUEST_STOP_WORDS: ReadonlySet<string> = new Set([
  "add", "added", "adding", "new", "run", "running", "ran", "can", "could", "would", "should", "shall",
  "may", "might", "must", "please", "make", "made", "use", "used", "using", "get", "got", "getting",
  "need", "needs", "want", "wants", "like", "just", "also", "now", "then", "there", "here", "why",
  "where", "which", "who", "whom", "whose", "all", "any", "some", "no", "not", "yes", "ok", "okay",
  "so", "if", "but", "up", "out", "into", "over", "again", "still", "one", "me", "my", "mine", "us",
  "let", "lets", "s", "t", "don", "doesn", "didn", "isn", "aren", "wasn", "won", "am", "been",
  "being", "had", "having", "than", "too", "very", "more", "most", "other", "such", "only", "own",
  "same", "these", "those", "they", "them", "their", "he", "she", "his", "her", "him", "after",
  "before", "because", "while", "each", "both", "hi", "hello", "thanks", "thank", "help", "know",
  "think", "see", "look", "try", "tell", "show", "give", "go", "going", "way", "thing", "things",
  "something", "anything", "really", "maybe", "sure", "well", "good", "great", "right",
]);

const MIN_STEM_LENGTH = 3;
const NORMALIZABLE = /^[a-z]+$/u;
const KEEP_DOUBLED = new Set(["l", "s", "z"]);

function undoDoubledConsonant(word: string): string {
  if (word.length < 4) return word;
  const last = word.at(-1)!;
  return last === word.at(-2) && !"aeiou".includes(last) && !KEEP_DOUBLED.has(last) ? word.slice(0, -1) : word;
}

/**
 * Light English suffix normalization of an ASCII word longer than three letters: plural `-s`,
 * `-es`, `-ies`; `-ing` and `-ed` (undoing a doubled final consonant); a final `-e`. Other words
 * (other scripts, digits, short words) are returned unchanged.
 */
export function normalizeRecallTerm(token: string): string {
  if (token.length <= MIN_STEM_LENGTH || !NORMALIZABLE.test(token)) return token;
  let word = token;
  if (word.endsWith("ies") && word.length > 4) word = `${word.slice(0, -3)}y`;
  else if (word.endsWith("sses")) word = word.slice(0, -2);
  else if (word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us") && !word.endsWith("is")) word = word.slice(0, -1);
  if (word.endsWith("ing") && word.length - 3 >= MIN_STEM_LENGTH) word = undoDoubledConsonant(word.slice(0, -3));
  else if (word.endsWith("ed") && word.length - 2 >= MIN_STEM_LENGTH) word = undoDoubledConsonant(word.slice(0, -2));
  if (word.endsWith("e") && word.length > MIN_STEM_LENGTH + 1) word = word.slice(0, -1);
  return word;
}

/** The normalized content words of a text, in order (duplicates kept, as BM25 counts them). */
export function autoRecallTokens(text: string): string[] {
  return tokenizeMemoryText(text)
    .filter((token) => !AUTO_RECALL_REQUEST_STOP_WORDS.has(token))
    .map(normalizeRecallTerm);
}
