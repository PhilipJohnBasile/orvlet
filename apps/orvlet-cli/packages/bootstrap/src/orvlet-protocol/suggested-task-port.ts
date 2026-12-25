import { randomUUID } from "node:crypto";
import { SuggestedTaskUnavailableError, type SuggestedTaskPort } from "@orvlet/contracts";
import {
  orvletDismissSuggestedTaskResponseSchema,
  orvletProtocolMethods,
  orvletSuggestTaskResponseSchema,
  type OrvletProtocolMethod,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import {
  ProtocolRequestError,
  type OrvletProtocolAgentServerContext,
  type ParamsSchema,
} from "./server-types.js";

const SUGGESTED_TASK_TIMEOUT_MS = 20_000;

/**
 * SuggestTask / DismissSuggestedTask (specs/suggested-tasks.md): asks the owning Host to store or
 * withdraw a suggestion of this session. The workspace is this runtime's own binding; the Host
 * refuses any other.
 */
export function createProtocolSuggestedTaskPort(
  context: OrvletProtocolAgentServerContext,
  workspace: OrvletWorkspaceRef,
): SuggestedTaskPort {
  async function request<T>(
    method: OrvletProtocolMethod,
    params: Record<string, unknown>,
    schema: ParamsSchema<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    try {
      return await context.requestClient(method, params, schema, {
        signal,
        timeoutMs: SUGGESTED_TASK_TIMEOUT_MS,
      });
    } catch (error) {
      // Only "method not found" proves an older Host; every other failure is reported as is.
      if (error instanceof ProtocolRequestError && error.code === -32601) {
        throw new SuggestedTaskUnavailableError();
      }
      throw error;
    }
  }

  return {
    async suggest(input) {
      const result = await request(
        orvletProtocolMethods.interactionSuggestTask,
        {
          requestId: `${input.sessionId}:suggest-task:${randomUUID()}`,
          sessionId: input.sessionId,
          workspace,
          toolCallId: input.toolCallId,
          title: input.title,
          prompt: input.prompt,
          reason: input.reason,
        },
        orvletSuggestTaskResponseSchema,
        input.abortSignal,
      );
      if (!result.ok) throw new Error(result.errorMessage);
      return { suggestionId: result.suggestionId };
    },
    async dismiss(input) {
      const result = await request(
        orvletProtocolMethods.interactionDismissSuggestedTask,
        {
          requestId: `${input.sessionId}:dismiss-suggested-task:${randomUUID()}`,
          sessionId: input.sessionId,
          workspace,
          suggestionId: input.suggestionId,
          ...(input.reason ? { reason: input.reason } : {}),
        },
        orvletDismissSuggestedTaskResponseSchema,
        input.abortSignal,
      );
      if (!result.ok) throw new Error(result.errorMessage);
      return { status: result.status };
    },
  };
}
