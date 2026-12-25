// ============================================================
// Token Estimation
// ============================================================

import { ESTIMATED_TOKEN_CHAR_DIVISOR } from "@orvlet/shared";

/**
 * Estimate the token count of text
 * Estimate by character count, giving Chinese characters extra weight
 * This is a coarse estimate, good enough for debugging and monitoring
 */
export function estimateTokens(text: string): number {
  // Chinese characters usually take more tokens than English characters; count them as two characters.
  const chineseChars = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const otherChars = text.length - chineseChars;

  return Math.ceil((chineseChars * 2 + otherChars) / ESTIMATED_TOKEN_CHAR_DIVISOR);
}
