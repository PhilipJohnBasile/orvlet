import {
  CoreErrorType,
  createCoreError,
  type HttpClientPort,
  type TraceContext,
  type WebSearchBackendConfig,
  type WebSearchResultItem,
} from "@orvlet/contracts";
import type { WebSearchBackendId } from "@orvlet/shared";

export const WEB_SEARCH_BACKEND_TIMEOUT_MS = 15_000;
export const WEB_SEARCH_BACKEND_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const WEB_SEARCH_MAX_RESULTS = 10;
export const WEB_SEARCH_TITLE_MAX_CHARS = 200;
export const WEB_SEARCH_SNIPPET_MAX_CHARS = 300;
export const DUCKDUCKGO_MIN_INTERVAL_MS = 2_000;
export const PAGE_AGE_MAX_CHARS = 40;
export const USER_AGENT = "Orvlet-WebSearch/0.1 (+https://github.com/PhilipJohnBasile/Orvlet)";

export interface WebSearchBackendRequest {
  query: string;
  allowedDomains?: readonly string[];
  blockedDomains?: readonly string[];
  config: WebSearchBackendConfig;
  http: HttpClientPort;
  signal?: AbortSignal;
  trace?: TraceContext;
  /** Called before and after the request with a URL that never carries a key. */
  onNetworkStatus?: (status: WebSearchNetworkStatus) => Promise<void> | void;
}

export interface WebSearchNetworkStatus {
  phase: "pending" | "complete" | "error";
  method: "GET" | "POST";
  url: string;
  statusCode?: number;
  durationMs?: number;
  error?: string;
}

export interface WebSearchBackendResult {
  backend: WebSearchBackendId;
  backendLabel: string;
  results: WebSearchResultItem[];
}

export interface RawResult {
  title?: unknown;
  url?: unknown;
  snippet?: unknown;
  pageAge?: unknown;
}

export function webSearchBackendError(
  backend: WebSearchBackendId,
  message: string,
  code: string,
  cause?: unknown,
): Error {
  return createCoreError(CoreErrorType.ToolExecutionFailed, message, {
    cause: cause instanceof Error ? cause : undefined,
    context: { toolName: "WebSearch", webSearchBackend: backend, webSearchCode: code },
    recoverable: true,
    // Never retried automatically: a retry is another request to a third party.
    retryable: false,
  });
}
