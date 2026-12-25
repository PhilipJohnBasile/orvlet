// Provider accounts in the credential write (specs/provider-account-switcher.md, "Write rules"):
// reconciling accounts before the credential write, mirroring the active account after it, and the
// records of removed accounts that the repository deletes after the file is committed.

import {
  ApiKeyAccessConfig,
  PROVIDER_ACCOUNTS_CONFLICT_MESSAGE,
  ProviderApiConfig,
  ProviderConfig,
  type ApiKeyAccessConfigObject,
  type ProviderConfigLayerUpdate,
} from "@orvlet/provider";
import { ProviderCredentialStorageError, poolKeyHint } from "./provider-credential-base.js";

type ProviderAccountsObject = NonNullable<ApiKeyAccessConfigObject["accounts"]>;
type ProviderAccountEntry = ProviderAccountsObject["entries"][number];

interface AccountCredentialFacts {
  credentialRef: string | null;
  hasApiKey: boolean;
  headerNames: readonly string[];
}

function topLevelCredential(config: ProviderConfig | undefined): AccountCredentialFacts {
  return {
    credentialRef: config?.access?.credentialRef ?? null,
    hasApiKey: config?.access?.hasApiKey ?? false,
    headerNames: config?.api?.headerNames ?? [],
  };
}

function entryCredential(entry: ProviderAccountEntry | undefined): AccountCredentialFacts {
  return {
    credentialRef: entry?.credentialRef ?? null,
    hasApiKey: entry?.hasApiKey ?? false,
    headerNames: entry?.headerNames ?? [],
  };
}

function withHint(hint: string | null | undefined): { hint?: string } {
  return hint ? { hint } : {};
}

/**
 * Steps 1–3 of specs/provider-account-switcher.md "Write rules": the outgoing account keeps the
 * previous credential, a switch takes the new active account's credential, and an added account
 * inherits no header of another account. Credential facts of existing accounts always come from
 * the previous file, never from the write.
 */
export function reconcileAccountsBeforeWrite(config: ProviderConfig, previous: ProviderConfig | undefined): ProviderConfig {
  const accounts = config.access?.accounts;
  if (!accounts || !config.access) return config;
  if ((config.access.keyPool?.keys.length ?? 0) > 0 || config.access.credentialSource) {
    throw new ProviderCredentialStorageError(PROVIDER_ACCOUNTS_CONFLICT_MESSAGE);
  }
  const previousAccounts = previous?.access?.accounts ?? undefined;
  const previousTop = topLevelCredential(previous);
  const previousEntries = new Map((previousAccounts?.entries ?? []).map((entry) => [entry.id, entry]));
  const entries: ProviderAccountEntry[] = accounts.entries.map((entry) => {
    const base = { id: entry.id, name: entry.name };
    const previousEntry = previousEntries.get(entry.id);
    if (previousAccounts && entry.id === previousAccounts.activeId) {
      return { ...base, ...previousTop, ...withHint(previousEntry?.hint) };
    }
    if (previousEntry) return { ...base, ...entryCredential(previousEntry), ...withHint(previousEntry.hint) };
    // Accounts are being created: the existing credential becomes the named non-active account.
    if (!previousAccounts && previous && entry.id !== accounts.activeId) return { ...base, ...previousTop };
    // A new account: its credential comes from this write.
    return base;
  });
  const switched = accounts.activeId !== previousAccounts?.activeId;
  const writesKey = config.access.apiKey !== undefined;
  const writesHeaders = config.api?.headers !== undefined;
  const nextAccounts = { activeId: accounts.activeId, entries };
  let access: ApiKeyAccessConfigObject = { ...config.access.toJSON(), accounts: nextAccounts };
  let api = config.api?.toJSON();
  const switchesToExisting = switched && previousEntries.has(accounts.activeId);
  if (switchesToExisting) {
    // The account's own credential; a key or headers in the same write edit that account only (the
    // credential write keeps the field the write does not set from this reference).
    const target = entryCredential(entries.find((entry) => entry.id === accounts.activeId));
    access = { ...access, credentialRef: target.credentialRef, hasApiKey: target.hasApiKey };
    api = { ...api, headerNames: [...target.headerNames] };
  } else if (switched) {
    // A new account starts with nothing; nothing is inherited from another account.
    if (!writesKey) access = { ...access, apiKey: null };
    if (!writesHeaders) api = { ...api, headers: {} };
  }
  return new ProviderConfig({
    ...config,
    access: new ApiKeyAccessConfig(access),
    ...(api ? { api: new ProviderApiConfig(api) } : {}),
  });
}

/** Step 4: the active account mirrors the provider's credential after the write. */
export function mirrorActiveAccount(config: ProviderConfig, transientKey: string | null | undefined): ProviderConfig {
  const accounts = config.access?.accounts;
  if (!accounts || !config.access) return config;
  const top = topLevelCredential(config);
  const entries = accounts.entries.map((entry) => {
    if (entry.id !== accounts.activeId) return entry;
    const hint = transientKey === undefined ? entry.hint : poolKeyHint(transientKey ?? undefined);
    const { hint: _hint, ...rest } = entry;
    return { ...rest, ...top, headerNames: [...top.headerNames], ...withHint(hint) };
  });
  return new ProviderConfig({
    ...config,
    access: new ApiKeyAccessConfig({ ...config.access.toJSON(), accounts: { activeId: accounts.activeId, entries } }),
  });
}

function referencedCredentials(layer: ProviderConfigLayerUpdate): Set<string> {
  const refs = new Set<string>();
  for (const [, config] of layer.providers.entries()) {
    if (config.access?.credentialRef) refs.add(config.access.credentialRef);
    for (const entry of config.access?.accounts?.entries ?? []) {
      if (entry.credentialRef) refs.add(entry.credentialRef);
    }
  }
  return refs;
}

/**
 * Credential records the previous file referenced — providers' primary references and account
 * entries — that the committed file no longer references (specs/provider-account-switcher.md,
 * "Removal"; specs/provider-credentials.md, write ordering). The repository deletes them after
 * the provider file is committed.
 */
export function removedAccountCredentialRefs(
  previous: ProviderConfigLayerUpdate | undefined,
  committed: ProviderConfigLayerUpdate,
): string[] {
  if (!previous) return [];
  const kept = referencedCredentials(committed);
  const removed = new Set<string>();
  for (const [, config] of previous.providers.entries()) {
    // The primary reference is swept too: an explicit Remove key or a replacement must not
    // leave the previous secret behind once the new file has committed.
    if (config.access?.credentialRef && !kept.has(config.access.credentialRef)) {
      removed.add(config.access.credentialRef);
    }
    for (const entry of config.access?.accounts?.entries ?? []) {
      if (entry.credentialRef && !kept.has(entry.credentialRef)) removed.add(entry.credentialRef);
    }
  }
  return [...removed];
}
