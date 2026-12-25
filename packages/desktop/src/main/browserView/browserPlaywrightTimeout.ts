const PLAYWRIGHT_DEFAULT_TIMEOUT_MS = 3_000;

/**
 * Calls into normal Playwright operations for inbound browsers use a short failure budget: default 3s, with the maximum given at the call site.
 * Previously IAB directly used 30s, causing mistaken assumptions that locators were invalid long-term; a unified normalizer avoids changing each adapter again.
 */
export function normalizePlaywrightTimeout(
  timeoutMs: number | undefined,
  max = PLAYWRIGHT_DEFAULT_TIMEOUT_MS,
): number {
  const requested = typeof timeoutMs === "number" ? timeoutMs : PLAYWRIGHT_DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(0, requested), max || PLAYWRIGHT_DEFAULT_TIMEOUT_MS);
}
