// ============================================================
// The child runtime's outward-facing ports are derived here (single export)
// ============================================================
//
// The child runtime has two session identity axes:
//   The session's own sessionId — durable events / transcript / trace / session store, the child uses its own;
//   Identity via router         — all agent → app reverse requests (permission, AskUserQuestion, provider
//                        runtime headers), children must use the father's up to the root session.
// The client only knows the root session; if the client's session asks, the desktop side cannot find that session, the response is never sent, and the sub-agent hangs forever.
//
// These rules used to be scattered across child wiring points: core's subagent, two layers of private property wrappers, the dwf actor and the legacy
// workflow child passed the appOptions port directly — two of them were wrong, one was right. Here the derivation is aggregated into one, and
// **Father runtime** is called by (`AgentRuntime.createChildClientPorts`); `parentSessionId` is filled in by the father,
// so the caller cannot pass the wrong value.

import type { PermissionBrokerPort, SessionId } from "../deps.js";
import type { ProviderRuntimeHeadersPort } from "../types.js";
import type { SubagentInteractionOriginContext } from "../../subagent/interaction-origin.js";
import { createSubagentInteractionBroker } from "./subagent-interaction-broker.js";

/** A runtime's port collection for a protocol client. */
export interface ClientFacingPorts {
  permissionBroker?: PermissionBrokerPort;
  providerRuntimeHeadersPort?: ProviderRuntimeHeadersPort;
}

/**
 * Information required to create a child. `parentSessionId` is not here — it is only supplied by the father runtime,
 * which is the mechanical guarantee that "route by identity" is correct.
 */
export type ChildClientPortsContext = Omit<SubagentInteractionOriginContext, "parentSessionId">;

/**
 * Wraps the father's ports for the outside.
 *
 * - `providerRuntimeHeadersPort`: wraps a layer that rewrites the incoming `sessionId` to the father session (host) runtime when reporting to its own
 *   session, see methods/model-runtime-headers.ts). With multiple layers, **the further out** (the closer to the client's
 *   execution), the final value is necessarily the root session.
 * - `permissionBroker`: wraps a rewrite of `request.sessionId`, likewise written on the outside; `origin` is already correct at the innermost level,
 *   so the subsidiary affiliation is not deleted by the outer level.
 */
export function deriveChildClientPorts(
  parent: ClientFacingPorts,
  context: ChildClientPortsContext & { parentSessionId: SessionId },
): ClientFacingPorts {
  return {
    ...(parent.permissionBroker === undefined
      ? {}
      : { permissionBroker: createSubagentInteractionBroker(parent.permissionBroker, context) }),
    ...(parent.providerRuntimeHeadersPort === undefined
      ? {}
      : {
          providerRuntimeHeadersPort: rerouteProviderRuntimeHeadersPort(
            parent.providerRuntimeHeadersPort,
            context.parentSessionId,
          ),
        }),
  };
}

/**
 * provider runtime headers It is independent reverse agreement request, without sub-event mirror; sub-session sessionId Only CLI
 * Internal book, desktop only subscribes to the father task Meeting, so update the account certificate header You must use the parent session route. Service level meetings
 * Identify whether the request model is consistent with the current model of the parent meeting, only sync this time when it is not consistent header, Do not cut the father session to a submodel.
 */
function rerouteProviderRuntimeHeadersPort(
  parentPort: ProviderRuntimeHeadersPort,
  parentSessionId: SessionId,
): ProviderRuntimeHeadersPort {
  return {
    shouldRefreshBeforeModelRequest(input) {
      return parentPort.shouldRefreshBeforeModelRequest?.(input) ?? true;
    },
    refreshBeforeModelRequest(input) {
      return parentPort.refreshBeforeModelRequest({ ...input, sessionId: parentSessionId });
    },
    ...(parentPort.releaseEndpointLease
      ? {
          releaseEndpointLease(input) {
            return parentPort.releaseEndpointLease!({ ...input, sessionId: parentSessionId });
          },
        }
      : {}),
  };
}
