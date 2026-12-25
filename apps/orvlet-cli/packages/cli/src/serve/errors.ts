// Stable error codes of the headless server API, with their HTTP status and JSON-RPC code
// (specs/headless-server.md). Callers branch on `code`, never on the message.
export const SERVE_ERRORS = {
  invalid_params: { http: 400, rpc: -32602 },
  unauthenticated: { http: 401, rpc: -32001 },
  forbidden: { http: 403, rpc: -32003 },
  not_found: { http: 404, rpc: -32004 },
  conflict: { http: 409, rpc: -32009 },
  too_many_runs: { http: 429, rpc: -32029 },
  locked_out: { http: 429, rpc: -32029 },
  payload_too_large: { http: 413, rpc: -32602 },
  internal: { http: 500, rpc: -32603 },
  // The access database cannot be read (specs/serve-access-control.md).
  unavailable: { http: 503, rpc: -32053 },
  // The server is stopping and takes no new work (specs/sdk-host-control.md, row 1785).
  shutting_down: { http: 503, rpc: -32054 },
} as const;

export type ServeErrorCode = keyof typeof SERVE_ERRORS;

export class ServeApiError extends Error {
  constructor(
    readonly code: ServeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ServeApiError";
  }

  get httpStatus(): number {
    return SERVE_ERRORS[this.code].http;
  }

  get rpcCode(): number {
    return SERVE_ERRORS[this.code].rpc;
  }
}

export function toServeApiError(error: unknown): ServeApiError {
  if (error instanceof ServeApiError) return error;
  return new ServeApiError("internal", error instanceof Error ? error.message : String(error));
}
