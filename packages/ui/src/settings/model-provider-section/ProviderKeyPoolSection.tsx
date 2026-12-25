/**
 * The provider card's API keys group (specs/credential-pools.md): additional keys of the same
 * provider, their masked hints, status and last use, and the rotation strategy. Key values are sent
 * once when added and are never shown again; status comes from the Host and holds ids and times only.
 */
import { useCallback, useEffect, useState, type KeyboardEvent } from "react";
import type { ProviderConfigObject, ProviderKeyPoolStrategy } from "@orvlet/provider";
import type { CredentialPoolStatusView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { TECHNICAL_INPUT_ATTRIBUTES } from "@/lib/technicalInputAttributes.js";
import type { ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";

type ProviderAccessObject = NonNullable<ProviderConfigObject["access"]>;
export type ProviderKeyPoolObject = NonNullable<ProviderAccessObject["keyPool"]>;
export type ProviderAccessPatch = {
  keyPool?: ProviderKeyPoolObject | null;
  /** Helper, AWS or Google ADC source (specs/cloud-provider-credentials.md); null removes it. */
  credentialSource?: ProviderAccessObject["credentialSource"];
  /** A transient key value (stored AWS keys); moved to the credential store on save. */
  apiKey?: string | null;
  /** Other local providers serving the same models (specs/ollama-endpoint-pools.md); null removes the pool. */
  endpointPool?: ProviderAccessObject["endpointPool"];
};

const MAX_POOL_KEYS = 16;

/** Applies an access patch to both the effective view and the personal overlay that is saved. */
export function withProviderAccessPatch(
  provider: ProviderSettingsFormProvider,
  patch: ProviderAccessPatch,
): ProviderSettingsFormProvider {
  const type = provider.config.access?.type ?? "api-key";
  return {
    ...provider,
    config: { ...provider.config, access: { ...provider.config.access, type, ...patch } },
    personalConfig: {
      ...provider.personalConfig,
      access: { ...provider.personalConfig.access, type, ...patch },
    },
  };
}

/** The pool after adding a key: kept keys by id, the new value last. */
export function keyPoolWithAddedKey(
  pool: ProviderKeyPoolObject | null | undefined,
  apiKey: string,
): ProviderKeyPoolObject {
  return {
    strategy: pool?.strategy ?? "round-robin",
    keys: [...keptKeys(pool), { apiKey }],
  };
}

/** The pool after removing a key, or null when no additional key is left. */
export function keyPoolWithoutKey(
  pool: ProviderKeyPoolObject | null | undefined,
  keyId: string,
): ProviderKeyPoolObject | null {
  const keys = keptKeys(pool).filter((key) => key.id !== keyId);
  return keys.length > 0 ? { strategy: pool?.strategy ?? "round-robin", keys } : null;
}

function keptKeys(pool: ProviderKeyPoolObject | null | undefined): Array<{ id: string }> {
  return (pool?.keys ?? []).flatMap((key) => (key.id ? [{ id: key.id }] : []));
}

/** "Ready", "Cooling down until 14:05" or the invalid notice. */
export function describePoolKeyState(
  status: CredentialPoolStatusView["keys"][number] | undefined,
  formatTime: (epochMs: number) => string,
): string {
  if (!status || status.state === "ready") return "Ready";
  if (status.state === "invalid") return "Invalid — replace or remove this key";
  return status.cooldownUntil === undefined
    ? "Cooling down"
    : `Cooling down until ${formatTime(status.cooldownUntil)}`;
}

function formatClockTime(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

export function ProviderKeyPoolSection({
  provider,
  readOnly,
  onSaveAccessPatch,
}: {
  provider: ProviderSettingsFormProvider;
  readOnly?: boolean;
  onSaveAccessPatch: (patch: ProviderAccessPatch) => Promise<void>;
}) {
  const { providerSettingsService } = useServices();
  const pool = provider.config.access?.keyPool ?? null;
  const [status, setStatus] = useState<CredentialPoolStatusView | null>(null);
  const [newKey, setNewKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const poolSignature = JSON.stringify(pool);

  const refresh = useCallback(async () => {
    try {
      setStatus(await providerSettingsService.getCredentialPoolStatus(provider.providerId));
    } catch (cause) {
      logger.warn("[ProviderKeyPoolSection] Could not read the key status", {
        providerId: provider.providerId,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }, [provider.providerId, providerSettingsService]);

  useEffect(() => {
    void refresh();
    // The saved pool changes after every add, remove and strategy change.
  }, [refresh, poolSignature]);

  const save = useCallback(
    async (patch: ProviderAccessPatch, done?: () => void) => {
      setBusy(true);
      setError(null);
      try {
        await onSaveAccessPatch(patch);
        done?.();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The API keys were not saved.");
      } finally {
        setBusy(false);
      }
    },
    [onSaveAccessPatch],
  );

  const addKey = () => {
    const value = newKey.trim();
    if (!value) {
      setError("Enter an API key.");
      return;
    }
    void save({ keyPool: keyPoolWithAddedKey(pool, value) }, () => setNewKey(""));
  };

  const statusById = new Map((status?.keys ?? []).map((key) => [key.keyId, key]));
  const rows = [
    { keyId: "primary", label: "Key 1", hint: pool?.primaryHint ?? undefined },
    ...(pool?.keys ?? []).flatMap((key, index) =>
      key.id ? [{ keyId: key.id, label: `Key ${index + 2}`, hint: key.hint ?? undefined }] : [],
    ),
  ];
  const keyCount = rows.length;

  return (
    <div data-testid="model-provider-key-pool">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="block text-ui-base text-foreground-subtle">API keys</span>
        {keyCount > 1 ? (
          <Button type="button" variant="ghost" size="sm" aria-label="Refresh key status" onClick={() => void refresh()}>
            Refresh
          </Button>
        ) : null}
      </div>
      <p className="text-ui-caption text-foreground-subtle">
        Orvlet switches to another key of this provider when one is rate limited or out of quota.
        It never switches to another provider or model; use Fallback models on a model for that.
      </p>
      {keyCount > 1 ? (
        <ul className="mt-2 space-y-1" aria-label="API keys of this provider">
          {rows.map((row) => {
            const keyStatus = statusById.get(row.keyId);
            return (
              <li
                key={row.keyId}
                data-testid={`model-provider-pool-key-${row.keyId}`}
                className="flex items-center justify-between gap-2 border-t border-border px-1 py-2"
              >
                <span className="flex min-w-0 flex-col">
                  <span className="text-ui-base text-foreground">
                    {row.label} <span className="font-mono text-foreground-subtle">••••{row.hint?.slice(1) ?? ""}</span>
                  </span>
                  <span
                    className={
                      keyStatus?.state === "invalid"
                        ? "text-ui-caption text-destructive"
                        : keyStatus?.state === "cooling"
                          ? "text-ui-caption text-warning"
                          : "text-ui-caption text-foreground-subtle"
                    }
                  >
                    {describePoolKeyState(keyStatus, formatClockTime)} ·{" "}
                    {keyStatus?.lastUsedAt === undefined
                      ? "Not used yet"
                      : `Last used ${formatClockTime(keyStatus.lastUsedAt)}`}
                  </span>
                </span>
                {row.keyId !== "primary" && !readOnly ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    aria-label={`Remove ${row.label}`}
                    onClick={() => void save({ keyPool: keyPoolWithoutKey(pool, row.keyId) })}
                  >
                    Remove
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {keyCount > 1 ? (
        <div className="mt-2">
          <label
            htmlFor={`provider-key-pool-strategy-${provider.providerId}`}
            className="mb-1 block text-ui-base text-foreground-subtle"
          >
            When a key is rate limited
          </label>
          <Select
            value={pool?.strategy ?? "round-robin"}
            disabled={readOnly || busy}
            onValueChange={(value) => {
              if (!pool || value === pool.strategy) return;
              void save({
                keyPool: { ...pool, strategy: value as ProviderKeyPoolStrategy, keys: keptKeys(pool) },
              });
            }}
          >
            <SelectTrigger
              id={`provider-key-pool-strategy-${provider.providerId}`}
              data-testid="model-provider-key-pool-strategy"
              className="h-9 max-w-80"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="round-robin">Use the next key (round robin)</SelectItem>
              <SelectItem value="fill-first">Use keys in order (fill first)</SelectItem>
            </SelectContent>
          </Select>
        </div>
      ) : null}
      {!readOnly && keyCount < MAX_POOL_KEYS ? (
        <div className="mt-2 flex items-center gap-2">
          <Input
            {...TECHNICAL_INPUT_ATTRIBUTES}
            type="password"
            size="lg"
            className="h-9"
            aria-label="Add another key"
            placeholder="Add another key"
            data-testid="model-provider-key-pool-input"
            value={newKey}
            disabled={busy}
            onChange={(event) => setNewKey(event.target.value)}
            onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
              if (event.key === "Enter") addKey();
            }}
          />
          <Button
            type="button"
            size="sm"
            disabled={busy || !newKey.trim()}
            data-testid="model-provider-key-pool-add"
            onClick={addKey}
          >
            Add key
          </Button>
        </div>
      ) : null}
      {error ? <p className="mt-1 text-ui-caption text-destructive" role="alert">{error}</p> : null}
    </div>
  );
}
