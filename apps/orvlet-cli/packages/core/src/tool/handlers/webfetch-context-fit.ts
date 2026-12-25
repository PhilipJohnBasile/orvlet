// Fits a fetched page into the model's remaining context window (specs/webfetch-context-fit.md).
import { MAX_MODEL_INPUT_CHARS } from "./webfetch-constants.js";

export const WEBFETCH_CHARS_PER_TOKEN = 4;
/** Share of the remaining window a page may fill; the rest is the answer, the next turns and estimate error. */
export const WEBFETCH_REMAINING_WINDOW_SHARE = 0.5;
/** A page is never cut below this, so a nearly full window still gets a useful excerpt. */
export const WEBFETCH_MIN_PAGE_CHARS = 2_000;

/** Characters of page text allowed given the window and current usage; the hard ceiling when unknown. */
export function webFetchCharBudget(contextWindow: number | undefined, usedTokens: number | undefined): number {
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return MAX_MODEL_INPUT_CHARS;
  }
  const used = usedTokens !== undefined && Number.isFinite(usedTokens) && usedTokens > 0 ? usedTokens : 0;
  const remaining = Math.max(0, contextWindow - used);
  const chars = Math.floor(remaining * WEBFETCH_REMAINING_WINDOW_SHARE * WEBFETCH_CHARS_PER_TOKEN);
  return Math.min(MAX_MODEL_INPUT_CHARS, Math.max(WEBFETCH_MIN_PAGE_CHARS, chars));
}

/** The visible note saying how much of the page was dropped. */
export function webFetchDroppedNote(droppedChars: number, keptChars: number): string {
  const tokens = Math.ceil(droppedChars / WEBFETCH_CHARS_PER_TOKEN);
  return `[WebFetch note: kept the first ${keptChars} characters of the page and dropped ${droppedChars} characters (about ${tokens} tokens) to fit the model's remaining context window.]`;
}
