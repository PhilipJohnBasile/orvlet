import type { FetchLike, AuthProvider } from "@modelcontextprotocol/client";
import type { Logger, McpOAuthConfig } from "@orvlet/contracts";
import type { SharedOrvletCredentialStore } from "../auth/shared-credentials.js";
import { isCanonicalTokenNearExpiry, loadCredentialPair } from "./oauth-credentials.js";
import { createInteractiveAuthorizationRequiredError } from "./oauth-errors.js";
import { credentialIssuerAllows, discoveredIssuer } from "./oauth-issuer-binding.js";
import { loadDiscoveryRecord } from "./oauth-shared.js";
import { refreshMcpOAuthTokensUnderLock } from "./oauth-refresh.js";

type McpAuthorizationCodeOAuthConfig = Extract<McpOAuthConfig, { type: "authorization_code" }>;

interface CreateMcpOAuthTokenProviderInput {
  config: McpAuthorizationCodeOAuthConfig;
  credentialStore: SharedOrvletCredentialStore;
  fetchFn?: FetchLike;
  keyPrefix: string;
  logger?: Logger;
  serverName: string;
  serverUrl: string;
}

/**
 * Phase 1 runtime AuthProvider.
 *
 * Only implements `token()` and `onUnauthorized()`, **not** `OAuthClientProvider`: the transport's
 * `isOAuthClientProvider()` check is therefore false, and `_oauthProvider` stays empty
 * (client@2.0.0 `index.mjs:4977-4980`), so:
 *
 * - Construction does not perform discovery or DCR, and does not open a callback listener;
 * - On 401, only our `onUnauthorized()` is called and it automatically retries once; the SDK's `auth()` is not fully involved,
 *   and all refreshes are forced through our cross-process single lock.
 *
 * Never pass `OAuthClientProvider` to the runtime transport: it will be wrapped by `adaptOAuthProvider`,
 * 401 will go to the SDK's `handleOAuthUnauthorized()` → `auth()`, bypassing the refresh lock and immediately causing update problems.
 */
export function createMcpOAuthTokenProvider(input: CreateMcpOAuthTokenProviderInput): AuthProvider {
  const refreshInput = {
    credentialStore: input.credentialStore,
    ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    keyPrefix: input.keyPrefix,
    ...(input.logger ? { logger: input.logger } : {}),
    serverName: input.serverName,
    serverUrl: input.serverUrl,
    ...(input.config.scope ? { configuredScope: input.config.scope } : {}),
    ...(input.config.sendScopeOnRefresh === true ? { sendScopeOnRefresh: true } : {}),
    ...(input.config.clientId ? { staticClientId: input.config.clientId } : {}),
  };

  return {
    async token(): Promise<string | undefined> {
      const pair = await loadCredentialPair(input.credentialStore, input.keyPrefix);
      // When there is no token, return undefined: the request gets a 401, which is again handled uniformly by onUnauthorized.
      if (!pair?.tokens) return undefined;
      // A fresh discovery record naming another issuer than the sign-in was bound to: send nothing;
      // the 401 that follows goes through onUnauthorized, which refuses the refresh and asks for a new sign-in.
      const discovery = pair.issuer ? await loadDiscoveryRecord(input.credentialStore, input.keyPrefix) : undefined;
      if (discovery && !credentialIssuerAllows(pair.issuer, discoveredIssuer(discovery))) return undefined;
      if (!isCanonicalTokenNearExpiry(pair)) return pair.tokens.access_token;
      // Temporary update. With no refresh token, use the current value directly; on 401, do not fake an update.
      if (!pair.tokens.refresh_token) return pair.tokens.access_token;
      return await refreshMcpOAuthTokensUnderLock({ ...refreshInput, reactive: false });
    },

    async onUnauthorized(): Promise<void> {
      const pair = await loadCredentialPair(input.credentialStore, input.keyPrefix);
      if (!pair?.tokens?.refresh_token) {
        throw createInteractiveAuthorizationRequiredError({
          reason: pair?.tokens ? "no_refresh_token" : "no_credentials",
          serverName: input.serverName,
        });
      }
      // The contract is "return an available token the next time `token()` is called"; the returned value itself means the SDK result has already been updated; the result has been published
      // Canonical; the next `token()` call will read it again.
      await refreshMcpOAuthTokensUnderLock({ ...refreshInput, reactive: true });
    },
  };
}
