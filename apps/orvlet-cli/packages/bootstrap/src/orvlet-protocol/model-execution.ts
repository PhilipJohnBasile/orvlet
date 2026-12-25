import type { ModelRequestAuth } from "@orvlet/contracts";
import type { CommandPayloadMap } from "@orvlet/shared/orvlet-protocol-v4";
import type { SendInputOptions } from "../app/types.js";

/** The two input protocols share implementation material projections; not Secret/Ticket Enter a persistence intent. */
export function createModelExecutionContext(
  input: NonNullable<CommandPayloadMap["sendText"]["modelExecution"]>,
): NonNullable<SendInputOptions["modelExecution"]> {
  const requestAuth = input.requestAuth ? freezeRequestAuth(input.requestAuth) : undefined;
  return {
    ...(input.memoryExtraction ? { memoryExtraction: input.memoryExtraction } : {}),
    selectionScope: "execution",
    ...(requestAuth
      ? {
          requestDependencies: { requestAuth: { source: { resolve: async () => requestAuth } } },
        }
      : {}),
    ...(input.subagents ? { subagents: input.subagents } : {}),
  };
}

function freezeRequestAuth(input: ModelRequestAuth): ModelRequestAuth {
  return Object.freeze({
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    ...(input.headers ? { headers: Object.freeze({ ...input.headers }) } : {}),
    ...(input.aws ? { aws: Object.freeze({ ...input.aws }) } : {}),
    // The account whose key signs this request (row 3073): per-response records name it
    // (specs/rate-limits-and-reset.md).
    ...(input.credentialRef ? { credentialRef: input.credentialRef } : {}),
  });
}
