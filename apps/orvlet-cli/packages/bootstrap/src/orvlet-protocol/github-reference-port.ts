import { randomUUID } from "node:crypto";
import {
  GitHubReferenceUnavailableError,
  type GitHubReferencePort,
} from "@orvlet/contracts";
import {
  orvletGitHubReferenceResponseSchema,
  orvletProtocolMethods,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

const GITHUB_REFERENCE_TIMEOUT_MS = 45_000;

/** Read-only GitHub references through the owning Local Host and its existing authentication. */
export function createProtocolGitHubReferencePort(
  context: OrvletProtocolAgentServerContext,
  workspace: OrvletWorkspaceRef,
): GitHubReferencePort {
  return {
    async readReference(input) {
      let result;
      try {
        result = await context.requestClient(
          orvletProtocolMethods.interactionReadGitHubReference,
          {
            requestId: `${input.sessionId}:github-reference:${randomUUID()}`,
            sessionId: input.sessionId,
            workspace,
            reference: input.reference,
          },
          orvletGitHubReferenceResponseSchema,
          { signal: input.abortSignal, timeoutMs: GITHUB_REFERENCE_TIMEOUT_MS },
        );
      } catch (error) {
        if (error instanceof ProtocolRequestError && error.code === -32601) {
          throw new GitHubReferenceUnavailableError();
        }
        throw error;
      }
      if (!result.ok) throw new Error(result.errorMessage);
      return result.document;
    },
  };
}
