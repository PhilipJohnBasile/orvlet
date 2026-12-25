// MCP OAuth records kept by the owning Host (specs/mcp-oauth-storage.md): the MCP adapter's store
// sends each read or change over the agent's private stdio pipe.
import { randomUUID } from "node:crypto";
import { orvletProtocolMethods } from "@orvlet/shared";
import {
  orvletMcpOAuthCredentialsResponseSchema,
  type OrvletMcpOAuthCredentialsResponse,
} from "@orvlet/shared/mcp-oauth-credentials";
import type { McpOAuthHostRequester } from "@orvlet/adapters/mcp";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

const MCP_OAUTH_CREDENTIALS_TIMEOUT_MS = 30_000;

export function createProtocolMcpOAuthRequester(
  context: Pick<OrvletProtocolAgentServerContext, "requestClient">,
): McpOAuthHostRequester {
  return async (request): Promise<OrvletMcpOAuthCredentialsResponse> => {
    try {
      return await context.requestClient(
        orvletProtocolMethods.interactionMcpOAuthCredentials,
        { ...request, requestId: `mcp-oauth:${randomUUID()}` },
        orvletMcpOAuthCredentialsResponseSchema,
        { timeoutMs: MCP_OAUTH_CREDENTIALS_TIMEOUT_MS },
      );
    } catch (error) {
      // An older Host answers "method not found"; nothing else is stored anywhere instead.
      if (error instanceof ProtocolRequestError && error.code === -32601) {
        return { ok: false, errorMessage: "This Orvlet version cannot keep MCP sign-ins. Update Orvlet." };
      }
      return { ok: false, errorMessage: "The MCP sign-in could not be read or saved by Orvlet." };
    }
  };
}
