// Image search through the backend chosen in Settings (specs/image-search.md; ledger row 2382).
// SearXNG's JSON API with categories=images and Brave's image endpoint are the supported backends;
// one request, no retries, keys only in headers.
import type { HttpClientPort, TraceContext } from "@orvlet/contracts";
import type { WebSearchBackendConfig } from "@orvlet/contracts";
import type { ImageSearchResult } from "@orvlet/contracts";
import { USER_AGENT, WEB_SEARCH_BACKEND_TIMEOUT_MS, WEB_SEARCH_BACKEND_MAX_RESPONSE_BYTES, webSearchBackendError } from "./websearch-backend-contracts.js";
import { withTrailingSlash } from "./websearch-backend-parsing.js";

export interface ImageSearchBackendRequest {
  query: string;
  count: number;
  config: WebSearchBackendConfig;
  http: HttpClientPort;
  signal?: AbortSignal;
  trace?: TraceContext;
  onNetworkStatus?: (status: {
    phase: "pending" | "complete" | "error";
    method: "GET";
    url: string;
    statusCode?: number;
    durationMs?: number;
    error?: string;
  }) => Promise<void> | void;
}

export interface ImageSearchBackendResult {
  backend: string;
  backendLabel: string;
  results: ImageSearchResult[];
}

const SUPPORTED = "ImageSearch needs the SearXNG or Brave Search backend in Settings > Web search.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function httpUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

export async function searchImagesWithBackend(request: ImageSearchBackendRequest): Promise<ImageSearchBackendResult> {
  const { backend } = request.config;
  if (backend !== "searxng" && backend !== "brave") {
    throw webSearchBackendError(backend, SUPPORTED, "unsupported_backend");
  }
  const label = backend === "searxng" ? "SearXNG" : "Brave Search";
  if (backend === "searxng" && !request.config.baseUrl) {
    throw webSearchBackendError(backend, "SearXNG has no URL. Set it in Settings > Web search.", "missing_url");
  }
  if (backend === "brave" && !request.config.apiKey) {
    throw webSearchBackendError(backend, "No API key is saved for Brave Search. Add one in Settings > Web search.", "missing_key");
  }

  const url =
    backend === "searxng"
      ? (() => {
          const next = new URL("search", withTrailingSlash(request.config.baseUrl ?? ""));
          next.searchParams.set("q", request.query);
          next.searchParams.set("format", "json");
          next.searchParams.set("categories", "images");
          return next.toString();
        })()
      : (() => {
          const next = new URL("https://api.search.brave.com/res/v1/images/search");
          next.searchParams.set("q", request.query);
          next.searchParams.set("count", String(request.count));
          return next.toString();
        })();

  const httpRequest = {
    url,
    method: "GET" as const,
    timeoutMs: WEB_SEARCH_BACKEND_TIMEOUT_MS,
    maxResponseBytes: WEB_SEARCH_BACKEND_MAX_RESPONSE_BYTES,
    redirect: "manual" as const,
    ...(backend === "searxng" ? {} : { egressPolicy: "public" as const }),
    headers: {
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      ...(backend === "brave" ? { "X-Subscription-Token": request.config.apiKey ?? "" } : {}),
    },
    ...(request.trace ? { trace: request.trace } : {}),
  };
  const startedAt = Date.now();
  await request.onNetworkStatus?.({ phase: "pending", method: "GET", url });
  let response;
  try {
    response = await request.http.request(httpRequest, { signal: request.signal });
  } catch (error) {
    if (request.signal?.aborted) throw error;
    const message = `${label} could not be reached: ${error instanceof Error ? error.message : String(error)}`;
    await request.onNetworkStatus?.({ phase: "error", method: "GET", url, durationMs: Date.now() - startedAt, error: message });
    throw webSearchBackendError(backend, message, "request_failed", error);
  }
  await request.onNetworkStatus?.({ phase: "complete", method: "GET", url, statusCode: response.status, durationMs: response.durationMs });
  if (response.status < 200 || response.status >= 300) {
    throw webSearchBackendError(backend, `${label} image search failed with HTTP ${response.status}.`, "http_status");
  }
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(response.body));
  } catch {
    throw webSearchBackendError(backend, `${label} returned a response that is not JSON.`, "invalid_json");
  }
  if (!isRecord(json)) throw webSearchBackendError(backend, `${label} returned an unexpected response.`, "invalid_shape");
  try {
    const results = backend === "searxng" ? parseSearxng(json, request.count) : parseBrave(json, request.count);
    return { backend, backendLabel: label, results };
  } catch {
    throw webSearchBackendError(backend, `${label} returned an unexpected response.`, "invalid_shape");
  }
}

function parseSearxng(json: Record<string, unknown>, count: number): ImageSearchResult[] {
  if (!Array.isArray(json.results)) throw new Error("SearXNG returned an unexpected response.");
  return collect(
    json.results.filter(isRecord).map((item) => ({
      title: typeof item.title === "string" ? item.title : undefined,
      pageUrl: httpUrl(item.url),
      imageUrl: httpUrl(item.img_src) ?? httpUrl(item.thumbnail_src),
      thumbnailUrl: httpUrl(item.thumbnail_src),
      source: typeof item.source === "string" ? item.source : undefined,
    })),
    count,
  );
}

function parseBrave(json: Record<string, unknown>, count: number): ImageSearchResult[] {
  if (!Array.isArray(json.results)) throw new Error("Brave Search returned an unexpected response.");
  return collect(
    json.results.filter(isRecord).map((item) => {
      const thumbnail = isRecord(item.thumbnail) ? item.thumbnail : undefined;
      const properties = isRecord(item.properties) ? item.properties : undefined;
      return {
        title: typeof item.title === "string" ? item.title : undefined,
        pageUrl: httpUrl(item.url) ?? httpUrl(item.source),
        imageUrl: httpUrl(properties?.url) ?? httpUrl(thumbnail?.src),
        thumbnailUrl: httpUrl(thumbnail?.src),
        source: typeof item.source === "string" ? item.source : undefined,
      };
    }),
    count,
  );
}

function collect(
  items: ReadonlyArray<{ title?: string; pageUrl?: string; imageUrl?: string; thumbnailUrl?: string; source?: string }>,
  count: number,
): ImageSearchResult[] {
  const seen = new Set<string>();
  const results: ImageSearchResult[] = [];
  for (const item of items) {
    if (results.length >= count) break;
    if (!item.imageUrl) continue;
    if (seen.has(item.imageUrl)) continue;
    seen.add(item.imageUrl);
    results.push({
      ...(item.title ? { title: item.title } : {}),
      pageUrl: item.pageUrl ?? item.imageUrl,
      imageUrl: item.imageUrl,
      ...(item.thumbnailUrl ? { thumbnailUrl: item.thumbnailUrl } : {}),
      ...(item.source ? { source: item.source } : {}),
    });
  }
  return results;
}
