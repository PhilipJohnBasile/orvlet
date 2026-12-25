import { LIVE_ARTIFACT_LIMITS, LIVE_ARTIFACT_REQUEST_TYPE, LIVE_ARTIFACT_RESPONSE_TYPE, type LiveArtifactCapability } from "@orvlet/shared/live-artifacts";

/**
 * The wire format of the live artifact bridge (specs/live-artifacts.md, "Bridge protocol"): the
 * strict request envelope, the method table and the error codes. Pure; the host logic is in
 * liveArtifactBridge.ts.
 */

export type LiveArtifactRequestId = string | number;

export interface LiveArtifactRequest {
  type: typeof LIVE_ARTIFACT_REQUEST_TYPE;
  id: LiveArtifactRequestId;
  method: LiveArtifactMethod;
  params: Record<string, unknown>;
}

export interface LiveArtifactResponse {
  type: typeof LIVE_ARTIFACT_RESPONSE_TYPE;
  id: LiveArtifactRequestId;
  result?: unknown;
  error?: { code: number; message: string };
}

export const LIVE_ARTIFACT_METHODS = [
  "capabilities.get",
  "state.get",
  "state.set",
  "state.delete",
  "state.keys",
  "model.ask",
  "tools.call",
  "downloads.save",
] as const;
export type LiveArtifactMethod = (typeof LIVE_ARTIFACT_METHODS)[number];

export const METHOD_CAPABILITY: Record<LiveArtifactMethod, LiveArtifactCapability | null> = {
  "capabilities.get": null,
  "state.get": "state",
  "state.set": "state",
  "state.delete": "state",
  "state.keys": "state",
  "model.ask": "model",
  "tools.call": "tools",
  "downloads.save": "downloads",
};

export const LIVE_ARTIFACT_ERRORS = {
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  rateLimited: -32005,
  notDeclared: -32010,
  notEnabled: -32011,
  budgetExceeded: -32012,
  stateLimit: -32013,
  toolNotDeclared: -32014,
} as const;

const REQUEST_KEYS = new Set(["type", "id", "method", "params"]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRequestId(value: unknown): value is LiveArtifactRequestId {
  return (
    (typeof value === "string" && value.length > 0 && value.length <= 128) ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

export type ParsedLiveArtifactMessage =
  | { ok: true; request: LiveArtifactRequest }
  | { ok: false; id: LiveArtifactRequestId | null; code: number; message: string };

/** Validates one relayed request (a JSON string from the preload) against the strict schema. */
export function parseLiveArtifactMessage(json: unknown): ParsedLiveArtifactMessage | null {
  if (typeof json !== "string" || json.length > LIVE_ARTIFACT_LIMITS.requestMaxBytes) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.type !== LIVE_ARTIFACT_REQUEST_TYPE) return null;
  const id = isRequestId(value.id) ? value.id : null;
  const invalid = (message: string): ParsedLiveArtifactMessage => ({
    ok: false,
    id,
    code: LIVE_ARTIFACT_ERRORS.invalidRequest,
    message,
  });
  if (id === null) return invalid("The request needs an id (a string or a number)");
  if (Object.keys(value).some((key) => !REQUEST_KEYS.has(key))) return invalid("The request has unknown fields");
  if (typeof value.method !== "string") return invalid("The request needs a method");
  if (!(LIVE_ARTIFACT_METHODS as readonly string[]).includes(value.method)) {
    return { ok: false, id, code: LIVE_ARTIFACT_ERRORS.methodNotFound, message: `Unknown method: ${value.method.slice(0, 64)}` };
  }
  if (value.params !== undefined && !isRecord(value.params)) return invalid("params must be an object");
  return {
    ok: true,
    request: {
      type: LIVE_ARTIFACT_REQUEST_TYPE,
      id,
      method: value.method as LiveArtifactMethod,
      params: (value.params as Record<string, unknown> | undefined) ?? {},
    },
  };
}

