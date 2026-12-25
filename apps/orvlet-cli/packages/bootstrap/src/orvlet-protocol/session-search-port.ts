import { randomUUID } from "node:crypto";
import { SessionSearchUnavailableError, type SessionSearchPort } from "@orvlet/contracts";
import {
  orvletProtocolMethods,
  orvletSessionSearchResponseSchema,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

const SESSION_SEARCH_TIMEOUT_MS = 20_000;

/**
 * SearchSessions (specs/session-search.md): asks the owning Host to search its task index. The
 * workspace is this runtime's own binding; the Host refuses any other.
 */
export function createProtocolSessionSearchPort(
  context: OrvletProtocolAgentServerContext,
  workspace: OrvletWorkspaceRef,
): SessionSearchPort {
  return {
    async search(input) {
      let result;
      try {
        result = await context.requestClient(
          orvletProtocolMethods.interactionSearchSessions,
          {
            requestId: `${input.sessionId}:session-search:${randomUUID()}`,
            sessionId: input.sessionId,
            workspace,
            query: input.query,
            limit: input.limit,
          },
          orvletSessionSearchResponseSchema,
          { signal: input.abortSignal, timeoutMs: SESSION_SEARCH_TIMEOUT_MS },
        );
      } catch (error) {
        // Only "method not found" proves an older Host; every other failure is reported as is.
        if (error instanceof ProtocolRequestError && error.code === -32601) {
          throw new SessionSearchUnavailableError();
        }
        throw error;
      }
      if (!result.ok) throw new Error(`Session search failed: ${result.errorMessage}`);
      return { match: result.match, total: result.total, results: result.results };
    },
  };
}
