import { randomUUID } from "node:crypto";
import { UserTerminalUnavailableError, type UserTerminalPort } from "@orvlet/contracts";
import {
  orvletProtocolMethods,
  orvletUserTerminalReadResponseSchema,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

const USER_TERMINAL_READ_TIMEOUT_MS = 10_000;

/**
 * UserTerminalRead (specs/interactive-terminals.md): asks the owning Host for the recent output of
 * the user's integrated terminal. The workspace is this runtime's own binding; the Host refuses any
 * other and only answers for terminals started inside it.
 */
export function createProtocolUserTerminalPort(
  context: OrvletProtocolAgentServerContext,
  workspace: OrvletWorkspaceRef,
): UserTerminalPort {
  return {
    async read(input) {
      let result;
      try {
        result = await context.requestClient(
          orvletProtocolMethods.interactionReadUserTerminal,
          {
            requestId: `${input.sessionId}:user-terminal:${randomUUID()}`,
            sessionId: input.sessionId,
            workspace,
            ...(input.terminalId ? { terminalId: input.terminalId } : {}),
            maxLines: input.maxLines,
          },
          orvletUserTerminalReadResponseSchema,
          { signal: input.abortSignal, timeoutMs: USER_TERMINAL_READ_TIMEOUT_MS },
        );
      } catch (error) {
        // Only "method not found" proves an older Host; every other failure is reported as is.
        if (error instanceof ProtocolRequestError && error.code === -32601) {
          throw new UserTerminalUnavailableError();
        }
        throw error;
      }
      if (!result.ok) throw new Error(result.errorMessage);
      return {
        terminals: result.terminals,
        ...(result.terminalId ? { terminalId: result.terminalId } : {}),
        lines: result.lines,
        truncated: result.truncated,
      };
    },
  };
}
