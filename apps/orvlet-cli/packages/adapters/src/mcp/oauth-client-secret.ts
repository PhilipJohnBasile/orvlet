// Pre-registered OAuth client secret (specs/mcp-oauth-storage.md, "Pre-registered client"): for an
// MCP server without dynamic client registration the user supplies a client id (kept in the
// configuration) and a client secret (kept only in the OS-backed credential store, never in a
// configuration file). The adapter reads it when it connects.
import type { McpServerConfig } from "@orvlet/contracts";
import type { SharedOrvletCredentialStore } from "../auth/shared-credentials.js";
import { createCredentialKeyPrefix, resolveAuthorizationCodeOAuthConfig } from "./oauth.js";
import { resolveDefaultMcpOAuthCredentialStore } from "./oauth-host-store.js";

/** The store key of a server's pre-registered client secret, or undefined when none applies. */
export function mcpClientSecretKey(name: string, config: McpServerConfig): string | undefined {
  if (config.type === "stdio") return undefined;
  const oauth = resolveAuthorizationCodeOAuthConfig(config);
  if (!oauth?.clientId) return undefined;
  return `${createCredentialKeyPrefix(name, config.url, oauth)}:client_secret`;
}

function requireKey(name: string, config: McpServerConfig): string {
  const key = mcpClientSecretKey(name, config);
  if (!key) throw new Error(`“${name}” has no OAuth client id; set one before storing a client secret.`);
  return key;
}

export interface McpClientSecretOptions {
  credentialStore?: SharedOrvletCredentialStore;
  env?: Record<string, string | undefined>;
}

/** Stores the secret in the credential store (OS-backed); an empty secret is refused. */
export async function storeMcpClientSecret(
  input: McpClientSecretOptions & { name: string; config: McpServerConfig; secret: string },
): Promise<void> {
  const secret = input.secret.trim();
  if (secret.length === 0) throw new Error("The OAuth client secret must not be empty.");
  const store = input.credentialStore ?? resolveDefaultMcpOAuthCredentialStore(input.env);
  await store.save(requireKey(input.name, input.config), secret);
}

/** Removes a stored secret; true when one was there. */
export async function forgetMcpClientSecret(
  input: McpClientSecretOptions & { name: string; config: McpServerConfig },
): Promise<boolean> {
  const key = mcpClientSecretKey(input.name, input.config);
  if (!key) return false;
  const store = input.credentialStore ?? resolveDefaultMcpOAuthCredentialStore(input.env);
  const present = await store.load(key).catch(() => null);
  await store.delete(key);
  return present !== null && present !== undefined;
}

/**
 * The config with the stored secret filled in, in memory only. A secret written in the
 * configuration file still wins; a server without a client id, or without a stored secret, is
 * returned unchanged.
 */
export async function withStoredMcpClientSecret(
  name: string,
  config: McpServerConfig,
  store: () => SharedOrvletCredentialStore,
): Promise<McpServerConfig> {
  if (config.type === "stdio" || config.oauth?.type !== "authorization_code") return config;
  if (!config.oauth.clientId || config.oauth.clientSecret) return config;
  const key = mcpClientSecretKey(name, config);
  if (!key) return config;
  const secret = await store().load(key).catch(() => null);
  if (!secret) return config;
  return { ...config, oauth: { ...config.oauth, clientSecret: secret } };
}
