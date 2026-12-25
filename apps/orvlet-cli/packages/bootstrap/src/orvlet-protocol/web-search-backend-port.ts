import { randomUUID } from "node:crypto";
import { WebSearchBackendUnavailableError, type WebSearchBackendPort } from "@orvlet/contracts";
import {
  orvletProtocolMethods,
  orvletWebSearchBackendResponseSchema,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

const WEB_SEARCH_BACKEND_TIMEOUT_MS = 20_000;

/**
 * WebSearch backends (specs/web-search.md): asks the owning Host for the chosen backend and its
 * key, once per search. The workspace is this runtime's own binding; the Host refuses any other.
 */
export function createProtocolWebSearchBackendPort(
  context: OrvletProtocolAgentServerContext,
  workspace: OrvletWorkspaceRef,
): WebSearchBackendPort {
  return {
    async resolve(input) {
      let result;
      try {
        result = await context.requestClient(
          orvletProtocolMethods.interactionResolveWebSearchBackend,
          {
            requestId: `${input.sessionId}:web-search-backend:${randomUUID()}`,
            sessionId: input.sessionId,
            workspace,
          },
          orvletWebSearchBackendResponseSchema,
          { signal: input.abortSignal, timeoutMs: WEB_SEARCH_BACKEND_TIMEOUT_MS },
        );
      } catch (error) {
        // Only "method not found" proves an older Host; every other failure is reported as is.
        if (error instanceof ProtocolRequestError && error.code === -32601) {
          throw new WebSearchBackendUnavailableError();
        }
        throw error;
      }
      if (!result.ok) throw new WebSearchBackendUnavailableError(result.errorMessage);
      return {
        backend: result.backend,
        ...(result.baseUrl ? { baseUrl: result.baseUrl } : {}),
        ...(result.apiKey ? { apiKey: result.apiKey } : {}),
      };
    },
  };
}
