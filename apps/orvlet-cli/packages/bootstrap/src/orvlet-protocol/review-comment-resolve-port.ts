import { randomUUID } from "node:crypto";
import { ReviewCommentResolveUnavailableError, type ReviewCommentResolvePort } from "@orvlet/contracts";
import {
  orvletProtocolMethods,
  orvletReviewCommentResolveResponseSchema,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

const REVIEW_COMMENT_RESOLVE_TIMEOUT_MS = 20_000;

/**
 * ReviewCommentResolve (specs/review-feedback.md): asks the owning Host to resolve review comments that
 * were delivered to this session. The workspace is this runtime's own binding; the Host refuses any other.
 */
export function createProtocolReviewCommentResolvePort(
  context: OrvletProtocolAgentServerContext,
  workspace: OrvletWorkspaceRef,
): ReviewCommentResolvePort {
  return {
    async resolve(input) {
      let result;
      try {
        result = await context.requestClient(
          orvletProtocolMethods.interactionResolveReviewComments,
          {
            requestId: `${input.sessionId}:review-comment-resolve:${randomUUID()}`,
            sessionId: input.sessionId,
            workspace,
            reviewTaskId: input.reviewTaskId,
            ids: input.ids,
            ...(input.replies?.length ? { replies: input.replies } : {}),
          },
          orvletReviewCommentResolveResponseSchema,
          { signal: input.abortSignal, timeoutMs: REVIEW_COMMENT_RESOLVE_TIMEOUT_MS },
        );
      } catch (error) {
        if (error instanceof ProtocolRequestError && error.code === -32601) throw new ReviewCommentResolveUnavailableError();
        throw error;
      }
      if (!result.ok) throw new Error(`Resolving review comments failed: ${result.errorMessage}`);
      return { resolved: result.resolved, ...(result.replied?.length ? { replied: result.replied } : {}), refused: result.refused };
    },
  };
}
