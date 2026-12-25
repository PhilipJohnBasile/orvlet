import type { WebSearchResultItem } from "@orvlet/contracts";
import type { WebSearchBackendId } from "@orvlet/shared";
import { parseDuckDuckGoHtml } from "./websearch-duckduckgo.js";
import {
  WEB_SEARCH_MAX_RESULTS,
  WEB_SEARCH_TITLE_MAX_CHARS,
  WEB_SEARCH_SNIPPET_MAX_CHARS,
  PAGE_AGE_MAX_CHARS,
  type RawResult,
  webSearchBackendError,
} from "./websearch-backend-contracts.js";

export function parseBackendBody(backend: WebSearchBackendId, body: string, label: string): RawResult[] {
  if (backend === "duckduckgo") return parseDuckDuckGoHtml(body);
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw webSearchBackendError(backend, `${label} returned a response that is not JSON.`, "invalid_json");
  }
  if (!isRecord(json)) {
    throw webSearchBackendError(backend, `${label} returned an unexpected response.`, "invalid_shape");
  }
  const invalid = () =>
    webSearchBackendError(backend, `${label} returned an unexpected response.`, "invalid_shape");
  switch (backend) {
    case "provider": {
      if (!Array.isArray(json.results)) throw invalid();
      return json.results.filter(isRecord).map((item) => ({
        title: item.title,
        url: item.url,
        snippet: item.snippet,
        pageAge: item.published,
      }));
    }
    case "searxng": {
      if (!Array.isArray(json.results)) throw invalid();
      return json.results.filter(isRecord).map((item) => ({
        title: item.title,
        url: item.url,
        snippet: item.content,
        pageAge: item.publishedDate,
      }));
    }
    case "brave": {
      // A query without web results has no `web` object.
      const web = isRecord(json.web) ? json.web : undefined;
      if (web && !Array.isArray(web.results)) throw invalid();
      const results = web && Array.isArray(web.results) ? web.results : [];
      return results.filter(isRecord).map((item) => ({
        title: item.title,
        url: item.url,
        snippet: item.description,
        pageAge: item.page_age ?? item.age,
      }));
    }
    case "tavily": {
      if (!Array.isArray(json.results)) throw invalid();
      return json.results.filter(isRecord).map((item) => ({
        title: item.title,
        url: item.url,
        snippet: item.content,
        pageAge: item.published_date,
      }));
    }
    case "exa": {
      if (!Array.isArray(json.results)) throw invalid();
      return json.results.filter(isRecord).map((item) => ({
        title: item.title,
        url: item.url,
        snippet: Array.isArray(item.highlights)
          ? item.highlights.filter((part) => typeof part === "string").join(" ")
          : (item.summary ?? item.text),
        pageAge: item.publishedDate,
      }));
    }
    case "kagi": {
      const data = json.data;
      if (isRecord(data)) {
        const search = Array.isArray(data.search) ? data.search : [];
        return search.filter(isRecord).map((item) => ({
          title: item.title,
          url: item.url,
          snippet: item.snippet,
          pageAge: item.time,
        }));
      }
      // Older answer shape: a flat list where `t: 0` is a search result.
      if (Array.isArray(data)) {
        return data
          .filter((item): item is Record<string, unknown> => isRecord(item) && item.t === 0)
          .map((item) => ({
            title: item.title,
            url: item.url,
            snippet: item.snippet,
            pageAge: item.published,
          }));
      }
      throw invalid();
    }
  }
}

/** Cleans, filters, deduplicates and caps results. Exported for tests. */
export function normalizeResults(
  raw: readonly RawResult[],
  allowedDomains?: readonly string[],
  blockedDomains?: readonly string[],
): WebSearchResultItem[] {
  const allowed = normalizeDomains(allowedDomains);
  const blocked = normalizeDomains(blockedDomains);
  const seen = new Set<string>();
  const results: WebSearchResultItem[] = [];
  for (const item of raw) {
    if (results.length >= WEB_SEARCH_MAX_RESULTS) break;
    const url = normalizeResultUrl(item.url);
    if (!url) continue;
    const host = url.hostname.toLowerCase();
    if (allowed.length > 0 && !allowed.some((domain) => hostMatches(host, domain))) continue;
    if (blocked.some((domain) => hostMatches(host, domain))) continue;
    const href = url.toString();
    const key = dedupeKey(url);
    if (seen.has(key)) continue;
    seen.add(key);
    const title = cleanText(item.title, WEB_SEARCH_TITLE_MAX_CHARS);
    const snippet = cleanText(item.snippet, WEB_SEARCH_SNIPPET_MAX_CHARS);
    const pageAge = normalizePageAge(item.pageAge);
    results.push({
      url: href,
      ...(title ? { title } : {}),
      ...(snippet ? { snippet } : {}),
      ...(pageAge ? { pageAge } : {}),
    });
  }
  return results;
}

function normalizeResultUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function dedupeKey(url: URL): string {
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const path = url.pathname.replace(/\/+$/, "");
  return `${host}${path}${url.search}`;
}

function normalizeDomains(domains: readonly string[] | undefined): string[] {
  return (domains ?? [])
    .map((domain) =>
      domain
        .trim()
        .toLowerCase()
        .replace(/^[a-z]+:\/\//, "")
        .replace(/^\*\./, "")
        .replace(/[/:].*$/, "")
        .replace(/\.$/, ""),
    )
    .filter((domain) => domain.length > 0);
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  "#39": "'",
};

/** Strips tags, decodes common entities, collapses whitespace and cuts at a word boundary. */
export function cleanText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value
    .replace(/<[^>]*>/g, " ")
    .replace(/&#(\d+);/g, (_, code: string) => safeFromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => safeFromCodePoint(Number.parseInt(code, 16)))
    .replace(/&([a-z]+|#39);/gi, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match)
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > maxChars * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function safeFromCodePoint(code: number): string {
  return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
}

function normalizePageAge(value: unknown): string | undefined {
  const text = cleanText(value, PAGE_AGE_MAX_CHARS);
  if (!text) return undefined;
  // ISO timestamps become dates; relative ages ("3 days ago") are kept.
  const iso = /^(\d{4}-\d{2}-\d{2})[T ]\d{2}:\d{2}/.exec(text);
  return iso?.[1] ?? text;
}

export function withTrailingSlash(baseUrl: string): string {
  return baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
