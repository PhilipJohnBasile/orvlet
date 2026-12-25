import { randomUUID } from "node:crypto";
import type { AccountConnectorPort, AccountConnectorPortResponse } from "@orvlet/contracts";
import { orvletProtocolMethods, type OrvletWorkspaceRef } from "@orvlet/shared";
import { orvletAccountConnectorResponseSchema } from "@orvlet/shared/account-connectors";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

/** The Host bounds each call at 30 s; the request allows for its own transport. */
const ACCOUNT_REQUEST_TIMEOUT_MS = 60_000;

/**
 * AccountRead / AccountWrite (specs/account-connectors.md): one `interaction/accountConnector`
 * request per call to the owning Local Host for this runtime's own workspace binding; the Host
 * refuses any other. The agent never sees a secret.
 */
export function createProtocolAccountConnectorPort(
  context: OrvletProtocolAgentServerContext,
  workspace: OrvletWorkspaceRef,
): Pick<AccountConnectorPort, "read" | "write"> {
  const send = async (tool: "read" | "write", input: { sessionId: string; account: string; request: Record<string, unknown>; signal?: AbortSignal }): Promise<AccountConnectorPortResponse> => {
    try {
      const response = await context.requestClient(
        orvletProtocolMethods.interactionAccountConnector,
        {
          requestId: `${input.sessionId}:account-connector:${randomUUID()}`,
          sessionId: input.sessionId,
          workspace,
          account: input.account,
          call: { tool, request: input.request },
        },
        orvletAccountConnectorResponseSchema,
        { ...(input.signal ? { signal: input.signal } : {}), timeoutMs: ACCOUNT_REQUEST_TIMEOUT_MS },
      );
      return response.ok ? { ok: true, provenance: response.provenance, result: response.result } : { ok: false, code: response.code, message: response.message };
    } catch (error) {
      if (error instanceof ProtocolRequestError && error.code === -32601) {
        return { ok: false, code: "unavailable", message: "This Orvlet host does not offer account connectors." };
      }
      if (error instanceof ProtocolRequestError && error.code === -32602) {
        return { ok: false, code: "invalid", message: error.message };
      }
      throw error;
    }
  };
  return {
    read: (input) => send("read", input),
    write: (input) => send("write", input),
  };
}
