/**
 * Where this Orvlet instance's Apple Foundation Models bridge listens
 * (specs/foundation-models-supervision.md, "Port and endpoint").
 *
 * The catalog template and stored provider configurations keep the well-known endpoint
 * `http://127.0.0.1:18090/v1`. Every desktop instance runs its own bridge; when 18090 is taken
 * (another Orvlet window process, a test instance) the bridge listens on another loopback port and
 * Main publishes that endpoint in `ORVLET_FOUNDATION_MODELS_BASE_URL`. Requests addressed to the
 * well-known endpoint are then sent to this instance's bridge, so an instance never depends on a
 * bridge another instance owns, and stored configuration stays readable by older builds. When the
 * instance has no running bridge (disabled, missing, still starting or failed) Main publishes
 * `unavailable`, and such requests fail instead of reaching whatever listens on 18090.
 */

export const FOUNDATION_MODELS_DEFAULT_PORT = 18090;
export const FOUNDATION_MODELS_DEFAULT_BASE_URL = `http://127.0.0.1:${FOUNDATION_MODELS_DEFAULT_PORT}/v1`;
/** Set by the desktop main process to the endpoint of the bridge it owns; never user configuration. */
export const FOUNDATION_MODELS_BASE_URL_ENV = "ORVLET_FOUNDATION_MODELS_BASE_URL";
/**
 * Per-instance 0600 runtime state file published by Main before the first Host starts, carrying
 * the live loopback endpoint and per-process bearer token across async startup and crash restarts.
 */
export const FOUNDATION_MODELS_STATE_FILE_ENV = "ORVLET_FOUNDATION_MODELS_STATE_FILE";

export interface FoundationModelsBridgeStateRecord {
  readonly status: "starting" | "ready" | "unavailable";
  readonly baseUrl?: string;
  readonly authToken?: string;
}

/** Published instead of an endpoint when this instance has no running bridge. */
export const FOUNDATION_MODELS_UNAVAILABLE_ENDPOINT = "unavailable";
export const FOUNDATION_MODELS_UNAVAILABLE_MESSAGE =
  "Apple Foundation Models are not running in this window. Orvlet did not start its on-device bridge " +
  "(it is disabled, not built for this Mac, or failed to start); restart Orvlet to try again.";

/** A request addressed to the well-known endpoint while this instance has no bridge of its own. */
export class FoundationModelsUnavailableError extends Error {
  constructor() {
    super(FOUNDATION_MODELS_UNAVAILABLE_MESSAGE);
    this.name = "FoundationModelsUnavailableError";
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function parseLoopbackHttpUrl(value: string | null | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname) ? url : undefined;
  } catch {
    return undefined;
  }
}

/** True for the catalog's well-known bridge endpoint (any loopback spelling, with or without a path). */
export function isWellKnownFoundationModelsBaseUrl(baseUrl: string | null | undefined): boolean {
  const url = parseLoopbackHttpUrl(baseUrl);
  return url !== undefined && url.port === String(FOUNDATION_MODELS_DEFAULT_PORT);
}

interface NodeFsSync {
  readFileSync(path: string, encoding: "utf8"): string;
}

function readBridgeStateFile(
  env: Readonly<Record<string, string | undefined>> | undefined,
): FoundationModelsBridgeStateRecord | undefined {
  const statePath = env?.[FOUNDATION_MODELS_STATE_FILE_ENV]?.trim();
  if (!statePath) return undefined;
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  const fs = proc?.getBuiltinModule?.("node:fs") as NodeFsSync | undefined;
  if (!fs?.readFileSync) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object") return undefined;
    const record = parsed as Record<string, unknown>;
    const status = record.status;
    if (status !== "starting" && status !== "ready" && status !== "unavailable") return undefined;
    return {
      status,
      ...(typeof record.baseUrl === "string" ? { baseUrl: record.baseUrl } : {}),
      ...(typeof record.authToken === "string" && record.authToken.trim().length > 0
        ? { authToken: record.authToken.trim() }
        : {}),
    };
  } catch {
    return undefined;
  }
}

function resolveBridgeState(
  env: Readonly<Record<string, string | undefined>> | undefined,
): { status: "ready"; url: URL; authToken?: string } | { status: "unavailable" } | undefined {
  const state = readBridgeStateFile(env);
  if (state) {
    if (state.status === "ready") {
      const url = parseLoopbackHttpUrl(state.baseUrl);
      if (url) {
        return {
          status: "ready",
          url,
          ...(state.authToken ? { authToken: state.authToken } : {}),
        };
      }
    }
    return { status: "unavailable" };
  }
  const published = env?.[FOUNDATION_MODELS_BASE_URL_ENV]?.trim();
  if (!published) return undefined;
  const url = parseLoopbackHttpUrl(published);
  return url ? { status: "ready", url } : { status: "unavailable" };
}

/**
 * True when `baseUrl` is the well-known bridge endpoint and the desktop instance that started this
 * process published no usable endpoint of its own (`unavailable`, or any value that is not a
 * loopback HTTP URL). A process not started by an Orvlet desktop instance has no value and is
 * never in this state.
 */
export function isFoundationModelsBridgeUnavailable(
  baseUrl: string | null | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined = readProcessEnv(),
): boolean {
  if (!isWellKnownFoundationModelsBaseUrl(baseUrl)) return false;
  return resolveBridgeState(env)?.status === "unavailable";
}

/**
 * The endpoint a request to `baseUrl` should use. A well-known bridge endpoint is redirected to the
 * bridge this instance owns when Main published one; everything else is unchanged. The path and
 * query of the configured URL are kept. Throws `FoundationModelsUnavailableError` when the instance
 * has no bridge (`isFoundationModelsBridgeUnavailable`), never falling back to the stored URL.
 */
export function resolveFoundationModelsBaseUrl(
  baseUrl: string,
  env: Readonly<Record<string, string | undefined>> | undefined = readProcessEnv(),
): string {
  if (!isWellKnownFoundationModelsBaseUrl(baseUrl)) return baseUrl;
  const resolvedState = resolveBridgeState(env);
  if (!resolvedState) return baseUrl;
  if (resolvedState.status === "unavailable") throw new FoundationModelsUnavailableError();
  const bridge = resolvedState.url;
  const configured = new URL(baseUrl.trim());
  configured.hostname = bridge.hostname;
  configured.port = bridge.port;
  const resolved = configured.toString();
  // URL serialization adds a trailing slash to a bare origin; keep the caller's spelling otherwise.
  return baseUrl.trim().endsWith("/") || configured.pathname !== "/" ? resolved : resolved.replace(/\/$/, "");
}

/**
 * Returns the per-process loopback bearer header for this desktop instance's Apple Foundation
 * Models bridge when supervised with stdin authentication, or `undefined` for non-FM or
 * standalone invocations.
 */
export function resolveFoundationModelsAuthHeaders(
  baseUrl: string | null | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined = readProcessEnv(),
): Record<string, string> | undefined {
  if (!isWellKnownFoundationModelsBaseUrl(baseUrl)) return undefined;
  const resolvedState = resolveBridgeState(env);
  if (resolvedState?.status !== "ready" || !resolvedState.authToken) return undefined;
  return { authorization: `Bearer ${resolvedState.authToken}` };
}

function readProcessEnv(): Readonly<Record<string, string | undefined>> | undefined {
  const candidate = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return candidate?.env;
}
