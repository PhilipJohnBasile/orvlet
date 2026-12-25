// Pure parsing for web search / web fetch tool cards and the per-turn Sources footer
// (specs/conversation-actions.md "Web search and web fetch results").
// The runtime sends either the structured output as JSON or the text it gives the model, so both
// shapes are read. Nothing here touches the network.

export type WebToolKind = "search" | "fetch";

export interface WebSearchResultView {
  url: string;
  title?: string;
  host?: string;
  snippet?: string;
  pageAge?: string;
}

export interface WebSearchView {
  query?: string;
  summary?: string;
  /** Configured search backend that answered (specs/web-search.md). */
  backend?: string;
  results: WebSearchResultView[];
}

export interface WebFetchView {
  url?: string;
  finalUrl?: string;
  host?: string;
  title?: string;
  status?: number;
  contentType?: string;
  bytes?: number;
  excerpt?: string;
}

export interface WebSource {
  url: string;
  title?: string;
  host?: string;
}

const WEB_SEARCH_TOOL_NAMES = new Set(["websearch", "web_search"]);
const WEB_FETCH_TOOL_NAMES = new Set(["webfetch", "web_fetch"]);
const MARKDOWN_LINK_PATTERN = /\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\)/g;
const EXCERPT_MAX_CHARS = 600;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Tool family for the web cards; MCP-prefixed or unrelated names return null. */
export function resolveWebToolKind(toolName: string | undefined): WebToolKind | null {
  if (!toolName) return null;
  const normalized = toolName.trim().toLowerCase();
  if (WEB_SEARCH_TOOL_NAMES.has(normalized)) return "search";
  if (WEB_FETCH_TOOL_NAMES.has(normalized)) return "fetch";
  return null;
}

/** Only http(s) URLs become links; everything else is displayed as text. */
export function isOpenableWebUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

export function readUrlHost(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const host = new URL(value).hostname;
    return host.startsWith("www.") ? host.slice(4) : host || undefined;
  } catch {
    return undefined;
  }
}

/** Key used to deduplicate sources: lower-case scheme/host, no fragment, no trailing slash. */
export function normalizeSourceUrl(value: string): string {
  try {
    const url = new URL(value);
    url.hash = "";
    const serialized = `${url.protocol}//${url.host.toLowerCase()}${url.pathname}${url.search}`;
    return serialized.endsWith("/") ? serialized.slice(0, -1) : serialized;
  } catch {
    return value.trim();
  }
}

function parseJson(text: string | undefined): unknown {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function readSearchResultItem(value: unknown): WebSearchResultView | null {
  if (!isRecord(value)) return null;
  const url = readString(value.url);
  if (!url) return null;
  const title = readString(value.title);
  const snippet = readString(value.snippet) ?? readString(value.description);
  const pageAge = readString(value.pageAge) ?? readString(value.page_age);
  return {
    url,
    ...(title ? { title } : {}),
    ...(readUrlHost(url) ? { host: readUrlHost(url) } : {}),
    ...(snippet ? { snippet } : {}),
    ...(pageAge ? { pageAge } : {}),
  };
}

function dedupeResults(results: readonly WebSearchResultView[]): WebSearchResultView[] {
  const seen = new Set<string>();
  const unique: WebSearchResultView[] = [];
  for (const result of results) {
    const key = normalizeSourceUrl(result.url);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(result);
  }
  return unique;
}

/**
 * Backend results put a result's age ("  Published: …") and snippet on indented lines right after
 * its link line (specs/web-search.md).
 */
function readIndentedDetails(text: string, afterLink: number): Pick<WebSearchResultView, "snippet" | "pageAge"> {
  const lineEnd = text.indexOf("\n", afterLink);
  if (lineEnd < 0) return {};
  let pageAge: string | undefined;
  const snippetLines: string[] = [];
  for (const line of text.slice(lineEnd + 1).split("\n")) {
    if (!line.startsWith("  ") || !line.trim()) break;
    const trimmed = line.trim();
    if (!pageAge && trimmed.startsWith("Published: ")) pageAge = trimmed.slice("Published: ".length);
    else snippetLines.push(trimmed);
  }
  const snippet = snippetLines.join(" ");
  return { ...(snippet ? { snippet } : {}), ...(pageAge ? { pageAge } : {}) };
}

function parseSearchText(text: string): WebSearchView | null {
  const queryMatch = /^Web search results for query:\s*"([\s\S]*?)"\s*$/m.exec(text);
  const backendMatch = /^Search backend:\s*(.+?)\s*$/m.exec(text);
  const results: WebSearchResultView[] = [];
  for (const match of text.matchAll(MARKDOWN_LINK_PATTERN)) {
    if (match.index !== undefined && text[match.index - 1] === "!") continue;
    const url = match[2]?.trim();
    if (!url) continue;
    const title = match[1]?.trim();
    const details =
      match.index !== undefined ? readIndentedDetails(text, match.index + match[0].length) : {};
    results.push({
      url,
      ...(title && title !== url ? { title } : {}),
      ...(readUrlHost(url) ? { host: readUrlHost(url) } : {}),
      ...details,
    });
  }
  if (!queryMatch && results.length === 0) return null;
  const summaryStart = text.indexOf("Summary:\n");
  const linksStart = text.indexOf("\nLinks:", summaryStart + 1);
  const summary =
    summaryStart >= 0
      ? text
          .slice(summaryStart + "Summary:\n".length, linksStart > summaryStart ? linksStart : undefined)
          .trim()
      : undefined;
  return {
    ...(queryMatch?.[1] ? { query: queryMatch[1] } : {}),
    ...(summary ? { summary } : {}),
    ...(backendMatch?.[1] ? { backend: backendMatch[1] } : {}),
    results: dedupeResults(results),
  };
}

/** Parses a web search tool output (JSON output or model-facing text). */
export function parseWebSearchOutput(input: unknown, output: unknown): WebSearchView | null {
  const inputQuery = isRecord(input) ? readString(input.query) : undefined;
  const structured = isRecord(output) ? output : parseJson(readString(output));
  if (isRecord(structured) && Array.isArray(structured.results)) {
    const items = [
      ...structured.results,
      ...(Array.isArray(structured.sources) ? structured.sources : []),
    ]
      .map(readSearchResultItem)
      .filter((item): item is WebSearchResultView => item !== null);
    const query = readString(structured.query) ?? inputQuery;
    const summary = readString(structured.summary);
    const backend = readString(structured.backend);
    return {
      ...(query ? { query } : {}),
      ...(summary ? { summary } : {}),
      ...(backend ? { backend } : {}),
      results: dedupeResults(items),
    };
  }
  const text = readString(output);
  const parsed = text ? parseSearchText(text) : null;
  if (parsed) return parsed.query || !inputQuery ? parsed : { ...parsed, query: inputQuery };
  return inputQuery ? { query: inputQuery, results: [] } : null;
}

function decodeBasicEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** Page title from fetched content: an HTML <title>, else a leading markdown heading. */
export function extractFetchedPageTitle(content: string | undefined): string | undefined {
  if (!content) return undefined;
  const htmlTitle = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(content)?.[1];
  if (htmlTitle) {
    const title = decodeBasicEntities(htmlTitle.replace(/\s+/g, " ").trim());
    if (title) return title.slice(0, 200);
  }
  const lines = content.split("\n", 12);
  for (const line of lines) {
    const heading = /^\s{0,3}#{1,2}\s+(.+?)\s*#*\s*$/.exec(line)?.[1];
    if (heading) return heading.slice(0, 200);
    if (line.trim().length > 0 && !line.trim().startsWith("#")) break;
  }
  return undefined;
}

function buildExcerpt(content: string | undefined): string | undefined {
  if (!content) return undefined;
  const trimmed = content.trim();
  if (!trimmed) return undefined;
  return trimmed.length > EXCERPT_MAX_CHARS ? `${trimmed.slice(0, EXCERPT_MAX_CHARS)}…` : trimmed;
}

/** Parses a web fetch tool call (input URL plus JSON output or fetched text). */
export function parseWebFetchOutput(input: unknown, output: unknown): WebFetchView {
  const inputUrl = isRecord(input) ? readString(input.url) : undefined;
  const structured = isRecord(output) ? output : parseJson(readString(output));
  if (isRecord(structured) && (readString(structured.finalUrl) || readString(structured.result))) {
    const finalUrl = readString(structured.finalUrl) ?? readString(structured.url) ?? inputUrl;
    const content = typeof structured.result === "string" ? structured.result : undefined;
    const title = extractFetchedPageTitle(content);
    const status = readNumber(structured.status);
    const contentType = readString(structured.contentType);
    const bytes = readNumber(structured.bytes);
    const excerpt = buildExcerpt(content);
    return {
      ...(inputUrl ? { url: inputUrl } : {}),
      ...(finalUrl ? { finalUrl } : {}),
      ...(readUrlHost(finalUrl) ? { host: readUrlHost(finalUrl) } : {}),
      ...(title ? { title } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(contentType ? { contentType } : {}),
      ...(bytes !== undefined ? { bytes } : {}),
      ...(excerpt ? { excerpt } : {}),
    };
  }
  const text = typeof output === "string" ? output : undefined;
  const title = extractFetchedPageTitle(text);
  const excerpt = buildExcerpt(text);
  return {
    ...(inputUrl ? { url: inputUrl, finalUrl: inputUrl } : {}),
    ...(readUrlHost(inputUrl) ? { host: readUrlHost(inputUrl) } : {}),
    ...(title ? { title } : {}),
    ...(excerpt ? { excerpt } : {}),
  };
}

export interface WebToolCallLike {
  toolName?: string;
  input?: unknown;
  output?: unknown;
  status?: string;
}

/** Sources of a turn: every searched or fetched URL, deduplicated, in first-seen order. */
export function collectTurnWebSources(toolCalls: readonly WebToolCallLike[]): WebSource[] {
  const seen = new Set<string>();
  const sources: WebSource[] = [];
  const add = (url: string | undefined, title?: string) => {
    if (!url || !isOpenableWebUrl(url)) return;
    const key = normalizeSourceUrl(url);
    if (seen.has(key)) return;
    seen.add(key);
    const host = readUrlHost(url);
    sources.push({ url, ...(title ? { title } : {}), ...(host ? { host } : {}) });
  };
  for (const call of toolCalls) {
    const kind = resolveWebToolKind(call.toolName);
    if (kind === "search") {
      const view = parseWebSearchOutput(call.input, call.output);
      for (const result of view?.results ?? []) add(result.url, result.title);
    } else if (kind === "fetch" && call.status !== "error" && call.output !== undefined) {
      const view = parseWebFetchOutput(call.input, call.output);
      add(view.finalUrl ?? view.url, view.title);
    }
  }
  return sources;
}
