// CodeMap (specs/code-map.md). The protocol host implements this port per session by asking the
// owning Host, which answers only for this runtime's own project.

export interface CodeMapPortDiagnostic {
  path: string;
  line?: number;
  message: string;
}

export interface CodeMapPortRequest {
  action: "map" | "symbols" | "outline" | "slice" | "dependencies" | "architecture" | "search" | "topics" | "packet";
  query?: string;
  /** packet: the task the context packet is compiled for. */
  task?: string;
  /** packet: diagnostics the caller already observed. */
  diagnostics?: CodeMapPortDiagnostic[];
  /** packet: a pasted stack trace or error log. */
  stackTrace?: string;
  path?: string;
  line?: number;
  symbol?: string;
  focusFiles?: string[];
  focusSymbols?: string[];
  budgetTokens?: number;
  limit?: number;
}

/** Packet accounting, repeated outside the serialized envelope (specs/code-map.md, "Task context packets"). */
export interface CodeMapPortPacketSummary {
  tokens: number;
  budgetTokens: number;
  freshness: "fresh" | "stale" | "unavailable";
  revision?: string;
  omitted: number;
  staleFiles?: string[];
}

export interface CodeMapPortResponse {
  action: CodeMapPortRequest["action"];
  text: string;
  indexedFiles: number;
  truncated?: boolean;
  signals?: ("exact" | "bm25" | "vector")[];
  note?: string;
  packet?: CodeMapPortPacketSummary;
}

/** Thrown when the Host does not offer the code map, so the tool can say so instead of failing. */
export class CodeMapUnavailableError extends Error {
  constructor(message = "The code map is not available on this Orvlet host.") {
    super(message);
    this.name = "CodeMapUnavailableError";
  }
}

export interface CodeMapPort {
  query(input: { sessionId: string; request: CodeMapPortRequest; abortSignal?: AbortSignal }): Promise<CodeMapPortResponse>;
}
