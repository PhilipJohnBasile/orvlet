/**
 * Request-attribution helpers split out of runner-status.ts (max-lines); the public API is still exported from runner-status.ts.
 *
 * Dependency direction with runner-status.ts: this file only `import type`s its `ModelStatusContext`, so it is not circular at runtime.
 */

import type {
  ModelRequestSessionType as ModelRequestSessionTypeValue,
  ResolvedModelApiCallObservation,
} from "@orvlet/contracts";
import { ModelApiActorKind, ModelApiOperation, ModelRequestSessionType } from "@orvlet/contracts";
import { isOpenCodeGoBaseUrl } from "./opencode-session.js";
import type { ModelStatusContext } from "./runner-status.js";

const SESSION_ID_INTERNAL_PREFIX = "sess_";
const SESSION_ID_SUBAGENT_PREFIX = "subagent_agent_";
const OPENCODE_SESSION_HEADER = "x-opencode-session";

/**
 * Local correlation header for the developer network-capture proxy (apps/orvlet-cli/packages/debug).
 * It is added only when that proxy is configured via ORVLET_DEBUG_NETWORK_CAPTURE_TRACE=1, and the
 * proxy strips it before forwarding, so it never reaches a provider.
 */
export const LOCAL_CAPTURE_TRACE_HEADER = "x-orvlet-trace-id";
export const LOCAL_CAPTURE_TRACE_ENV = "ORVLET_DEBUG_NETWORK_CAPTURE_TRACE";

export function isLocalNetworkCaptureTraceEnabled(
  env: Record<string, string | undefined> | undefined,
): boolean {
  return env?.[LOCAL_CAPTURE_TRACE_ENV]?.trim() === "1";
}

/**
 * Provider-bound request headers derived from the request context.
 *
 * Request, trace, query and session identifiers stay local (status events, logs, model I/O debug
 * records); they are not sent to model providers (specs/standalone-desktop.md, Network policy).
 * The single provider-specific exception is `x-opencode-session`, which OpenCode Go endpoints
 * require for session affinity.
 */
export function createModelRequestAttributionHeaders(
  statusContext: ModelStatusContext,
  env?: Record<string, string | undefined>,
): Record<string, string> {
  const openCodeSessionHeaderValue = isOpenCodeGoBaseUrl(statusContext.baseURL)
    ? normalizeModelSessionIdForAttribution(statusContext.sessionId)
    : undefined;
  return {
    ...(openCodeSessionHeaderValue ? { [OPENCODE_SESSION_HEADER]: openCodeSessionHeaderValue } : {}),
    ...(isLocalNetworkCaptureTraceEnabled(env)
      ? { [LOCAL_CAPTURE_TRACE_HEADER]: statusContext.traceId }
      : {}),
  };
}

export function resolveModelRequestSessionType(
  explicitType: unknown,
  modelCall: Pick<ResolvedModelApiCallObservation, "actorKind" | "operation">,
): ModelRequestSessionTypeValue {
  if (isModelRequestSessionType(explicitType)) return explicitType;
  if (modelCall.operation !== ModelApiOperation.AgentStep) {
    return ModelRequestSessionType.Other;
  }
  if (modelCall.actorKind === ModelApiActorKind.MainAgent) {
    return ModelRequestSessionType.Main;
  }
  if (modelCall.actorKind === ModelApiActorKind.Subagent) {
    return ModelRequestSessionType.Subagent;
  }
  return ModelRequestSessionType.Other;
}

function isModelRequestSessionType(value: unknown): value is ModelRequestSessionTypeValue {
  return (
    value === ModelRequestSessionType.Main ||
    value === ModelRequestSessionType.Subagent ||
    value === ModelRequestSessionType.Other
  );
}

export function normalizeModelSessionIdForAttribution(
  sessionId: ModelStatusContext["sessionId"],
): string | undefined {
  if (!sessionId) return undefined;
  // Strip internal prefixes so the OpenCode affinity key does not expose query_/subagent_agent_ details.
  return stripHeaderInternalPrefixes(sessionId, [
    SESSION_ID_INTERNAL_PREFIX,
    SESSION_ID_SUBAGENT_PREFIX,
  ]);
}

function stripHeaderInternalPrefixes(value: string, prefixes: string[]): string {
  let headerValue = value;
  for (const prefix of prefixes) {
    if (headerValue.startsWith(prefix) && headerValue.length > prefix.length) {
      headerValue = headerValue.slice(prefix.length);
    }
  }
  return headerValue || value;
}
