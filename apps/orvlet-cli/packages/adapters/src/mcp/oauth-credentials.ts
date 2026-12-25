import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/client";
import type { SharedOrvletCredentialStore } from "../auth/shared-credentials.js";

export const MCP_OAUTH_CANONICAL_CREDENTIALS_KEY = "authorization_credentials";
const MCP_OAUTH_LEGACY_CLIENT_KEY = "client_information";
const MCP_OAUTH_LEGACY_TOKENS_KEY = "tokens";
export const MCP_OAUTH_CREDENTIALS_VERSION = 2;
export const MCP_OAUTH_SUPPORTED_CREDENTIAL_VERSIONS = new Set([1, MCP_OAUTH_CREDENTIALS_VERSION]);

/**
 * canonical credential pair.
 *
 * `generation`, `obtained_at`, `expires_at`, `issuer` All of**Adding new fields**, No bump version:
 * Add optional fields to the old reader Compatible with the Old (Old) reader to ignore the unknown fields, bump version It will not be upgraded
 * CLI/desktop Remove the new record when the unknown version is completely ignored and returned legacy The mirror is lost pair to guarantee.
 */
export interface McpOAuthCanonicalCredentials {
  client_information: OAuthClientInformationMixed;
  /** The absolute end point (epoch ms) derived from `expires_in` and `obtained_at`. */
  expires_at?: number;
  /**
   * A unique random id for each publication.
   *
   * It cannot reuse `published_by`: that is the transaction id derived from OAuth state, and multiple refreshes of the same thing do not change it,
   * so it cannot bear follower observation of changes and failure CAS responsibility; the random id simultaneously eliminates ABA.
   */
  generation?: string;
  /** The authorized server's issuer. For now, only this field remains; it does not participate in the credential's key control. */
  issuer?: string;
  /** The token time (epoch ms). `OAuthTokens` only has `expires_in`; without it, it cannot be carried across processes as a real end point. */
  obtained_at?: number;
  published_by: string;
  tokens: OAuthTokens;
  version: 1 | typeof MCP_OAUTH_CREDENTIALS_VERSION;
}

export interface CanonicalCredentialSnapshot {
  clientInformation: OAuthClientInformationMixed;
  expiresAt?: number;
  generation: string;
  issuer?: string;
  obtainedAt?: number;
  /** The original JSON, used for compare-and-delete. */
  raw: string;
  tokens: OAuthTokens;
}

export function mcpOAuthCredentialKey(keyPrefix: string, name: string): string {
  return `${keyPrefix}:${name}`;
}

function createCredentialGeneration(): string {
  return randomBytes(16).toString("hex");
}

/**
 * Period of Migration baseline: There is no old record `generation`, using canonical Stability of original content hash and replacement.
 * The content changes generation Changes are enough to support follower the decision whether to advance the generation.
 */
function resolveCredentialGeneration(canonical: McpOAuthCanonicalCredentials, raw: string): string {
  if (typeof canonical.generation === "string" && canonical.generation.length > 0) {
    return canonical.generation;
  }
  return `legacy-${createHash("sha256").update(raw).digest("hex").slice(0, 32)}`;
}

export function isCanonicalCredentials(value: unknown): value is McpOAuthCanonicalCredentials {
  if (
    !isRecord(value) ||
    typeof value.version !== "number" ||
    !MCP_OAUTH_SUPPORTED_CREDENTIAL_VERSIONS.has(value.version)
  ) {
    return false;
  }
  if (typeof value.published_by !== "string" || value.published_by.length === 0) return false;
  if (!isRecord(value.client_information) || !isRecord(value.tokens)) return false;
  return (
    typeof value.client_information.client_id === "string" &&
    typeof value.tokens.access_token === "string" &&
    typeof value.tokens.token_type === "string"
  );
}

/**
 * read-only canonical pair, not to do legacy compatible with the guidance.
 *
 * Phase 2 of baseline generation and Phase 1 of refresh Everything is needed canonical; legacy the mirror
 * Compatibility logic remains provider within .
 */
export async function loadCanonicalCredentials(
  credentialStore: SharedOrvletCredentialStore,
  keyPrefix: string,
): Promise<CanonicalCredentialSnapshot | undefined> {
  const key = mcpOAuthCredentialKey(keyPrefix, MCP_OAUTH_CANONICAL_CREDENTIALS_KEY);
  const raw = await credentialStore.load(key);
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isCanonicalCredentials(parsed)) return undefined;
  return {
    clientInformation: parsed.client_information,
    ...(parsed.expires_at === undefined ? {} : { expiresAt: parsed.expires_at }),
    generation: resolveCredentialGeneration(parsed, raw),
    ...(parsed.issuer === undefined ? {} : { issuer: parsed.issuer }),
    ...(parsed.obtained_at === undefined ? {} : { obtainedAt: parsed.obtained_at }),
    raw,
    tokens: parsed.tokens,
  };
}

interface PublishCanonicalCredentialsInput {
  clientInformation: OAuthClientInformationMixed;
  issuer?: string;
  obtainedAt?: number;
  publishedBy: string;
  tokens: OAuthTokens;
}

interface PublishedCanonicalCredentials {
  canonical: McpOAuthCanonicalCredentials;
  generation: string;
  legacyClientRaw: string;
  legacyTokensRaw: string;
  raw: string;
}

/**
 * Atomic Release canonical pair and legacy the mirror.
 *
 * client and refresh token must be from the same authorization, therefore three key Must share the documents store The same one
 * through the process read-modify-write One time in the critical zone; separate coverage will allow the last one to be written client and token from
 * Continuing maintenance within the compatible window legacy The mirror is not upgraded CLI/Desktop can still be read.
 */
export async function publishCanonicalCredentials(
  credentialStore: SharedOrvletCredentialStore,
  keyPrefix: string,
  input: PublishCanonicalCredentialsInput,
): Promise<PublishedCanonicalCredentials> {
  const obtainedAt = input.obtainedAt ?? Date.now();
  const expiresAt =
    typeof input.tokens.expires_in === "number" && Number.isFinite(input.tokens.expires_in)
      ? obtainedAt + input.tokens.expires_in * 1000
      : undefined;
  const generation = createCredentialGeneration();
  const canonical: McpOAuthCanonicalCredentials = {
    client_information: input.clientInformation,
    ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
    generation,
    ...(input.issuer === undefined ? {} : { issuer: input.issuer }),
    obtained_at: obtainedAt,
    published_by: input.publishedBy,
    tokens: input.tokens,
    version: MCP_OAUTH_CREDENTIALS_VERSION,
  };
  const raw = JSON.stringify(canonical);
  const legacyClientRaw = JSON.stringify(input.clientInformation);
  const legacyTokensRaw = JSON.stringify(input.tokens);
  await credentialStore.saveMany({
    [mcpOAuthCredentialKey(keyPrefix, MCP_OAUTH_CANONICAL_CREDENTIALS_KEY)]: raw,
    [mcpOAuthCredentialKey(keyPrefix, MCP_OAUTH_LEGACY_CLIENT_KEY)]: legacyClientRaw,
    [mcpOAuthCredentialKey(keyPrefix, MCP_OAUTH_LEGACY_TOKENS_KEY)]: legacyTokensRaw,
  });
  return { canonical, generation, legacyClientRaw, legacyTokensRaw, raw };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** access token The temporary safety remains. */
const MCP_OAUTH_EXPIRY_SKEW_MS = 30_000;

/**
 * Is it necessary to take token Updated before submitting the request.
 *
 * no `expires_at`(Old records or the server is not returned `expires_in`)It is considered temporary:`OAuthTokens` Not with access
 * Time, not able to calculate the real expiry point, it is better to get into the lock to try to update once, rather than to put one that may have expired token to send out.
 */
export function isCanonicalTokenNearExpiry(
  snapshot: Pick<CanonicalCredentialSnapshot, "expiresAt">,
  now = Date.now(),
  skewMs = MCP_OAUTH_EXPIRY_SKEW_MS,
): boolean {
  if (snapshot.expiresAt === undefined) return true;
  return now >= snapshot.expiresAt - skewMs;
}

type CanonicalInvalidationScope = "tokens" | "all";

/**
 * by canonical Improve the conditions.
 *
 * only canonical Current value is equal `expectedRaw` delete only then; another transaction has therefore already published a new pair This time
 * failure to give up, not to delete winner.`tokens` retain legacy client as a re-autorized seed;`all` used
 * `invalid_client`, client and token It must be abandoned.
 */
export async function invalidateCanonicalCredentials(
  credentialStore: SharedOrvletCredentialStore,
  keyPrefix: string,
  expectedRaw: string,
  scope: CanonicalInvalidationScope,
): Promise<boolean> {
  const canonicalKey = mcpOAuthCredentialKey(keyPrefix, MCP_OAUTH_CANONICAL_CREDENTIALS_KEY);
  const keysToDelete = [
    canonicalKey,
    mcpOAuthCredentialKey(keyPrefix, MCP_OAUTH_LEGACY_TOKENS_KEY),
  ];
  if (scope === "all") {
    keysToDelete.push(mcpOAuthCredentialKey(keyPrefix, MCP_OAUTH_LEGACY_CLIENT_KEY));
  }
  return await credentialStore.deleteManyIfValue(canonicalKey, expectedRaw, keysToDelete);
}

export interface CredentialPairSnapshot {
  clientInformation?: OAuthClientInformationMixed;
  expiresAt?: number;
  /** canonical Available for it generation; only legacy The time according to the content originated, can still be used to observe the change of generations. */
  generation?: string;
  issuer?: string;
  obtainedAt?: number;
  /** canonical The original JSON; only legacy Time for undefined (cannot do canonical CAS). */
  raw?: string;
  source: "canonical" | "legacy";
  tokens?: OAuthTokens;
}

/**
 * to read canonical and legacy The mirror image and generate a available according to the compatibility rule pair.
 */
export async function loadCredentialPair(
  credentialStore: SharedOrvletCredentialStore,
  keyPrefix: string,
): Promise<CredentialPairSnapshot | undefined> {
  const canonicalKey = mcpOAuthCredentialKey(keyPrefix, MCP_OAUTH_CANONICAL_CREDENTIALS_KEY);
  const legacyClientKey = mcpOAuthCredentialKey(keyPrefix, MCP_OAUTH_LEGACY_CLIENT_KEY);
  const legacyTokensKey = mcpOAuthCredentialKey(keyPrefix, MCP_OAUTH_LEGACY_TOKENS_KEY);
  const values = await credentialStore.loadMany([canonicalKey, legacyClientKey, legacyTokensKey]);
  return deriveCredentialPair({
    canonicalRaw: values[canonicalKey] ?? undefined,
    legacyClientRaw: values[legacyClientKey] ?? undefined,
    legacyTokensRaw: values[legacyTokensKey] ?? undefined,
  });
}

/**
 * Compatible with the window pair Functional Rules (Functional Rule, Not to Do) I/O).
 *
 * Extracted as a pure function so callers that already hold a snapshot
 * (for compare-and-delete or provider operations) can reuse the exact same rules
 * without re-reading backing files, avoiding diverging logic.
 *
 * Rules background: Compatible window CLI and desktop It may be different versions, the old process is only written legacy key, New Process Writing
 * canonical + The mirror. here the judgment is “in no generation Under the old form, legacy The change can be proven to be
 * The same authorization.”
 */
export function deriveCredentialPair(input: {
  canonicalRaw?: string;
  legacyClientRaw?: string;
  legacyTokensRaw?: string;
}): CredentialPairSnapshot | undefined {
  const canonicalParsed = parseJson<unknown>(input.canonicalRaw);
  const canonical =
    canonicalParsed !== undefined && isCanonicalCredentials(canonicalParsed)
      ? canonicalParsed
      : undefined;
  const legacyClient = parseJson<OAuthClientInformationMixed>(input.legacyClientRaw);
  const legacyTokens = parseJson<OAuthTokens>(input.legacyTokensRaw);

  if (canonical && input.canonicalRaw) {
    const canonicalSnapshot: CredentialPairSnapshot = {
      clientInformation: canonical.client_information,
      ...(canonical.expires_at === undefined ? {} : { expiresAt: canonical.expires_at }),
      generation: resolveCredentialGeneration(canonical, input.canonicalRaw),
      ...(canonical.issuer === undefined ? {} : { issuer: canonical.issuer }),
      ...(canonical.obtained_at === undefined ? {} : { obtainedAt: canonical.obtained_at }),
      raw: input.canonicalRaw,
      source: "canonical",
      tokens: canonical.tokens,
    };
    if (canonical.version === 1) {
      const canAdoptLegacyTokens =
        legacyTokens !== undefined &&
        (!legacyClient || isDeepStrictEqual(legacyClient, canonical.client_information));
      if (canAdoptLegacyTokens) {
        return {
          clientInformation: legacyClient ?? canonical.client_information,
          source: "legacy",
          tokens: legacyTokens,
        };
      }
      // v1 After publication will be deleted legacy Mirror image, therefore, without mirror image is normal; if applied it v2 of
      // Mirror failure rule, will be thrown still effective canonical token, All upgrading users are required to re-autorize.
      return canonicalSnapshot;
    }
    if (!legacyTokens) {
      // previous provider invalidate tokens It must be failed and cannot be canonical The Old Resurrection token.
      return { clientInformation: legacyClient, source: "legacy" };
    }
    if (isDeepStrictEqual(legacyTokens, canonical.tokens)) {
      return legacyClient ? canonicalSnapshot : { source: "legacy", tokens: legacyTokens };
    }
    if (legacyClient && isDeepStrictEqual(legacyClient, canonical.client_information)) {
      // client can be confirmed when not changed legacy token The same identity provider refresh The result.
      return { clientInformation: legacyClient, source: "legacy", tokens: legacyTokens };
    }
    // client and token Changed and no generation It is not possible to prove from the same thing: reservation client re-autorized by the
    // Never guessing the accredited asset.
    return { clientInformation: legacyClient, source: "legacy" };
  }

  if (!legacyClient && !legacyTokens) return undefined;
  return {
    clientInformation: legacyClient,
    source: "legacy",
    ...(legacyTokens ? { tokens: legacyTokens } : {}),
  };
}

function parseJson<T>(raw: string | undefined): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}
