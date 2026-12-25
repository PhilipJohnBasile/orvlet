// Browser origins the user trusts to call the local API (row 2375, specs/orvlet-engine-serving.md "Trusted origins").
// An origin is exactly `scheme://host[:port]`; anything else is dropped rather than guessed at.

/** The normalized origin, or null when the text is not a plain http(s) origin. */
export function normalizeTrustedOrigin(text: string): string | null {
  const trimmed = text.trim();
  if (!/^https?:\/\//iu.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** A list read entry by entry: invalid entries and repeats are dropped, at most 20 are kept. */
export function normalizeTrustedOrigins(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  for (const value of values) {
    const origin = typeof value === "string" ? normalizeTrustedOrigin(value) : null;
    if (origin) seen.add(origin);
    if (seen.size >= 20) break;
  }
  return [...seen];
}
