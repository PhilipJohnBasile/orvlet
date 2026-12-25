import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ApiKeyAccessConfig,
  PROVIDER_KEY_POOL_MAX_KEYS,
  PROVIDER_POOL_KEY_ID_PATTERN,
  ProviderApiConfig,
  ProviderConfig,
  ProviderConfigMap,
  type ApiKeyAccessConfigObject,
  type ProviderConfigLayerUpdate,
} from "@orvlet/provider";
import { mirrorActiveAccount, reconcileAccountsBeforeWrite } from "./provider-accounts.js";
import { ProviderCredentialStorageError, poolKeyHint } from "./provider-credential-base.js";

export { ProviderCredentialStorageError, poolKeyHint } from "./provider-credential-base.js";

export { removedAccountCredentialRefs } from "./provider-accounts.js";

/** Injected by the host; implementations must use OS-backed secret storage. */
export interface ProviderCredentialStore {
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export const PROVIDER_CREDENTIAL_REF_PREFIX = "provider:";

const providerCredentialPayloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    providerId: z.string().min(1),
    apiKey: z.string().min(1).optional(),
    headers: z.record(z.string().min(1), z.string()).optional(),
    // Additional keys of a credential pool (specs/credential-pools.md); Key 1 is `apiKey`.
    poolKeys: z
      .array(
        z
          .object({ id: z.string().regex(PROVIDER_POOL_KEY_ID_PATTERN), apiKey: z.string().min(1) })
          .strict(),
      )
      .max(PROVIDER_KEY_POOL_MAX_KEYS - 1)
      .optional(),
  })
  .strict();

export type ProviderCredentialPayload = Readonly<z.infer<typeof providerCredentialPayloadSchema>>;

export function isProviderCredentialReference(value: string): boolean {
  return /^provider:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}

/** Validate a selected request's secret and reject references copied from another provider. */
export function parseProviderCredentialPayload(
  raw: string,
  providerId: string,
): ProviderCredentialPayload {
  try {
    const value = providerCredentialPayloadSchema.parse(JSON.parse(raw));
    if (value.providerId !== providerId) throw new Error("Provider binding mismatch");
    return value;
  } catch {
    throw new ProviderCredentialStorageError(
      "The saved credential does not belong to this provider or is invalid. Save the provider credentials again.",
    );
  }
}

export function hasProviderCredentialInputs(update: ProviderConfigLayerUpdate): boolean {
  return update.providers
    .entries()
    .some(
      ([, config]) =>
        config.access?.apiKey !== undefined ||
        config.api?.headers !== undefined ||
        hasPoolKeyInputs(config.access?.keyPool),
    );
}

type ProviderKeyPoolObject = NonNullable<ApiKeyAccessConfigObject["keyPool"]>;

function hasPoolKeyInputs(pool: ApiKeyAccessConfigObject["keyPool"]): boolean {
  return Boolean(pool?.keys.some((key) => typeof key.apiKey === "string" && key.apiKey.length > 0));
}

/** A new opaque pool key id; never derived from the key (specs/credential-pools.md). */
export function createPoolKeyId(): string {
  return `k-${randomBytes(6).toString("hex")}`;
}

const credentialQueryNames = new Set([
  "apikey",
  "key",
  "token",
  "accesstoken",
  "auth",
  "authorization",
  "password",
  "secret",
  "sig",
  "signature",
]);

export function assertProviderEndpointsContainNoCredentials(
  update: ProviderConfigLayerUpdate,
): void {
  for (const [, config] of update.providers.entries()) {
    const endpoint = config.api?.baseUrl?.trim();
    if (!endpoint) continue;
    // Draft endpoints can be incomplete. Inspect their authority/query without requiring a valid URL.
    const authority = /^(?:[a-z][a-z\d+.-]*:)?\/\/([^/?#]*)/i.exec(endpoint)?.[1];
    const queryStart = endpoint.indexOf("?");
    const query = queryStart < 0 ? "" : endpoint.slice(queryStart + 1).split("#", 1)[0];
    let queryParams = new URLSearchParams(query);
    let hasUserInfo = authority?.includes("@") ?? false;
    try {
      const parsed = new URL(endpoint);
      hasUserInfo ||= Boolean(parsed.username || parsed.password);
      queryParams = parsed.searchParams;
    } catch {
      // Invalid drafts remain editable, but recognized credential fields cannot be persisted.
    }
    const hasSecretQuery = [...queryParams.keys()].some((name) =>
      credentialQueryNames.has(name.toLowerCase().replace(/[-_]/g, "")),
    );
    if (hasUserInfo || hasSecretQuery) {
      throw new ProviderCredentialStorageError(
        "Provider endpoint URLs cannot contain credentials. Remove the user information or authentication query fields and use an API key or custom headers instead. The existing provider file is unchanged.",
      );
    }
  }
}

/** Called under the provider-file lock, before its atomic replacement. */
export async function protectProviderCredentials(
  update: ProviderConfigLayerUpdate,
  store: ProviderCredentialStore | undefined,
  previous?: ProviderConfigLayerUpdate,
): Promise<ProviderConfigLayerUpdate> {
  const rules = [];
  // Keep write order explicit: a failed migration never publishes a partial provider file.
  for (const rule of update.providers.rules()) {
    const previousConfig = previous?.providers.get(rule.providerId);
    const inherited = inheritCredentialMetadata(rule.config, previousConfig);
    // Accounts are reconciled only against a previous file, never on a read-time migration
    // (specs/provider-account-switcher.md).
    const config = previous ? reconcileAccountsBeforeWrite(inherited, previousConfig) : inherited;
    // Null: known to have no pool. Undefined: no previous layer (a read-time migration).
    const previousPool = previous ? (previousConfig?.access?.keyPool ?? null) : undefined;
    const transientKey = config.access?.apiKey;
    rules.push({
      ...rule,
      config: mirrorActiveAccount(await protectConfig(config, rule.providerId, store, previousPool), transientKey),
    });
  }
  return { ...update, providers: new ProviderConfigMap(rules) };
}

function inheritCredentialMetadata(
  config: ProviderConfig,
  previous?: ProviderConfig,
): ProviderConfig {
  if (
    !previous?.access?.credentialRef ||
    config.access === null ||
    config.access?.credentialRef !== undefined
  )
    return config;
  return new ProviderConfig({
    ...config,
    access: new ApiKeyAccessConfig({
      credentialRef: previous.access.credentialRef,
      hasApiKey: previous.access.hasApiKey,
      ...(previous.access.keyPool === undefined ? {} : { keyPool: previous.access.keyPool }),
      ...(previous.access.accounts === undefined ? {} : { accounts: previous.access.accounts }),
      ...config.access?.toJSON(),
    }),
    ...(config.api !== null && previous.api?.headerNames
      ? {
          api: new ProviderApiConfig({
            headerNames: previous.api.headerNames,
            ...config.api?.toJSON(),
          }),
        }
      : {}),
  });
}

/** Pool ids differ from the stored pool's: a key was removed or the pool was created or dropped. */
function poolMembershipChanged(
  pool: ApiKeyAccessConfigObject["keyPool"],
  previousPool: ApiKeyAccessConfigObject["keyPool"],
): boolean {
  const ids = (value: ApiKeyAccessConfigObject["keyPool"]) =>
    (value?.keys ?? []).map((key) => key.id ?? "").join("\n");
  return ids(pool) !== ids(previousPool);
}

async function protectConfig(
  config: ProviderConfig,
  providerId: string,
  store: ProviderCredentialStore | undefined,
  previousPool?: ApiKeyAccessConfigObject["keyPool"],
): Promise<ProviderConfig> {
  const keyChanged = config.access?.apiKey !== undefined;
  const headersChanged = config.api?.headers !== undefined;
  const pool = config.access?.keyPool;
  const poolChanged =
    hasPoolKeyInputs(pool) || (previousPool !== undefined && poolMembershipChanged(pool, previousPool));
  if (!keyChanged && !headersChanged && !poolChanged) return config;
  if (config.access === null) {
    throw new ProviderCredentialStorageError(
      "Enable API key access before saving provider credentials.",
    );
  }

  const previousRef = config.access?.credentialRef;
  const keepsPoolKeys = Boolean(pool?.keys.some((key) => key.id && !key.apiKey));
  let previous: ProviderCredentialPayload | undefined;
  if (previousRef && !(keyChanged && headersChanged && !keepsPoolKeys)) {
    if (!store) throw new ProviderCredentialStorageError();
    let raw;
    try {
      raw = await store.load(previousRef);
    } catch {
      throw new ProviderCredentialStorageError();
    }
    if (raw === null) {
      throw new ProviderCredentialStorageError(
        "The saved provider credential is missing on this host. Restore the credential store or configure this provider again.",
      );
    }
    previous = parseProviderCredentialPayload(raw, providerId);
  }
  let apiKey = keyChanged ? config.access?.apiKey || undefined : previous?.apiKey;
  const headers = headersChanged ? (config.api?.headers ?? undefined) : previous?.headers;
  const headerNames = Object.keys(headers ?? {});
  const poolKeys = resolvePoolKeys(pool, previous);
  // Removing Key 1 promotes the next key, so a pool always starts with the provider's API key.
  if (!apiKey && poolKeys.length > 0) apiKey = poolKeys.shift()!.apiKey;
  // An empty key cannot take part in a pool: rotation could not tell it apart from no key.
  if (poolKeys.length > 0 && !apiKey?.trim()) {
    throw new ProviderCredentialStorageError("An empty API key cannot be part of this provider's keys. Enter Key 1 again.");
  }
  let credentialRef: string | undefined;

  if (apiKey || headerNames.length > 0) {
    if (!store) throw new ProviderCredentialStorageError();
    credentialRef = `${PROVIDER_CREDENTIAL_REF_PREFIX}${randomUUID()}`;
    const payload: ProviderCredentialPayload = {
      schemaVersion: 1,
      providerId,
      ...(apiKey ? { apiKey } : {}),
      ...(headerNames.length > 0 ? { headers } : {}),
      ...(apiKey && poolKeys.length > 0 ? { poolKeys } : {}),
    };
    const serialized = JSON.stringify(payload);
    try {
      await store.save(credentialRef, serialized);
      if ((await store.load(credentialRef)) !== serialized)
        throw new Error("Credential readback failed");
    } catch {
      throw new ProviderCredentialStorageError(
        "The provider credential could not be safely saved and read back. The previous provider configuration is unchanged.",
      );
    }
  }

  const {
    apiKey: _apiKey,
    credentialRef: _ref,
    hasApiKey: _hasKey,
    keyPool: _keyPool,
    ...access
  } = config.access?.toJSON() ?? { type: "api-key" as const };
  const { headers: _headers, headerNames: _names, ...api } = config.api?.toJSON() ?? {};
  const keyPool = apiKey && poolKeys.length > 0 ? poolMetadata(pool, apiKey, poolKeys) : null;
  return new ProviderConfig({
    ...config,
    access: new ApiKeyAccessConfig({
      ...access,
      credentialRef: credentialRef ?? null,
      hasApiKey: Boolean(apiKey),
      // Null clears a pool that no longer has additional keys from the personal overlay.
      ...(keyPool || pool || previousPool ? { keyPool } : {}),
    }),
    ...(config.api ? { api: new ProviderApiConfig({ ...api, headerNames }) } : {}),
  });
}

/**
 * The additional keys to store: new values get a fresh id (a replaced key is a new key), kept ids
 * take their value from the previous payload. A kept id without a stored value fails closed.
 */
function resolvePoolKeys(
  pool: ApiKeyAccessConfigObject["keyPool"],
  previous: ProviderCredentialPayload | undefined,
): Array<{ id: string; apiKey: string }> {
  if (!pool) return [];
  const stored = new Map((previous?.poolKeys ?? []).map((key) => [key.id, key.apiKey]));
  const keys: Array<{ id: string; apiKey: string }> = [];
  for (const key of pool.keys) {
    if (typeof key.apiKey === "string" && key.apiKey.trim()) {
      keys.push({ id: createPoolKeyId(), apiKey: key.apiKey.trim() });
      continue;
    }
    if (typeof key.apiKey === "string" && !key.id) {
      throw new ProviderCredentialStorageError("An empty API key cannot be added to this provider's keys.");
    }
    const value = key.id ? stored.get(key.id) : undefined;
    if (!value?.trim()) {
      throw new ProviderCredentialStorageError(
        "A saved API key of this provider is missing on this host. Add the key again.",
      );
    }
    keys.push({ id: key.id!, apiKey: value });
  }
  return keys;
}

function poolMetadata(
  pool: ApiKeyAccessConfigObject["keyPool"],
  apiKey: string,
  poolKeys: ReadonlyArray<{ id: string; apiKey: string }>,
): ProviderKeyPoolObject {
  const primaryHint = poolKeyHint(apiKey);
  return {
    strategy: pool?.strategy ?? "round-robin",
    ...(primaryHint ? { primaryHint } : {}),
    keys: poolKeys.map((key) => {
      const hint = poolKeyHint(key.apiKey);
      return { id: key.id, ...(hint ? { hint } : {}) };
    }),
  };
}
