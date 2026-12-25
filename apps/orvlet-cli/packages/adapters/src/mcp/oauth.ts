import { createHash } from "node:crypto";
import type { McpOAuthConfig, McpServerConfig } from "@orvlet/contracts";
import { type SharedOrvletCredentialStore } from "../auth/shared-credentials.js";
import { type McpOAuthAuthorizationContext } from "./oauth-shared.js";
type McpAuthorizationCodeOAuthConfig = Extract<McpOAuthConfig, { type: "authorization_code" }>;

export type { McpOAuthAuthorizationContext };

export interface McpOAuthRuntimeOptions {
  authorizationTimeoutMs?: number;
  credentialStore?: SharedOrvletCredentialStore;
  onAuthorizationRequired?: (context: McpOAuthAuthorizationContext) => Promise<void> | void;
  openAuthorizationUrl?: (context: McpOAuthAuthorizationContext) => Promise<void> | void;
}

/** The authorization-code settings of an HTTP/SSE server that may sign in, else undefined. */
export function resolveAuthorizationCodeOAuthConfig(
  config: McpServerConfig,
): McpAuthorizationCodeOAuthConfig | undefined {
  if (config.type === "stdio") return undefined;
  if (config.oauth?.type === "authorization_code") return config.oauth;
  if (config.oauth?.type === "client_credentials") return undefined;
  if (hasAuthorizationHeader(config.headers)) return undefined;

  // New construction HTTP/SSE MCP It is always preserved URL; OAuth Support should be provided by service
  // WWW-Authenticate / discovery It is not required to write in advance oauth The field.
  return {
    type: "authorization_code",
  };
}

function hasAuthorizationHeader(headers: Record<string, string> | undefined): boolean {
  if (!headers) return false;
  return Object.keys(headers).some((name) => name.toLowerCase() === "authorization");
}

export function createCredentialKeyPrefix(
  serverName: string,
  serverUrl: string,
  config: McpAuthorizationCodeOAuthConfig,
): string {
  // OAuth token and dynamics client Registration is based on authorized terms, scope/client/redirect The change must be authorized again.
  const hash = createHash("sha256")
    .update(
      [
        serverName,
        serverUrl,
        config.clientId ?? "",
        config.scope ?? "",
        config.redirectPath ?? "",
        // Appended only when set, so existing sign-ins keep their key.
        ...(config.clientMetadataUrl ? [config.clientMetadataUrl] : []),
      ].join("\n"),
    )
    .digest("hex")
    .slice(0, 24);
  return `mcp:oauth:${hash}`;
}
