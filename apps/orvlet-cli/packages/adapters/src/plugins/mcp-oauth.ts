import type { McpOAuthConfig } from "@orvlet/contracts";
import { isMcpOAuthSignInConsent, type McpOAuthSignInConsent } from "@orvlet/shared";
import { isRecord } from "./helpers.js";

export type PluginOAuthTemplateResolver = (
  value: string,
  options: { allowSensitive: boolean },
) => string;

function requireString(value: unknown, message: string): string {
  if (typeof value === "string" && value.length > 0) return value;
  throw new Error(message);
}

function resolveSignInConsent(
  value: unknown,
  resolve: PluginOAuthTemplateResolver,
): McpOAuthSignInConsent | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new Error('MCP OAuth signInConsent must be "ask" or "allowed"');
  }
  const resolved = resolve(value, { allowSensitive: false });
  if (isMcpOAuthSignInConsent(resolved)) return resolved;
  throw new Error(`Invalid MCP OAuth signInConsent: ${resolved}`);
}

/** Resolves plugin-declared MCP OAuth configuration, keeping sensitive fields confined to sensitive sinks. */
export function resolvePluginMcpOAuthConfig(
  value: unknown,
  resolve: PluginOAuthTemplateResolver,
): McpOAuthConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new Error("MCP OAuth config must be an object");
  }
  if (value.type === "client_credentials") {
    const clientSecret =
      typeof value.clientSecret === "string" && value.clientSecret.length > 0
        ? resolve(value.clientSecret, { allowSensitive: true })
        : undefined;
    const privateKey =
      typeof value.privateKey === "string" && value.privateKey.length > 0
        ? resolve(value.privateKey, { allowSensitive: true })
        : isRecord(value.privateKey)
          ? { ...value.privateKey }
          : undefined;
    const algorithm =
      typeof value.algorithm === "string" && value.algorithm.length > 0
        ? resolve(value.algorithm, { allowSensitive: false })
        : undefined;
    if (!clientSecret && !(privateKey && algorithm)) {
      throw new Error(
        "MCP OAuth client_credentials requires clientSecret or privateKey with algorithm",
      );
    }
    return {
      type: "client_credentials",
      clientId: resolve(
        requireString(value.clientId, "MCP OAuth client_credentials requires clientId"),
        { allowSensitive: false },
      ),
      ...(clientSecret ? { clientSecret } : {}),
      ...(privateKey ? { privateKey } : {}),
      ...(algorithm ? { algorithm } : {}),
      ...(typeof value.jwtLifetimeSeconds === "number" &&
      Number.isInteger(value.jwtLifetimeSeconds) &&
      value.jwtLifetimeSeconds > 0
        ? { jwtLifetimeSeconds: value.jwtLifetimeSeconds }
        : {}),
      ...(typeof value.expectedIssuer === "string" && value.expectedIssuer.length > 0
        ? { expectedIssuer: resolve(value.expectedIssuer, { allowSensitive: false }) }
        : {}),
      ...(typeof value.clientName === "string"
        ? { clientName: resolve(value.clientName, { allowSensitive: false }) }
        : {}),
      ...(typeof value.scope === "string"
        ? { scope: resolve(value.scope, { allowSensitive: false }) }
        : {}),
    };
  }
  if (value.type === "authorization_code") {
    const signInConsent = resolveSignInConsent(value.signInConsent, resolve);
    return {
      type: "authorization_code",
      ...(typeof value.clientId === "string"
        ? { clientId: resolve(value.clientId, { allowSensitive: false }) }
        : {}),
      ...(typeof value.clientSecret === "string"
        ? { clientSecret: resolve(value.clientSecret, { allowSensitive: true }) }
        : {}),
      ...(typeof value.clientName === "string"
        ? { clientName: resolve(value.clientName, { allowSensitive: false }) }
        : {}),
      ...(typeof value.redirectPath === "string"
        ? { redirectPath: resolve(value.redirectPath, { allowSensitive: false }) }
        : {}),
      ...(typeof value.clientMetadataUrl === "string"
        ? { clientMetadataUrl: resolve(value.clientMetadataUrl, { allowSensitive: false }) }
        : {}),
      ...(typeof value.scope === "string"
        ? { scope: resolve(value.scope, { allowSensitive: false }) }
        : {}),
      ...(typeof value.sendScopeOnRefresh === "boolean"
        ? { sendScopeOnRefresh: value.sendScopeOnRefresh }
        : {}),
      ...(signInConsent !== undefined ? { signInConsent } : {}),
    };
  }
  throw new Error(`Unsupported MCP OAuth type: ${String(value.type)}`);
}
