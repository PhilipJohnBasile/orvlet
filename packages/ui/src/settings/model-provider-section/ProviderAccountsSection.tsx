/**
 * The provider card's Accounts group (specs/provider-account-switcher.md): named accounts of the
 * same provider, each with its own saved key and headers, and switching the active one. Key and
 * header values are sent once when an account is added and are never shown again; the repository
 * moves the credential references when the active account changes.
 */
import { useCallback, useState } from "react";
import type { ProviderConfigObject } from "@orvlet/provider";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { ProviderAccountQuotaPolicy } from "@/settings/model-provider-section/ProviderAccountQuotaPolicy.js";
import { TECHNICAL_INPUT_ATTRIBUTES } from "@/lib/technicalInputAttributes.js";
import type { ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";

type ProviderAccessObject = NonNullable<ProviderConfigObject["access"]>;
export type ProviderAccountsObject = NonNullable<ProviderAccessObject["accounts"]>;
type ProviderAccountEntry = ProviderAccountsObject["entries"][number];

export interface ProviderAccountsPatch {
  access: { accounts: ProviderAccountsObject; apiKey?: string };
  api?: { headers: Record<string, string> };
}

export const MAX_PROVIDER_ACCOUNTS = 16;
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const MAX_ACCOUNT_HEADERS = 16;

/** A new opaque account id (`a-` and 12 hexadecimal characters); never derived from a key. */
export function createProviderAccountId(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return `a-${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Applies an accounts patch to both the effective view and the personal overlay that is saved. */
export function withProviderAccountsPatch(
  provider: ProviderSettingsFormProvider,
  patch: ProviderAccountsPatch,
): ProviderSettingsFormProvider {
  const type = provider.config.access?.type ?? "api-key";
  const api = patch.api;
  return {
    ...provider,
    config: {
      ...provider.config,
      access: { ...provider.config.access, type, ...patch.access },
      ...(api ? { api: { ...provider.config.api, ...api } } : {}),
    },
    personalConfig: {
      ...provider.personalConfig,
      access: { ...provider.personalConfig.access, type, ...patch.access },
      ...(api ? { api: { ...provider.personalConfig.api, ...api } } : {}),
    },
  };
}

/** `Name: value` lines to a header map; empty text is no headers. */
export function parseAccountHeaderLines(
  text: string,
): { ok: true; headers: Record<string, string> } | { ok: false; error: string } {
  const headers: Record<string, string> = {};
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > MAX_ACCOUNT_HEADERS) {
    return { ok: false, error: `Enter at most ${MAX_ACCOUNT_HEADERS} headers.` };
  }
  for (const line of lines) {
    const colon = line.indexOf(":");
    const name = colon < 0 ? "" : line.slice(0, colon).trim();
    const value = colon < 0 ? "" : line.slice(colon + 1).trim();
    if (!name || !value || !HEADER_NAME_PATTERN.test(name)) {
      return { ok: false, error: `Write each header as "Name: value" (line "${line.slice(0, 40)}").` };
    }
    if (Object.keys(headers).some((existing) => existing.toLowerCase() === name.toLowerCase())) {
      return { ok: false, error: `The header ${name} is listed twice.` };
    }
    headers[name] = value;
  }
  return { ok: true, headers };
}

/**
 * The accounts after adding one that becomes active. Without accounts yet, the provider's current
 * credential becomes the account named `currentName`.
 */
export function accountsAfterAdd(
  accounts: ProviderAccountsObject | null | undefined,
  input: { name: string; currentName?: string; newId: string; currentId?: string },
): ProviderAccountsObject {
  const kept: ProviderAccountEntry[] = accounts
    ? accounts.entries.map((entry) => ({ ...entry }))
    : [{ id: input.currentId ?? createProviderAccountId(), name: input.currentName?.trim() || "Default" }];
  return { activeId: input.newId, entries: [...kept, { id: input.newId, name: input.name.trim() }] };
}

export function accountsAfterUse(accounts: ProviderAccountsObject, accountId: string): ProviderAccountsObject {
  return { ...accounts, entries: accounts.entries.map((entry) => ({ ...entry })), activeId: accountId };
}

export function accountsAfterRename(
  accounts: ProviderAccountsObject,
  accountId: string,
  name: string,
): ProviderAccountsObject {
  return {
    ...accounts,
    entries: accounts.entries.map((entry) => (entry.id === accountId ? { ...entry, name: name.trim() } : { ...entry })),
  };
}

/** Removes an inactive account; the active account cannot be removed. */
export function accountsAfterRemove(accounts: ProviderAccountsObject, accountId: string): ProviderAccountsObject {
  if (accountId === accounts.activeId) throw new Error("The active account cannot be removed. Use another account first.");
  return { ...accounts, entries: accounts.entries.filter((entry) => entry.id !== accountId) };
}

function nameError(name: string, accounts: ProviderAccountsObject | null | undefined, exceptId?: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Enter a name for the account.";
  if (trimmed.length > 64) return "Use at most 64 characters for the name.";
  const taken = accounts?.entries.some(
    (entry) => entry.id !== exceptId && entry.name.trim().toLowerCase() === trimmed.toLowerCase(),
  );
  return taken ? "Another account of this provider already has this name." : null;
}

export function ProviderAccountsSection({
  provider,
  providerName,
  readOnly,
  onSaveAccountsPatch,
}: {
  provider: ProviderSettingsFormProvider;
  providerName: string;
  readOnly?: boolean;
  onSaveAccountsPatch: (patch: ProviderAccountsPatch) => Promise<void>;
}) {
  const accounts = provider.config.access?.accounts ?? null;
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [currentName, setCurrentName] = useState("Default");
  const [apiKey, setApiKey] = useState("");
  const [headerText, setHeaderText] = useState("");
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = useCallback(
    async (patch: ProviderAccountsPatch, done?: () => void) => {
      setBusy(true);
      setError(null);
      try {
        await onSaveAccountsPatch(patch);
        done?.();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The accounts were not saved.");
      } finally {
        setBusy(false);
      }
    },
    [onSaveAccountsPatch],
  );

  const resetForm = () => {
    setAdding(false);
    setName("");
    setCurrentName("Default");
    setApiKey("");
    setHeaderText("");
  };

  const addAccount = () => {
    let problem = nameError(name, accounts);
    if (!problem && !accounts) {
      problem =
        nameError(currentName, null) ??
        (currentName.trim().toLowerCase() === name.trim().toLowerCase()
          ? "Give the new account a different name from the current one."
          : null);
    }
    if (!problem && !apiKey.trim()) problem = "Enter the API key of the new account.";
    if (problem) {
      setError(problem);
      return;
    }
    const parsed = parseAccountHeaderLines(headerText);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    const next = accountsAfterAdd(accounts, { name, currentName, newId: createProviderAccountId() });
    void save({ access: { accounts: next, apiKey: apiKey.trim() }, api: { headers: parsed.headers } }, () => {
      resetForm();
      toast(`Now using ${name.trim()} for ${providerName}.`);
    });
  };

  const entries = accounts?.entries ?? [];
  const canAdd = !readOnly && entries.length < MAX_PROVIDER_ACCOUNTS;

  return (
    <div data-testid="model-provider-accounts">
      <span className="mb-1 block text-ui-base text-foreground-subtle">Accounts</span>
      <p className="text-ui-caption text-foreground-subtle">
        Each account has its own API key and headers. Orvlet sends requests with the active account;
        switching affects every task that uses this provider, except tasks that chose their own
        account in the composer.
      </p>
      <ProviderAccountQuotaPolicy visible={entries.length >= 2} readOnly={readOnly === true} />
      {accounts ? (
        <ul className="mt-2 space-y-1" aria-label={`Accounts of ${providerName}`}>
          {entries.map((entry) => {
            const active = entry.id === accounts.activeId;
            const isRenaming = renaming?.id === entry.id;
            return (
              <li
                key={entry.id}
                data-testid={`model-provider-account-${entry.id}`}
                className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-1 py-2"
              >
                {isRenaming ? (
                  <Input
                    size="lg"
                    className="h-8 max-w-64"
                    aria-label="Account name"
                    value={renaming.name}
                    disabled={busy}
                    onChange={(event) => setRenaming({ id: entry.id, name: event.target.value })}
                  />
                ) : (
                  <span className="min-w-0 text-ui-base text-foreground">
                    {entry.name}{" "}
                    <span className="font-mono text-foreground-subtle">••••{entry.hint?.slice(1) ?? ""}</span>
                    {active ? <span className="ml-2 text-ui-caption text-foreground-subtle">Active</span> : null}
                  </span>
                )}
                {readOnly ? null : (
                  <span className="flex items-center gap-1">
                    {isRenaming ? (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          disabled={busy}
                          onClick={() => {
                            const problem = nameError(renaming.name, accounts, entry.id);
                            if (problem) {
                              setError(problem);
                              return;
                            }
                            void save({ access: { accounts: accountsAfterRename(accounts, entry.id, renaming.name) } }, () =>
                              setRenaming(null),
                            );
                          }}
                        >
                          Save
                        </Button>
                        <Button type="button" variant="ghost" size="sm" onClick={() => setRenaming(null)}>
                          Cancel
                        </Button>
                      </>
                    ) : confirmRemove === entry.id ? (
                      <>
                        <span className="text-ui-caption text-foreground-subtle">
                          Remove {entry.name}? Its key is deleted from the credential store.
                        </span>
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          disabled={busy}
                          onClick={() =>
                            void save({ access: { accounts: accountsAfterRemove(accounts, entry.id) } }, () =>
                              setConfirmRemove(null),
                            )
                          }
                        >
                          Remove
                        </Button>
                        <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmRemove(null)}>
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <>
                        {active ? null : (
                          <Button
                            type="button"
                            size="sm"
                            disabled={busy}
                            data-testid={`model-provider-account-use-${entry.id}`}
                            onClick={() =>
                              void save({ access: { accounts: accountsAfterUse(accounts, entry.id) } }, () =>
                                toast(`Now using ${entry.name} for ${providerName}.`),
                              )
                            }
                          >
                            Use
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          aria-label={`Rename ${entry.name}`}
                          onClick={() => setRenaming({ id: entry.id, name: entry.name })}
                        >
                          Rename
                        </Button>
                        {active ? null : (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            aria-label={`Remove ${entry.name}`}
                            onClick={() => setConfirmRemove(entry.id)}
                          >
                            Remove
                          </Button>
                        )}
                      </>
                    )}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {canAdd && !adding ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-2"
          data-testid="model-provider-account-add-open"
          onClick={() => {
            setError(null);
            setAdding(true);
          }}
        >
          Add another account…
        </Button>
      ) : null}
      {canAdd && adding ? (
        <div className="mt-2 space-y-2 rounded-md border border-border p-2" data-testid="model-provider-account-form">
          {accounts ? null : (
            <Input
              size="lg"
              className="h-9"
              aria-label="Name of the current account"
              placeholder="Name of the current account"
              value={currentName}
              disabled={busy}
              onChange={(event) => setCurrentName(event.target.value)}
            />
          )}
          <Input
            size="lg"
            className="h-9"
            aria-label="Name of the new account"
            placeholder="Name of the new account"
            data-testid="model-provider-account-name"
            value={name}
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
          />
          <Input
            {...TECHNICAL_INPUT_ATTRIBUTES}
            type="password"
            size="lg"
            className="h-9"
            aria-label="API key of the new account"
            placeholder="API key"
            data-testid="model-provider-account-key"
            value={apiKey}
            disabled={busy}
            onChange={(event) => setApiKey(event.target.value)}
          />
          <Textarea
            {...TECHNICAL_INPUT_ATTRIBUTES}
            aria-label="Headers of the new account"
            placeholder={"Optional headers, one per line, e.g.\nOpenAI-Organization: org-…"}
            data-testid="model-provider-account-headers"
            value={headerText}
            disabled={busy}
            rows={2}
            onChange={(event) => setHeaderText(event.target.value)}
          />
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" disabled={busy} data-testid="model-provider-account-add" onClick={addAccount}>
              Add and use
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={resetForm}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      {error ? (
        <p className="mt-1 text-ui-caption text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
