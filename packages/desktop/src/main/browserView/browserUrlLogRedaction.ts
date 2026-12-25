import { createHash } from "node:crypto";

/**
 * Browser URLs can carry search terms, tokens, session IDs and embedded credentials. Diagnostics
 * keep only what is needed to correlate a log line: the origin (without user info), the length of
 * the path and a short one-way hash of the full URL. Query strings, fragments and credentials are
 * never written.
 */
export function redactBrowserUrlForLog(url: string | null | undefined): string {
  if (!url) return "none";
  const hash = createHash("sha256").update(url).digest("hex").slice(0, 8);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `invalid-url#${hash}`;
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    const pathLength = parsed.pathname === "/" ? 0 : parsed.pathname.length;
    return `${parsed.origin} path=${pathLength} #${hash}`;
  }
  if (parsed.href === "about:blank") return "about:blank";
  return `${parsed.protocol} #${hash}`;
}

export function redactBrowserUrlListForLog(urls: readonly (string | null | undefined)[]): string {
  return `[${urls.map((url) => redactBrowserUrlForLog(url)).join(", ")}]`;
}
