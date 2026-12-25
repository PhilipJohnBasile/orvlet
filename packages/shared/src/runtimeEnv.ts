export const ORVLET_RUNTIME_ENV_KEY = "ORVLET_RUNTIME_ENV";
export const ORVLET_HTTP_PROXY_ENV_KEY = "ORVLET_HTTP_PROXY";
export const ORVLET_NO_PROXY_ENV_KEY = "ORVLET_NO_PROXY";
/** Desktop Host only: transmit one network configuration to the desktop-attached remote server. */
export const ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY =
  "ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY";
export const ORVLET_REMOTE_HTTP_PROXY_ENV_KEY = "ORVLET_REMOTE_HTTP_PROXY";
export const ORVLET_REMOTE_NO_PROXY_ENV_KEY = "ORVLET_REMOTE_NO_PROXY";
export const ORVLET_AGENT_CA_CERT_ENV_KEY = "ORVLET_AGENT_CA_CERT";
export const ORVLET_TOOL_ENV_PASSTHROUGH_ENV_KEY = "ORVLET_TOOL_ENV_PASSTHROUGH_JSON";
/** Desktop Main forwards the server's per-feature gray-release decision to Local/Remote Host. */
export const ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV = "ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED";
export const ORVLET_CUA_BROKER_SOCKET_ENV_KEY = "ORVLET_CUA_PERMISSION_BROKER_SOCKET";
/** Shared node_repl host marker; unlike the broker bearer values it is not a secret. */
export const ORVLET_CUA_NODE_REPL_HOST_ENV_KEY = "ORVLET_CUA_NODE_REPL_HOST";

export type OrvletRuntimeEnv = "development" | "production" | "test";

type EnvRecord = Record<string, string | undefined>;

/** The self-hosted web server's access token; read once by the server and removed from its environment. */
export const ORVLET_SERVER_AUTH_TOKEN_ENV_KEY = "ORVLET_SERVER_AUTH_TOKEN";

const SANITIZED_RUNTIME_ENV_KEYS = [
  "NODE_ENV",
  "ELECTRON_RUN_AS_NODE",
  "NODE_NO_WARNINGS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "GIT_SSL_CAINFO",
  ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY,
  ORVLET_REMOTE_HTTP_PROXY_ENV_KEY,
  ORVLET_REMOTE_NO_PROXY_ENV_KEY,
  // Retired Computer Use broker credentials. This build never produces them, but a stale shell or an
  // earlier build's Helper may still set them; they are stripped from every child environment so no
  // MCP server, Bash or tool subprocess can inherit them (confused-deputy protection).
  ORVLET_CUA_BROKER_SOCKET_ENV_KEY,
  "ORVLET_CUA_PERMISSION_BROKER_TOKEN",
  "ORVLET_CUA_PERMISSION_BROKER_REFRESH_MARKER",
  "ORVLET_CUA_PLUGIN_AUTHORITY",
  // Orvlet has no telemetry. These historical identity/telemetry variables are no longer read, but are
  // still removed from every child environment so a stale configuration cannot pass an account,
  // device identifier or hash to Host, Bash or MCP processes. User-owned OTEL_* variables are left
  // untouched: Orvlet no longer exports OTLP itself, so they belong to the user's own tools.
  "ORVLET_MODEL_TELEMETRY_ENABLED",
  "ORVLET_TELEMETRY_DEVICE_MID",
  "ORVLET_TELEMETRY_USER_ID",
  "ORVLET_TELEMETRY_USER_ID_HASH",
  "ORVLET_TELEMETRY_USER_SUBJECT_ID",
  "ORVLET_TELEMETRY_IDENTITY_STATE",
  "ORVLET_TELEMETRY_RUNTIME_SURFACE",
  "ORVLET_TELEMETRY_RUNTIME_DISTRIBUTION",
  // The self-hosted web server's access token (specs/standalone-desktop.md): with it any local
  // process could call every Host service over /ws, so no child process may inherit it.
  ORVLET_SERVER_AUTH_TOKEN_ENV_KEY,
] as const;

const NON_TOOL_PASSTHROUGH_RUNTIME_ENV_KEYS = [
  "NODE_ENV",
  "ELECTRON_RUN_AS_NODE",
  "NODE_NO_WARNINGS",
  // Retired Computer Use broker credentials must not be restored to Bash/tool subprocesses through tool-env-passthrough.
  ORVLET_CUA_BROKER_SOCKET_ENV_KEY,
  "ORVLET_CUA_PERMISSION_BROKER_REFRESH_MARKER",
  "ORVLET_CUA_PLUGIN_AUTHORITY",
  ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY,
  ORVLET_REMOTE_HTTP_PROXY_ENV_KEY,
  ORVLET_REMOTE_NO_PROXY_ENV_KEY,
  // Never restored to a tool through the passthrough either.
  ORVLET_SERVER_AUTH_TOKEN_ENV_KEY,
  // Internal bridge/state pointers stay preserved by sanitizeOrvletRuntimeEnv for Local Host and
  // agent bootstrap, and are never captured into tool-env-passthrough.
  "ORVLET_FOUNDATION_MODELS_STATE_FILE",
  "ORVLET_FOUNDATION_MODELS_BASE_URL",
  "ORVLET_CREDENTIAL_PASSPHRASE_FILE",
  "ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET",
  "ORVLET_TERMINAL_HOST_DIR",
] as const;

/**
 * Sensitive environment values of custom coding agents (row 3104). The Host puts one variable per value in the agent runtime's
 * environment at spawn (the key hides the agent id and name); the runtime captures them into memory at start, removes them from
 * its environment, and hands a value only to the agent process it belongs to. No Bash tool, MCP server or other agent inherits them.
 */
export const ORVLET_AGENT_SECRET_ENV_PREFIX = "ORVLET_AGENT_SECRET_";

function hash32(text: string, seed: number): string {
  let h = seed >>> 0;
  for (let index = 0; index < text.length; index += 1) h = Math.imul(h ^ text.charCodeAt(index), 16777619) >>> 0;
  return h.toString(16).padStart(8, "0");
}

/** The variable name that carries one agent's sensitive value from the Host to the runtime. */
export function agentSecretEnvKey(agentId: string, name: string): string {
  const text = `${agentId}\0${name}`;
  return `${ORVLET_AGENT_SECRET_ENV_PREFIX}${hash32(text, 2166136261)}${hash32(text, 5381)}${hash32(`${text}\0v1`, 7919)}`.toUpperCase();
}

const capturedAgentSecrets = new Map<string, string>();

function captureAgentSecrets(env: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key.toUpperCase().startsWith(ORVLET_AGENT_SECRET_ENV_PREFIX)) capturedAgentSecrets.set(key.toUpperCase(), value);
  }
}

/** The value the Host supplied for this agent's sensitive variable, or undefined. Only the agent launcher reads this. */
export function getCapturedAgentSecret(agentId: string, name: string): string | undefined {
  return capturedAgentSecrets.get(agentSecretEnvKey(agentId, name));
}

const SANITIZED_PACKAGE_MANAGER_ENV_PATTERN =
  /^(npm_config|yarn|pnpm)_(http_proxy|https_proxy|proxy|all_proxy|no_proxy|cafile|ca)$/i;

export function normalizeOrvletRuntimeEnv(value: string | undefined): OrvletRuntimeEnv | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "development" || normalized === "production" || normalized === "test") {
    return normalized;
  }
  return undefined;
}

export function resolveOrvletRuntimeEnv(
  env: Record<string, string | undefined>,
  fallback: OrvletRuntimeEnv = "production",
): OrvletRuntimeEnv {
  return normalizeOrvletRuntimeEnv(env[ORVLET_RUNTIME_ENV_KEY]) ?? fallback;
}

const ORVLET_CUA_PLUGIN_AUTHORITY_ENV_KEY = "ORVLET_CUA_PLUGIN_AUTHORITY";

interface CapturedCuaBrokerCredentials {
  socket: string;
  pluginAuthority: string;
  refreshMarker?: string;
}

let capturedCuaBrokerCredentials: Readonly<CapturedCuaBrokerCredentials> | undefined;

// Retired Computer Use: the broker credentials are captured before sanitizing only because
// apps/orvlet-cli still reads them through getCapturedOrvletCuaBrokerCredentials(); remove this capture
// once that consumer is gone. The values are never written back to any subprocess env.
function captureOrvletCuaBrokerCredentials(env: Record<string, string | undefined>): void {
  const socket = env[ORVLET_CUA_BROKER_SOCKET_ENV_KEY]?.trim();
  const pluginAuthority = env[ORVLET_CUA_PLUGIN_AUTHORITY_ENV_KEY]?.trim();
  const refreshMarker = env["ORVLET_CUA_PERMISSION_BROKER_REFRESH_MARKER"]?.trim();
  // Connecting with no password: socket + authority (config-provenance random number) the same group appears to form a valid evidence group;
  // Half-group indicates that the upper injection is incomplete or is rotating.
  if (socket && pluginAuthority) {
    capturedCuaBrokerCredentials = Object.freeze({
      socket,
      pluginAuthority,
      ...(refreshMarker ? { refreshMarker } : {}),
    });
    return;
  }
  if (socket || pluginAuthority) {
    // Find half-group evidence indicates that the upper injection is incomplete or is rotating; remove the old fast picture and fail-closed, The other half cannot be reused.
    capturedCuaBrokerCredentials = undefined;
  }
}

export function getCapturedOrvletCuaBrokerCredentials(): {
  socket: string | undefined;
  pluginAuthority: string | undefined;
  refreshMarker?: string;
} {
  return capturedCuaBrokerCredentials
    ? { ...capturedCuaBrokerCredentials }
    : { socket: undefined, pluginAuthority: undefined };
}

export function sanitizeOrvletRuntimeEnv<T extends Record<string, string | undefined>>(
  env: T,
): Record<string, string> {
  captureOrvletCuaBrokerCredentials(env);
  captureAgentSecrets(env);
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || shouldSanitizeOrvletRuntimeEnvKey(key)) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

export function buildOrvletToolEnvPassthroughEnv(env: EnvRecord): Record<string, string> {
  const captured = readOrvletToolEnvPassthroughEnv(env);

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || !shouldCaptureOrvletToolEnvPassthroughKey(key)) {
      continue;
    }
    captured[key] = value;
  }

  return stringifyOrvletToolEnvPassthroughEnv(captured);
}

export function readOrvletToolEnvPassthroughEnv(env: EnvRecord): Record<string, string> {
  const raw = env[ORVLET_TOOL_ENV_PASSTHROUGH_ENV_KEY];
  if (!raw) {
    return {};
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }

    const captured: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (
        typeof value === "string" &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) &&
        shouldCaptureOrvletToolEnvPassthroughKey(key)
      ) {
        captured[key] = value;
      }
    }
    return captured;
  } catch {
    return {};
  }
}

export function sanitizeOrvletRuntimeEnvInPlace(env: Record<string, string | undefined>): void {
  captureOrvletCuaBrokerCredentials(env);
  captureAgentSecrets(env);
  for (const key of Object.keys(env)) {
    if (shouldSanitizeOrvletRuntimeEnvKey(key)) {
      delete env[key];
    }
  }
}

/** Historical telemetry keys: stripped from child environments and never passed through to tools. */
function isLegacyOrvletTelemetryEnvKey(key: string): boolean {
  return key.startsWith("ORVLET_TELEMETRY_") || key === "ORVLET_MODEL_TELEMETRY_ENABLED";
}

export function shouldSanitizeOrvletRuntimeEnvKey(key: string): boolean {
  const upperKey = key.toUpperCase();
  return (
    SANITIZED_RUNTIME_ENV_KEYS.some((candidate) => candidate === upperKey) ||
    isLegacyOrvletTelemetryEnvKey(upperKey) ||
    upperKey.startsWith(ORVLET_AGENT_SECRET_ENV_PREFIX) ||
    SANITIZED_PACKAGE_MANAGER_ENV_PATTERN.test(key)
  );
}

export function shouldCaptureOrvletToolEnvPassthroughKey(key: string): boolean {
  const upperKey = key.toUpperCase();
  if (isLegacyOrvletTelemetryEnvKey(upperKey) || upperKey.startsWith(ORVLET_AGENT_SECRET_ENV_PREFIX)) {
    return false;
  }
  if (NON_TOOL_PASSTHROUGH_RUNTIME_ENV_KEYS.some((candidate) => candidate === upperKey)) {
    return false;
  }
  return shouldSanitizeOrvletRuntimeEnvKey(key);
}

function stringifyOrvletToolEnvPassthroughEnv(
  captured: Record<string, string>,
): Record<string, string> {
  const entries = Object.entries(captured).sort(([left], [right]) => left.localeCompare(right));
  if (entries.length === 0) {
    return {};
  }
  return {
    [ORVLET_TOOL_ENV_PASSTHROUGH_ENV_KEY]: JSON.stringify(Object.fromEntries(entries)),
  };
}
