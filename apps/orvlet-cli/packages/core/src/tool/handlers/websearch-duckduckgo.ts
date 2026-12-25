// DuckDuckGo HTML results page parser (specs/web-search.md). This reads a page meant for people, so
// it is best effort: result rows are `div.result` with an `a.result__a` title link, an optional
// `.result__snippet` and, on recent pages, a timestamp in `.result__extras__url`. Sponsored rows
// (`result--ad`, links through `duckduckgo.com/y.js`) are skipped.

export interface DuckDuckGoRawResult {
  title: string;
  url: string;
  snippet?: string;
  pageAge?: string;
}

const RESULT_BLOCK =
  /<div\b[^>]*\bclass="([^"]*\bresult\b[^"]*)"[^>]*>([\s\S]*?)(?=<div\b[^>]*\bclass="[^"]*\bresult\b|<div\b[^>]*\bclass="[^"]*\bnav-link\b|$)/g;
const TITLE_LINK = /<a\b[^>]*\bclass="[^"]*\bresult__a\b[^"]*"[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/;
const TITLE_LINK_HREF_FIRST = /<a\b[^>]*\bhref="([^"]+)"[^>]*\bclass="[^"]*\bresult__a\b[^"]*"[^>]*>([\s\S]*?)<\/a>/;
const SNIPPET =
  /<(a|div|span|td)\b[^>]*\bclass="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/\1>/;
const EXTRAS_URL = /<div\b[^>]*\bclass="[^"]*\bresult__extras__url\b[^"]*"[^>]*>([\s\S]*?)<\/div>/;

export function parseDuckDuckGoHtml(html: string): DuckDuckGoRawResult[] {
  const results: DuckDuckGoRawResult[] = [];
  for (const match of html.matchAll(RESULT_BLOCK)) {
    const classes = match[1] ?? "";
    const block = match[2] ?? "";
    if (/\bresult--ad\b/.test(classes)) continue;
    const title = TITLE_LINK.exec(block) ?? TITLE_LINK_HREF_FIRST.exec(block);
    if (!title?.[1] || !title[2]) continue;
    const url = unwrapResultUrl(title[1]);
    if (!url) continue;
    const snippet = SNIPPET.exec(block)?.[2];
    const pageAge = extractTimestamp(block);
    results.push({
      title: title[2],
      url,
      ...(snippet ? { snippet } : {}),
      ...(pageAge ? { pageAge } : {}),
    });
  }
  return results;
}

/** DuckDuckGo routes clicks through `//duckduckgo.com/l/?uddg=<target>`; returns the target. */
function unwrapResultUrl(href: string): string | undefined {
  const decoded = href.replace(/&amp;/gi, "&");
  if (/duckduckgo\.com\/y\.js/.test(decoded)) return undefined;
  const wrapped = /[?&]uddg=([^&]+)/.exec(decoded);
  if (wrapped?.[1]) {
    try {
      return decodeURIComponent(wrapped[1]);
    } catch {
      return undefined;
    }
  }
  if (decoded.startsWith("//")) return `https:${decoded}`;
  if (/^https?:\/\//i.test(decoded)) return decoded;
  return undefined;
}

function extractTimestamp(block: string): string | undefined {
  const extras = EXTRAS_URL.exec(block)?.[1];
  if (!extras) return undefined;
  for (const span of extras.matchAll(/<span\b[^>]*>([\s\S]*?)<\/span>/gi)) {
    const text = (span[1] ?? "").replace(/&nbsp;/gi, " ").replace(/<[^>]*>/g, "").trim();
    if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}|$)/.test(text)) return text;
  }
  return undefined;
}
