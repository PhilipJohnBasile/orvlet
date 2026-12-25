// Sign out of an HTTP/SSE MCP server (specs/mcp-oauth-storage.md): every sign-in record of that
// server is removed from the store, so the next connection signs in again.
import type { McpServerConfig } from "@orvlet/contracts";
import type { SharedOrvletCredentialStore } from "../auth/shared-credentials.js";
import { createCredentialKeyPrefix, resolveAuthorizationCodeOAuthConfig } from "./oauth.js";
import { resolveDefaultMcpOAuthCredentialStore } from "./oauth-host-store.js";

/** Every record the OAuth flow writes under a server's key prefix. */
export const MCP_OAUTH_RECORD_NAMES = [
  "authorization_credentials",
  "client_information",
  "tokens",
  "discovery_state",
  "discovery_state_fetched_at",
  "pending_authorization",
] as const;

export interface McpSignOutResult {
  /** False for a server that has nothing to sign out of (stdio, client credentials, header). */
  applicable: boolean;
  /** How many stored records were found and removed. */
  removed: number;
}

/**
 * Removes the records of every given configuration of the server (the caller's view and the
 * agent's own configuration may differ, for example in a client id), so what the agent connects
 * with is always covered. Reports how many records were actually there.
 */
export async function signOutMcpServer(input: {
  name: string;
  config: McpServerConfig;
  /** Other configurations of the same server name to cover (the agent's own configuration). */
  alsoConfigs?: readonly McpServerConfig[];
  credentialStore?: SharedOrvletCredentialStore;
  env?: Record<string, string | undefined>;
}): Promise<McpSignOutResult> {
  const prefixes = new Set<string>();
  for (const config of [input.config, ...(input.alsoConfigs ?? [])]) {
    if (config.type === "stdio") continue;
    const oauthConfig = resolveAuthorizationCodeOAuthConfig(config);
    if (oauthConfig) prefixes.add(createCredentialKeyPrefix(input.name, config.url, oauthConfig));
  }
  if (prefixes.size === 0) return { applicable: false, removed: 0 };
  const store = input.credentialStore ?? resolveDefaultMcpOAuthCredentialStore(input.env);
  const keys = [...prefixes].flatMap((prefix) => MCP_OAUTH_RECORD_NAMES.map((recordName) => `${prefix}:${recordName}`));
  const present = await store.loadMany(keys).catch(() => ({}) as Record<string, string | null>);
  let removed = 0;
  // One removal per key keeps each request within both stores' limits.
  for (const key of keys) {
    if (present[key] !== null && present[key] !== undefined) removed += 1;
    await store.delete(key);
  }
  return { applicable: true, removed };
}
