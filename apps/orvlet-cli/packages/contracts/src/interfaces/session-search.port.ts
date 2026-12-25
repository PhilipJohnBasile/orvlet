// SearchSessions (specs/session-search.md). The protocol host implements this port per session by
// asking the owning Host, which searches only this runtime's own workspace.

export interface SessionSearchPortResult {
  sessionId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  snippets: string[];
}

export interface SessionSearchPortResponse {
  match: "fulltext" | "substring" | "semantic" | "hybrid" | "none";
  total: number;
  results: SessionSearchPortResult[];
}

/** Thrown when the Host does not offer session search, so the tool can say so instead of failing. */
export class SessionSearchUnavailableError extends Error {
  constructor(message = "Session search is not available on this Orvlet host.") {
    super(message);
    this.name = "SessionSearchUnavailableError";
  }
}

export interface SessionSearchPort {
  search(input: {
    sessionId: string;
    query: string;
    limit: number;
    abortSignal?: AbortSignal;
  }): Promise<SessionSearchPortResponse>;
}
