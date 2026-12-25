import { randomUUID } from "node:crypto";
import { CodeMapUnavailableError, type CodeMapPort } from "@orvlet/contracts";
import { orvletCodeMapResponseSchema, orvletProtocolMethods, type OrvletWorkspaceRef } from "@orvlet/shared";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

/** The Host waits up to 30 s for a refresh, then answers; parsing and ranking fit in the rest. */
const CODE_MAP_TIMEOUT_MS = 55_000;

/**
 * CodeMap (specs/code-map.md): asks the owning Host for the code map of this runtime's own
 * workspace binding; the Host refuses any other.
 */
export function createProtocolCodeMapPort(context: OrvletProtocolAgentServerContext, workspace: OrvletWorkspaceRef): CodeMapPort {
  return {
    async query(input) {
      let result;
      try {
        result = await context.requestClient(
          orvletProtocolMethods.interactionCodeMap,
          {
            requestId: `${input.sessionId}:code-map:${randomUUID()}`,
            sessionId: input.sessionId,
            workspace,
            request: input.request,
          },
          orvletCodeMapResponseSchema,
          { signal: input.abortSignal, timeoutMs: CODE_MAP_TIMEOUT_MS },
        );
      } catch (error) {
        // Only "method not found" proves an older Host; every other failure is reported as is.
        if (error instanceof ProtocolRequestError && error.code === -32601) throw new CodeMapUnavailableError();
        throw error;
      }
      if (!result.ok) throw new Error(result.errorMessage);
      return {
        action: result.action,
        text: result.text,
        indexedFiles: result.indexedFiles,
        ...(result.truncated ? { truncated: true } : {}),
        ...(result.signals ? { signals: result.signals } : {}),
        ...(result.note ? { note: result.note } : {}),
        ...(result.packet ? { packet: result.packet } : {}),
      };
    },
  };
}
