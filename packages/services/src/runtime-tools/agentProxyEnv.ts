import {
  ORVLET_AGENT_CA_CERT_ENV_KEY,
  ORVLET_HTTP_PROXY_ENV_KEY,
  ORVLET_NO_PROXY_ENV_KEY,
  ORVLET_WORKSPACE_IDENTITY_ENV,
} from "@orvlet/shared";

// Inject the page's HTTP proxy, no-proxy and custom CA settings into the agent subprocess environment variables.
// The agent is a subprocess and inherits the host process.env; the agent and the certificate are injected at spawn time so they take effect the next time the agent starts.
//
// Proxy: a standard trio is set up from the page configuration ahead of the same-named inherited shell variables (the model registry uses HTTPS_PROXY →
// HTTP_PROXY → …; uppercase wins first; additionally setting ORVLET_HTTP_PROXY gives the Bash tool subprocess env the highest priority.
//
// No proxy: only the page-configured bypass rules are accepted; ORVLET_NO_PROXY lets the provider/http adapter
// the user shell's NO_PROXY is not read; the same rule applies.
//
// Custom CA: only the PEM entered on the settings page is accepted — injecting NODE_EXTRA_CA_CERTS lets the agent (including requests to the model provider)
// trust it when Node starts, while ORVLET_AGENT_CA_CERT carries the CA to the adapter and tool subprocesses during runtime.

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  ORVLET_HTTP_PROXY_ENV_KEY,
] as const;
const NO_PROXY_ENV_KEYS = ["NO_PROXY", "no_proxy", ORVLET_NO_PROXY_ENV_KEY] as const;

function buildAgentProxyEnv(httpProxy: string | undefined): Record<string, string> {
  const normalized = normalizeProxyValue(httpProxy);
  if (!normalized) {
    return {};
  }
  const env: Record<string, string> = {};
  for (const key of PROXY_ENV_KEYS) {
    env[key] = normalized;
  }
  return env;
}

function buildAgentCaCertEnv(caCertPath: string | undefined): Record<string, string> {
  const trimmed = caCertPath?.trim();
  if (!trimmed) {
    return {};
  }
  return {
    // NODE_EXTRA_CA_CERTS must exist before the Node process starts; ORVLET_AGENT_CA_CERT is installed at runtime,
    // for provider fetch and tool subprocesses, avoiding loss of the standard CA from the environment after the app is cleared — an explicit certificate injection path.
    NODE_EXTRA_CA_CERTS: trimmed,
    [ORVLET_AGENT_CA_CERT_ENV_KEY]: trimmed,
  };
}

function buildAgentNoProxyEnv(noProxy: string | undefined): Record<string, string> {
  const normalized = normalizeNoProxyValue(noProxy);
  if (!normalized) {
    return {};
  }
  const env: Record<string, string> = {};
  for (const key of NO_PROXY_ENV_KEYS) {
    env[key] = normalized;
  }
  return env;
}

/**
 * Env passed when spawning the agent for one-shot analysis: Agent + No Proxy + custom CA.
 * These values come from the user's AppSettings configuration; the standard agent/certificate variables from the user shell have already been cleaned up above.
 */
export function buildAgentRuntimeEnv(input: {
  httpProxy: string | undefined;
  noProxy?: string | undefined;
  caCertPath?: string | undefined;
}): Record<string, string> {
  const proxyEnv = buildAgentProxyEnv(input.httpProxy);
  return {
    ...proxyEnv,
    ...buildAgentNoProxyEnv(input.noProxy),
    ...buildAgentCaCertEnv(input.caCertPath),
  };
}

/** Injects the host-known remote workspace identity into the corresponding agent; local workspaces keep the path fallback. */
export function buildAgentWorkspaceIdentityEnv(
  workspaceIdentity: string | undefined,
): Record<string, string> {
  const trimmed = workspaceIdentity?.trim();
  return trimmed ? { [ORVLET_WORKSPACE_IDENTITY_ENV]: trimmed } : {};
}

function normalizeProxyValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  // If a scheme is already present (http://, socks5://, etc.), it is kept; a bare host:port gets http:// prepended.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `http://${trimmed}`;
}

function normalizeNoProxyValue(value: string | undefined): string | undefined {
  const tokens = value
    ?.split(",")
    .map((token) => token.trim())
    .filter(Boolean);
  return tokens && tokens.length > 0 ? tokens.join(",") : undefined;
}
