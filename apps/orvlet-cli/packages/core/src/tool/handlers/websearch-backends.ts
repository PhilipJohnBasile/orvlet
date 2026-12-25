import { isHttpClientPortError, type HttpClientRequest } from "@orvlet/contracts";
import { WEB_SEARCH_BACKENDS, type WebSearchBackendId } from "@orvlet/shared";
import {
  WEB_SEARCH_BACKEND_TIMEOUT_MS,
  WEB_SEARCH_BACKEND_MAX_RESPONSE_BYTES,
  WEB_SEARCH_MAX_RESULTS,
  DUCKDUCKGO_MIN_INTERVAL_MS,
  USER_AGENT,
  type WebSearchBackendRequest,
  type WebSearchBackendResult,
  webSearchBackendError,
} from "./websearch-backend-contracts.js";
import {
  parseBackendBody,
  normalizeResults,
  withTrailingSlash,
} from "./websearch-backend-parsing.js";

// DuckDuckGo spacing: at least DUCKDUCKGO_MIN_INTERVAL_MS between two requests of this process.
let nextDuckDuckGoRequestAt = 0;

// Configured web search backends (specs/web-search.md). Each backend builds one HTTP request and
// parses its answer into normalized results. No retries, no redirects, keys only in headers.

export async function searchWithBackend(
  request: WebSearchBackendRequest,
): Promise<WebSearchBackendResult> {
  const { backend } = request.config;
  const descriptor = WEB_SEARCH_BACKENDS[backend];
  const label = descriptor.label;
  if (descriptor.needsApiKey && !request.config.apiKey) {
    throw webSearchBackendError(
      backend,
      `No API key is saved for ${label}. Add one in Settings > Web search.`,
      "missing_key",
    );
  }
  if ((descriptor.needsUrl || backend === "provider") && !request.config.baseUrl) {
    throw webSearchBackendError(
      backend,
      `${label} has no URL. Set it in Settings > Web search.`,
      "missing_url",
    );
  }
  if (backend === "duckduckgo") await waitForDuckDuckGoSlot(request.signal);

  const httpRequest = buildBackendRequest(request);
  const body = await sendBackendRequest(request, httpRequest, label);
  const raw = parseBackendBody(backend, body, label);
  return {
    backend,
    backendLabel: label,
    results: normalizeResults(raw, request.allowedDomains, request.blockedDomains),
  };
}

/** Builds the HTTP request of one backend. Exported for tests. */
export function buildBackendRequest(
  request: Pick<WebSearchBackendRequest, "query" | "allowedDomains" | "blockedDomains" | "config">,
): HttpClientRequest {
  const { config, query } = request;
  const count = WEB_SEARCH_MAX_RESULTS;
  const common = {
    timeoutMs: WEB_SEARCH_BACKEND_TIMEOUT_MS,
    maxResponseBytes: WEB_SEARCH_BACKEND_MAX_RESPONSE_BYTES,
    redirect: "manual" as const,
  };
  switch (config.backend) {
    case "searxng": {
      const url = new URL("search", withTrailingSlash(config.baseUrl ?? ""));
      url.searchParams.set("q", query);
      url.searchParams.set("format", "json");
      // A self-hosted instance is often on this Mac or the local network, so no public-egress policy.
      return {
        ...common,
        url: url.toString(),
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      };
    }
    case "brave": {
      const url = new URL("https://api.search.brave.com/res/v1/web/search");
      url.searchParams.set("q", query);
      url.searchParams.set("count", String(count));
      return {
        ...common,
        url: url.toString(),
        method: "GET",
        egressPolicy: "public",
        headers: {
          Accept: "application/json",
          "User-Agent": USER_AGENT,
          "X-Subscription-Token": config.apiKey ?? "",
        },
      };
    }
    case "tavily":
      return jsonPost(common, "https://api.tavily.com/search", {
        Authorization: `Bearer ${config.apiKey ?? ""}`,
      }, {
        query,
        max_results: count,
        search_depth: "basic",
        include_answer: false,
        ...(request.allowedDomains?.length ? { include_domains: [...request.allowedDomains] } : {}),
        ...(request.blockedDomains?.length ? { exclude_domains: [...request.blockedDomains] } : {}),
      });
    case "exa":
      return jsonPost(common, "https://api.exa.ai/search", { "x-api-key": config.apiKey ?? "" }, {
        query,
        numResults: count,
        type: "auto",
        contents: { highlights: { numSentences: 2 } },
        ...(request.allowedDomains?.length ? { includeDomains: [...request.allowedDomains] } : {}),
        ...(request.blockedDomains?.length ? { excludeDomains: [...request.blockedDomains] } : {}),
      });
    case "kagi":
      return jsonPost(common, "https://kagi.com/api/v1/search", {
        Authorization: `Bearer ${config.apiKey ?? ""}`,
      }, { query, workflow: "search", limit: count });
    case "provider":
      return {
        ...common,
        url: config.baseUrl ?? "",
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
        },
        body: new TextEncoder().encode(JSON.stringify({ query, max_results: count })),
      };
    case "duckduckgo":
      return {
        ...common,
        url: "https://html.duckduckgo.com/html/",
        method: "POST",
        egressPolicy: "public",
        headers: {
          Accept: "text/html",
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": USER_AGENT,
        },
        body: new TextEncoder().encode(new URLSearchParams({ q: query }).toString()),
      };
  }
}

function jsonPost(
  common: Pick<HttpClientRequest, "timeoutMs" | "maxResponseBytes" | "redirect">,
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
): HttpClientRequest {
  return {
    ...common,
    url,
    method: "POST",
    egressPolicy: "public",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
      ...headers,
    },
    body: new TextEncoder().encode(JSON.stringify(body)),
  };
}

async function sendBackendRequest(
  request: WebSearchBackendRequest,
  httpRequest: HttpClientRequest,
  label: string,
): Promise<string> {
  const backend = request.config.backend;
  const method = httpRequest.method === "POST" ? "POST" : "GET";
  const startedAt = Date.now();
  await request.onNetworkStatus?.({ phase: "pending", method, url: httpRequest.url });
  let response;
  try {
    response = await request.http.request(
      { ...httpRequest, ...(request.trace ? { trace: request.trace } : {}) },
      { signal: request.signal },
    );
  } catch (error) {
    const message = describeRequestError(error, label);
    await request.onNetworkStatus?.({
      phase: "error",
      method,
      url: httpRequest.url,
      durationMs: Date.now() - startedAt,
      error: message,
    });
    if (request.signal?.aborted) throw error;
    throw webSearchBackendError(backend, message, "request_failed", error);
  }
  await request.onNetworkStatus?.({
    phase: "complete",
    method,
    url: httpRequest.url,
    statusCode: response.status,
    durationMs: response.durationMs,
  });
  const text = new TextDecoder().decode(response.body);
  if (response.status >= 200 && response.status < 300) {
    if (backend === "duckduckgo" && isDuckDuckGoBotCheck(text, response.status)) {
      throw webSearchBackendError(backend, duckDuckGoRefusedMessage(), "bot_check");
    }
    return text;
  }
  throw webSearchBackendError(backend, describeHttpStatus(backend, label, response.status), "http_status");
}

function httpClientErrorCode(error: unknown): string | undefined {
  if (isHttpClientPortError(error)) return error.code;
  // The same error class may come from another copy of the contracts package.
  if (error instanceof Error && error.name === "HttpClientPortError") {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function describeRequestError(error: unknown, label: string): string {
  const code = httpClientErrorCode(error);
  if (code && error instanceof Error) {
    switch (code) {
      case "timeout":
        return `${label} did not answer within ${WEB_SEARCH_BACKEND_TIMEOUT_MS / 1000} seconds.`;
      case "cancelled":
        return `The ${label} search was cancelled.`;
      case "too_large":
        return `${label} sent a response larger than 2 MB.`;
      case "egress_blocked":
        return `${label} is blocked by the network policy: ${error.message}`;
      default:
        return `${label} could not be reached: ${error.message}`;
    }
  }
  return `${label} could not be reached: ${error instanceof Error ? error.message : String(error)}`;
}

function describeHttpStatus(backend: WebSearchBackendId, label: string, status: number): string {
  if (status >= 300 && status < 400) {
    return `${label} answered with a redirect (HTTP ${status}); check the URL in Settings > Web search.`;
  }
  if (backend === "duckduckgo" && (status === 202 || status === 403 || status === 429)) {
    return duckDuckGoRefusedMessage();
  }
  if (backend === "searxng" && status === 403) {
    return `${label} refused the request (HTTP 403). Enable the JSON format in the instance's settings.yml (search.formats: [html, json]).`;
  }
  if (status === 401 || status === 403) {
    return `${label} refused the request (HTTP ${status}); check the API key in Settings > Web search.`;
  }
  if (status === 429) return `${label} is rate limiting requests (HTTP 429); try again later.`;
  return `${label} search failed with HTTP ${status}.`;
}

function duckDuckGoRefusedMessage(): string {
  return "DuckDuckGo refused the automated request (rate limit or bot check). Try again later or choose another backend in Settings > Web search.";
}

function isDuckDuckGoBotCheck(html: string, status: number): boolean {
  return status === 202 || html.includes("anomaly-modal") || html.includes("anomaly.js");
}

/** Parses a backend body into raw results. Exported for tests. */

/** Reserves the next DuckDuckGo slot and returns how long to wait for it. Exported for tests. */
export function reserveDuckDuckGoSlot(now: number): number {
  const startAt = Math.max(now, nextDuckDuckGoRequestAt);
  nextDuckDuckGoRequestAt = startAt + DUCKDUCKGO_MIN_INTERVAL_MS;
  return startAt - now;
}

export function resetDuckDuckGoSpacingForTests(): void {
  nextDuckDuckGoRequestAt = 0;
}

async function waitForDuckDuckGoSlot(signal: AbortSignal | undefined): Promise<void> {
  const waitMs = reserveDuckDuckGoSlot(Date.now());
  if (waitMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, waitMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("WebSearch was cancelled"));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export { WEB_SEARCH_BACKEND_TIMEOUT_MS } from "./websearch-backend-contracts.js";
export { WEB_SEARCH_BACKEND_MAX_RESPONSE_BYTES } from "./websearch-backend-contracts.js";
export { WEB_SEARCH_MAX_RESULTS } from "./websearch-backend-contracts.js";
export { WEB_SEARCH_TITLE_MAX_CHARS } from "./websearch-backend-contracts.js";
export { WEB_SEARCH_SNIPPET_MAX_CHARS } from "./websearch-backend-contracts.js";
export { DUCKDUCKGO_MIN_INTERVAL_MS } from "./websearch-backend-contracts.js";
export type { WebSearchBackendRequest } from "./websearch-backend-contracts.js";
export type { WebSearchNetworkStatus } from "./websearch-backend-contracts.js";
export type { WebSearchBackendResult } from "./websearch-backend-contracts.js";
export { webSearchBackendError } from "./websearch-backend-contracts.js";
export { parseBackendBody } from "./websearch-backend-parsing.js";
export { normalizeResults } from "./websearch-backend-parsing.js";
export { cleanText } from "./websearch-backend-parsing.js";
