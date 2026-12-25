/**
 * Credential pool state (specs/credential-pools.md): which key of a provider's pool the next model
 * request attempt uses, cooldowns after rate limits and keys found invalid. The Host that resolves
 * request credentials is the single owner; the state is memory only and holds key ids and times,
 * never key values.
 */
import type { ProviderKeyPoolStrategy } from "@orvlet/provider";

/** Key 1 of a pool is the provider's API key; it has this id in pool state and status. */
export const PRIMARY_POOL_KEY_ID = "primary";

export const POOL_COOLDOWN_DEFAULT_MS = 60_000;
export const POOL_COOLDOWN_MIN_MS = 1_000;
export const POOL_COOLDOWN_MAX_MS = 60 * 60 * 1_000;

export type CredentialPoolOutcome = "rate_limited" | "invalid";

export interface CredentialPoolKeyStatus {
  readonly keyId: string;
  readonly state: "ready" | "cooling" | "invalid";
  /** Epoch milliseconds; set while cooling down. */
  readonly cooldownUntil?: number;
  /** Epoch milliseconds of the last selection. */
  readonly lastUsedAt?: number;
}

export interface CredentialPoolSelection {
  readonly keyId: string;
  /** False when every key is cooling down or invalid and this one is the least bad choice. */
  readonly available: boolean;
}

interface KeyState {
  cooldownUntil?: number;
  invalid?: boolean;
  lastUsedAt?: number;
}

interface ProviderPoolState {
  readonly keys: Map<string, KeyState>;
  lastKeyId?: string;
}

export interface CredentialPoolState {
  /** Chooses the key for the next attempt and records it as used. `keyIds` is the pool order. */
  select(
    providerId: string,
    keyIds: readonly string[],
    strategy: ProviderKeyPoolStrategy,
    options?: {
      /** False for a rotation request, whose caller discards a key that is not available. */
      recordUnavailable?: boolean;
    },
  ): CredentialPoolSelection;
  /** Applies an attempt's outcome; ids outside the provider's current pool are ignored. */
  report(
    providerId: string,
    keyIds: readonly string[],
    outcome: { keyId: string; outcome: CredentialPoolOutcome; retryAfterMs?: number },
  ): void;
  status(providerId: string, keyIds: readonly string[]): CredentialPoolKeyStatus[];
  /**
   * Drops one key's cooldown, invalid mark and last use. Key 1 keeps the id "primary" when its value
   * is replaced (or when the next key is promoted), so a save that changes the provider's API key
   * forgets it: a replaced key is a new key (specs/credential-pools.md, "Selection").
   */
  forget(providerId: string, keyId: string): void;
}

/** Cooldown after a rate limit: the server's Retry-After within 1 s – 1 h, else 60 s. */
export function resolvePoolCooldownMs(retryAfterMs: number | undefined): number {
  if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs)) return POOL_COOLDOWN_DEFAULT_MS;
  return Math.min(POOL_COOLDOWN_MAX_MS, Math.max(POOL_COOLDOWN_MIN_MS, Math.round(retryAfterMs)));
}

export function createCredentialPoolState(now: () => number = Date.now): CredentialPoolState {
  const providers = new Map<string, ProviderPoolState>();

  const providerState = (providerId: string, keyIds: readonly string[]): ProviderPoolState => {
    let state = providers.get(providerId);
    if (!state) {
      state = { keys: new Map() };
      providers.set(providerId, state);
    }
    // Removed or replaced keys (a replaced key has a new id) drop their state.
    for (const id of state.keys.keys()) {
      if (!keyIds.includes(id)) state.keys.delete(id);
    }
    if (state.lastKeyId !== undefined && !keyIds.includes(state.lastKeyId)) state.lastKeyId = undefined;
    return state;
  };

  const keyState = (state: ProviderPoolState, keyId: string): KeyState => {
    let entry = state.keys.get(keyId);
    if (!entry) {
      entry = {};
      state.keys.set(keyId, entry);
    }
    return entry;
  };

  const isAvailable = (entry: KeyState | undefined, at: number): boolean =>
    !entry?.invalid && (entry?.cooldownUntil === undefined || entry.cooldownUntil <= at);

  return {
    select(providerId, keyIds, strategy, options) {
      if (keyIds.length === 0) throw new Error("A credential pool needs at least one key.");
      const at = now();
      const state = providerState(providerId, keyIds);
      const available = keyIds.filter((id) => isAvailable(state.keys.get(id), at));
      let chosen: string | undefined;
      if (available.length > 0) {
        if (strategy === "fill-first" || state.lastKeyId === undefined) {
          chosen = available[0];
        } else {
          const lastIndex = keyIds.indexOf(state.lastKeyId);
          chosen =
            keyIds.slice(lastIndex + 1).find((id) => available.includes(id)) ?? available[0];
        }
      } else {
        // Nothing is usable: the key whose cooldown ends first, invalid keys last.
        const cooling = keyIds
          .filter((id) => !state.keys.get(id)?.invalid)
          .sort(
            (left, right) =>
              (state.keys.get(left)?.cooldownUntil ?? 0) - (state.keys.get(right)?.cooldownUntil ?? 0),
          );
        chosen = cooling[0] ?? keyIds[0];
      }
      const selected = chosen!;
      if (available.length > 0 || options?.recordUnavailable !== false) {
        keyState(state, selected).lastUsedAt = at;
        state.lastKeyId = selected;
      }
      return { keyId: selected, available: available.length > 0 };
    },
    report(providerId, keyIds, outcome) {
      if (!keyIds.includes(outcome.keyId)) return;
      const entry = keyState(providerState(providerId, keyIds), outcome.keyId);
      if (outcome.outcome === "invalid") {
        entry.invalid = true;
        return;
      }
      entry.cooldownUntil = now() + resolvePoolCooldownMs(outcome.retryAfterMs);
    },
    forget(providerId, keyId) {
      const state = providers.get(providerId);
      if (!state) return;
      state.keys.delete(keyId);
      if (state.lastKeyId === keyId) state.lastKeyId = undefined;
    },
    status(providerId, keyIds) {
      const at = now();
      const state = providerState(providerId, keyIds);
      return keyIds.map((keyId) => {
        const entry = state.keys.get(keyId);
        const cooling = entry?.cooldownUntil !== undefined && entry.cooldownUntil > at;
        return {
          keyId,
          state: entry?.invalid ? "invalid" : cooling ? "cooling" : "ready",
          ...(cooling && !entry?.invalid ? { cooldownUntil: entry!.cooldownUntil } : {}),
          ...(entry?.lastUsedAt === undefined ? {} : { lastUsedAt: entry.lastUsedAt }),
        };
      });
    },
  };
}

/** The pool's key ids in order (Key 1 first), or undefined when the provider has no pool. */
export function poolKeyIds(
  keyPool: { readonly keys: ReadonlyArray<{ readonly id?: string }> } | null | undefined,
): string[] | undefined {
  const ids = (keyPool?.keys ?? []).flatMap((key) => (key.id ? [key.id] : []));
  return ids.length > 0 ? [PRIMARY_POOL_KEY_ID, ...ids] : undefined;
}

/** What Settings shows for a provider's pool: ids, hints, states and times, never key values. */
export interface CredentialPoolStatusView {
  readonly providerId: string;
  readonly strategy: ProviderKeyPoolStrategy;
  readonly keys: ReadonlyArray<CredentialPoolKeyStatus & { readonly hint?: string }>;
}

export function buildCredentialPoolStatusView(
  providerId: string,
  keyPool:
    | {
        readonly strategy: ProviderKeyPoolStrategy;
        readonly primaryHint?: string | null;
        readonly keys: ReadonlyArray<{ readonly id?: string; readonly hint?: string | null }>;
      }
    | null
    | undefined,
  state: CredentialPoolState,
): CredentialPoolStatusView | null {
  const keyIds = poolKeyIds(keyPool);
  if (!keyPool || !keyIds) return null;
  const hints = new Map<string, string>();
  if (keyPool.primaryHint) hints.set(PRIMARY_POOL_KEY_ID, keyPool.primaryHint);
  for (const key of keyPool.keys) if (key.id && key.hint) hints.set(key.id, key.hint);
  return {
    providerId,
    strategy: keyPool.strategy,
    keys: state.status(providerId, keyIds).map((status) => {
      const hint = hints.get(status.keyId);
      return { ...status, ...(hint ? { hint } : {}) };
    }),
  };
}
