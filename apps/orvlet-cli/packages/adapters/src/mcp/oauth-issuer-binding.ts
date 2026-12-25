import type { OAuthDiscoveryState } from "@modelcontextprotocol/client";

/** The issuer a discovery result names: the metadata `issuer`, else the authorization server URL. */
export function discoveredIssuer(state: OAuthDiscoveryState): string {
  return state.authorizationServerMetadata?.issuer ?? String(state.authorizationServerUrl);
}

/** Issuer equality; tolerates one trailing slash (the SDK derives URL-based issuers slash-suffixed). */
export function issuersEqual(left: string, right: string): boolean {
  return stripSlash(left) === stripSlash(right);
}

/**
 * Whether stored credentials recorded for `bound` may be used with the authorization server that
 * discovery now names. A credential with no recorded issuer is not refused: it is stamped later.
 */
export function credentialIssuerAllows(bound: string | undefined, current: string): boolean {
  return bound === undefined || issuersEqual(bound, current);
}

function stripSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}
