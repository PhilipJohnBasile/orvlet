import { dirname, join } from "node:path";
import {
  discoverOAuthServerInfo,
  OAuthError,
  OAuthErrorCode,
  refreshAuthorization,
  selectResourceURL,
  type AuthorizationServerMetadata,
  type FetchLike,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/client";
import type { Logger } from "@orvlet/contracts";
import { isOrvletFileLockTimeoutError } from "@orvlet/shared";
import { withFileLock } from "@orvlet/shared/node";
import type { SharedOrvletCredentialStore } from "../auth/shared-credentials.js";
import {
  invalidateCanonicalCredentials,
  loadCredentialPair,
  publishCanonicalCredentials,
  type CredentialPairSnapshot,
} from "./oauth-credentials.js";
import {
  createInteractiveAuthorizationRequiredError,
  createTemporaryRefreshFailureError,
} from "./oauth-errors.js";
import { credentialIssuerAllows, discoveredIssuer } from "./oauth-issuer-binding.js";
import { sanitizeKeyPrefix } from "./oauth-lease.js";
import { loadDiscoveryRecord, saveDiscoveryRecord } from "./oauth-shared.js";

/**
 * Refresh budget is locked.
 *
 * The network budget must cover (one) discovery + one token, otherwise the loser of the wait
 * will have timed out by the time results are published. `withFileLock`'s value is only 8 seconds (privateFilePersistence.ts:9), not enough.
 */
const REFRESH_LOCK_MAX_WAIT_MS = 45_000;

interface RefreshMcpOAuthTokensInput {
  credentialStore: SharedOrvletCredentialStore;
  fetchFn?: FetchLike;
  keyPrefix: string;
  logger?: Logger;
  /**
   * reactive mode is triggered by a 401 from `onUnauthorized`.
   *
   * The key distinction when a network request fails: proactive (tentative) renewal may fail soft and return the current value because the token has not yet
   * been rejected by the resource server; reactive refresh must not — it was just rejected, and if returned again it would inevitably produce a second 401 and throw
   * `ClientHttpAuthentication`, and a temporary AS failure would be treated as requiring interactive authorization.
   */
  reactive: boolean;
  serverName: string;
  serverUrl: string;
  /** Configured OAuth scope fallback when `sendScopeOnRefresh` is enabled. */
  configuredScope?: string;
  /** Forward active `scope` on `grant_type=refresh_token` requests (SDK 2.4.0 `scopeForRefresh`). */
  sendScopeOnRefresh?: boolean;
  /** Statically configured clientId. When `invalid_client` occurs, interaction is not permitted. */
  staticClientId?: string;
}

interface ResolvedAsMetadata {
  authorizationServerUrl: string;
  issuer: string;
  metadata?: AuthorizationServerMetadata;
  resource?: URL;
}

/**
 * Upgrade within the single-flow process access token, Return to Available access token.
 *
 * concurrent-refresh issue: multiple CLI The process shares the same documentation,`withFileLock` Only covered by reading and not covered by the network
 * token exchange. access token The same processes and the same processes refresh token Updated and licensed servers
 * rotation reuse-detection, The whole token family It was revoked and eventually degraded into re-autorisation.
 */
export async function refreshMcpOAuthTokensUnderLock(
  input: RefreshMcpOAuthTokensInput,
): Promise<string> {
  const observedGeneration = (await loadCredentialPair(input.credentialStore, input.keyPrefix))
    ?.generation;
  const lockPath = resolveRefreshLockPath(input.credentialStore.filePath, input.keyPrefix);

  try {
    return await withFileLock(
      lockPath,
      async () => await refreshLocked(input, observedGeneration),
      {
        lockMaxWaitMs: REFRESH_LOCK_MAX_WAIT_MS,
      },
    );
  } catch (error) {
    if (!isOrvletFileLockTimeoutError(error)) throw error;
    // An update does not mean failure to update: the winner's result may already have been published. Read first; if the change is confirmed and a token exists, use it directly.
    const current = await loadCredentialPair(input.credentialStore, input.keyPrefix);
    if (current?.tokens && current.generation !== observedGeneration) {
      return current.tokens.access_token;
    }
    throw createTemporaryRefreshFailureError({ cause: error, serverName: input.serverName });
  }
}

async function refreshLocked(
  input: RefreshMcpOAuthTokensInput,
  observedGeneration: string | undefined,
): Promise<string> {
  const current = await loadCredentialPair(input.credentialStore, input.keyPrefix);

  // Merge: when the lock has already been updated by others, reuse it directly, avoiding a second request rotating the reuse-detection key.
  if (current?.tokens && current.generation !== observedGeneration) {
    return current.tokens.access_token;
  }
  if (!current?.tokens) {
    // generation changed but the winner left no token (for example, it received invalid_grant): this cannot be treated as "no evidence".
    // Silent return must be escalated to interactive authorization.
    throw createInteractiveAuthorizationRequiredError({
      reason: "no_credentials",
      serverName: input.serverName,
    });
  }
  const refreshToken = current.tokens.refresh_token;
  const clientInformation = current.clientInformation;
  if (!refreshToken || !clientInformation) {
    throw createInteractiveAuthorizationRequiredError({
      reason: "no_refresh_token",
      serverName: input.serverName,
    });
  }

  let resolved: ResolvedAsMetadata;
  try {
    resolved = await resolveAsMetadata(input, current);
  } catch (error) {
    // discovery failure must not be treated as grant failure.
    return failSoft(input, current, error);
  }

  // specs/mcp-oauth-issuer-binding.md: a refresh token goes only to the issuer it was issued by.
  if (!credentialIssuerAllows(current.issuer, resolved.issuer)) {
    input.logger?.warn("MCP OAuth refresh refused: authorization server issuer changed", {
      event: "mcp.oauth.refresh.issuer_changed",
      credentialKeyPrefix: input.keyPrefix,
      mcpServerName: input.serverName,
      status: "failed",
    });
    if (current.raw) {
      await invalidateCanonicalCredentials(input.credentialStore, input.keyPrefix, current.raw, "tokens");
    }
    throw createInteractiveAuthorizationRequiredError({
      reason: "issuer_changed",
      serverName: input.serverName,
    });
  }

  try {
    const refreshScope =
      input.sendScopeOnRefresh === true
        ? (current.tokens.scope?.trim() || input.configuredScope?.trim() || undefined)
        : undefined;
    const next = await refreshAuthorization(resolved.authorizationServerUrl, {
      clientInformation,
      refreshToken,
      ...(refreshScope ? { scope: refreshScope } : {}),
      ...(resolved.metadata ? { metadata: resolved.metadata } : {}),
      ...(resolved.resource ? { resource: resolved.resource } : {}),
      ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    });
    const published = await publishCanonicalCredentials(input.credentialStore, input.keyPrefix, {
      clientInformation,
      issuer: current.issuer ?? resolved.issuer,
      publishedBy: `refresh:${input.keyPrefix}`,
      tokens: next,
    });
    input.logger?.info("MCP OAuth access token refreshed", {
      event: "mcp.oauth.refresh.completed",
      credentialKeyPrefix: input.keyPrefix,
      mcpServerName: input.serverName,
      processId: process.pid,
      publishedGeneration: published.generation.slice(0, 12),
      reactive: input.reactive,
      refreshTokenRotated: next.refresh_token !== refreshToken,
      status: "completed",
    });
    return next.access_token;
  } catch (error) {
    return await handleRefreshFailure(input, current, error);
  }
}

async function handleRefreshFailure(
  input: RefreshMcpOAuthTokensInput,
  current: CredentialPairSnapshot,
  error: unknown,
): Promise<never | string> {
  const oauthErrorCode = error instanceof OAuthError ? error.code : undefined;
  input.logger?.warn("MCP OAuth access token refresh failed", {
    event: "mcp.oauth.refresh.failed",
    credentialKeyPrefix: input.keyPrefix,
    credentialSource: current.source,
    mcpServerName: input.serverName,
    oauthErrorCode,
    processId: process.pid,
    reactive: input.reactive,
    status: "failed",
  });

  if (oauthErrorCode === OAuthErrorCode.InvalidGrant) {
    // Uncertainty of validity: refresh token has been cancelled or expired. CAS Cleaned tokens, retain client As a re-autorized seed.
    if (current.raw) {
      await invalidateCanonicalCredentials(
        input.credentialStore,
        input.keyPrefix,
        current.raw,
        "tokens",
      );
    }
    throw createInteractiveAuthorizationRequiredError({
      cause: error,
      reason: "invalid_grant",
      serverName: input.serverName,
    });
  }

  if (
    oauthErrorCode === OAuthErrorCode.InvalidClient ||
    oauthErrorCode === OAuthErrorCode.UnauthorizedClient
  ) {
    if (input.staticClientId) {
      // static configuration client of invalid_client It is not permitted to interact: Phase 2 They will continue to use the same client,
      // Transfer permits will only form a cycle. report according to configuration errors.
      throw new Error(
        `MCP server ${input.serverName} OAuth client was rejected by the authorization server (invalid_client). ` +
          `The configured clientId is not usable; fix the MCP oauth configuration.`,
        { cause: error },
      );
    }
    if (current.raw) {
      await invalidateCanonicalCredentials(
        input.credentialStore,
        input.keyPrefix,
        current.raw,
        "all",
      );
    }
    throw createInteractiveAuthorizationRequiredError({
      cause: error,
      reason: "invalid_client",
      serverName: input.serverName,
    });
  }

  return failSoft(input, current, error);
}

/**
 * Uncertainty failure (network failure) 5xx, `server_error`).
 *
 * proactive Return to Current Value: token Not yet rejected, let the request continue, 401 The route reserves the final judgment right.
 * reactive It must be a temporary error: the current value has just been rejected, it must be returned again 401.
 */
function failSoft(
  input: RefreshMcpOAuthTokensInput,
  current: CredentialPairSnapshot,
  error: unknown,
): string {
  if (input.reactive || !current.tokens) {
    throw createTemporaryRefreshFailureError({ cause: error, serverName: input.serverName });
  }
  return current.tokens.access_token;
}

/**
 * Analysis of authorized server metadata and tested resource.
 *
 * discovery The record belt TTL and with Phase 2 to share;`resource` must be brought and brought refresh The request ( RFC 8707),
 * SDK own refresh We are going to pass it, we are going to turn around `auth()` Then it must be filled up by itself, otherwise the audience is bound to lose.
 */
async function resolveAsMetadata(
  input: Pick<
    RefreshMcpOAuthTokensInput,
    "credentialStore" | "fetchFn" | "keyPrefix" | "serverUrl"
  >,
  current: Pick<CredentialPairSnapshot, "issuer">,
): Promise<ResolvedAsMetadata> {
  const cached = await loadDiscoveryRecord(input.credentialStore, input.keyPrefix, (current.issuer ? { expectedIssuer: current.issuer } : {}));
  const discovered: OAuthDiscoveryState =
    cached ??
    (await discoverOAuthServerInfo(input.serverUrl, (input.fetchFn ? { fetchFn: input.fetchFn } : {})));
  if (!cached) {
    await saveDiscoveryRecord(input.credentialStore, input.keyPrefix, discovered);
  }

  const resource = await selectResourceURL(
    input.serverUrl,
    // selectResourceURL read-only provider of validateResourceURL; There is no here provider, You can send a empty shell.
    {} as never,
    discovered.resourceMetadata,
  );
  return {
    authorizationServerUrl: discovered.authorizationServerUrl,
    issuer: discoveredIssuer(discovered),
    ...(discovered.authorizationServerMetadata
      ? { metadata: discovered.authorizationServerMetadata }
      : {}),
    ...(resource ? { resource } : {}),
  };
}

/**
 * refresh Lock the file route.
 *
 * must be independent of credentials Document: the lock will be called `publishCanonicalCredentials`, The latter is right
 * credentials.json Lock; the same path will return to the dead lock. basename Only contains hash with the character ( Windows Name of document
 * It is not permitted to falsify).
 */
function resolveRefreshLockPath(credentialsFilePath: string, keyPrefix: string): string {
  return join(dirname(credentialsFilePath), `${sanitizeKeyPrefix(keyPrefix)}.refresh`);
}
