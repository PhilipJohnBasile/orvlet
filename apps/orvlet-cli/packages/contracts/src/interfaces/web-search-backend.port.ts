// Provider-independent web search (specs/web-search.md). The protocol host implements this port per
// session by asking the owning Host for the chosen backend and its key, once per search.

import type { WebSearchBackendId } from "@orvlet/shared";

export interface WebSearchBackendConfig {
  backend: WebSearchBackendId;
  /** SearXNG instance URL. */
  baseUrl?: string;
  /** Held only for the one request; never logged or stored. */
  apiKey?: string;
}

/** Thrown when the Host has no backend, no key or no web search support; the message is for the user. */
export class WebSearchBackendUnavailableError extends Error {
  constructor(message = "Web search backends are not available on this Orvlet host.") {
    super(message);
    this.name = "WebSearchBackendUnavailableError";
  }
}

export interface WebSearchBackendPort {
  resolve(input: { sessionId: string; abortSignal?: AbortSignal }): Promise<WebSearchBackendConfig>;
}
