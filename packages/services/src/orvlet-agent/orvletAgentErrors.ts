// The original -32602 The document comes from the old Agent schema, by trans RPC after UI It is not possible to lack the ability to identify easily changed characters.
// ChannelClient will be retained error.code, Use the stability code Driving page stops status-only The query.
export const ORVLET_AGENT_MCP_STATUS_MODE_UNSUPPORTED_ERROR_CODE =
  "ORVLET_AGENT_MCP_STATUS_MODE_UNSUPPORTED";

export class OrvletAgentMcpStatusModeUnsupportedError extends Error {
  readonly code = ORVLET_AGENT_MCP_STATUS_MODE_UNSUPPORTED_ERROR_CODE;

  constructor() {
    super("The connected Orvlet Agent does not support MCP status-only refresh");
    this.name = "OrvletAgentMcpStatusModeUnsupportedError";
  }
}

export function isOrvletAgentMcpStatusModeUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  return (error as { code?: unknown }).code === ORVLET_AGENT_MCP_STATUS_MODE_UNSUPPORTED_ERROR_CODE;
}
