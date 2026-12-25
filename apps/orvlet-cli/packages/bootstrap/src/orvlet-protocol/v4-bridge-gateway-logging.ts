import type { V4GatewayHost } from "../orvlet-protocol-v4/v4-gateway.js";
import type { V4GatewayBridgeReferences } from "./v4-bridge-reference-contracts.js";

export function createV4GatewayLoggingHooks(deps: V4GatewayBridgeReferences): Pick<V4GatewayHost,
  | "onError"
> {
  const { context } = deps;
  return {
    onError: (scope, error, errorContext) =>
      context.logger?.warn("Orvlet Protocol v4 gateway error", {
        ...errorContext,
        error: error instanceof Error ? error.message : String(error),
        event: "orvlet_protocol.v4.gateway_error",
        module: "bootstrap.orvlet_protocol",
        scope,
      }),
  };
}
