// Settings → Secrets (rows 3128, 3201; specs/secret-providers.md): secret providers and the references
// that use them. Only references and account names are stored; values come from the user's own `op`
// CLI when something needs them. Refresh forgets what was resolved; Test checks one reference without
// ever showing its value.
import { useState } from "react";
import { AlertCircleIcon, CheckCircle2Icon } from "lucide-react";
import {
  isOnePasswordReference,
  parseCommandSecretReference,
  type SecretProvider,
} from "@orvlet/shared/secret-providers";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { cn } from "@/components/lib/utils.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { CliProxyHubSettings } from "@/settings/CliProxyHubSettings.js";
import { BitwardenVaultSection } from "@/settings/BitwardenVaultSection.js";

export const TID_SETTINGS_SECRETS = "settings-secrets";

function slug(label: string, taken: ReadonlySet<string>): string {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 30) || "account";
  let candidate = base;
  for (let n = 2; taken.has(candidate); n += 1) candidate = `${base}-${n}`;
  return candidate;
}

export function SecretsSection() {
  const { settings, update } = useSettings();
  const { credentialService } = useServices();
  const providers: SecretProvider[] = settings?.secretProviders ?? [];
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<SecretProvider["kind"]>("onepassword");
  const [account, setAccount] = useState("");
  const [command, setCommand] = useState("");
  const [reference, setReference] = useState("");
  const [outcome, setOutcome] = useState<{ tone: "neutral" | "success" | "error"; message: string; code?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<SecretProvider | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const persist = async (nextProviders: SecretProvider[]) => {
    setSaving(true);
    setSaveError(null);
    try {
      await update({ secretProviders: nextProviders });
      return true;
    } catch {
      setSaveError("Could not save secret providers. Try again.");
      return false;
    } finally {
      setSaving(false);
    }
  };

  const add = async () => {
    const trimmed = label.trim();
    if (!trimmed) return;
    if (kind === "command" && !command.trim()) return;
    const id = slug(trimmed, new Set(providers.map((provider) => provider.id)));
    const next: SecretProvider =
      kind === "command"
        ? { id, kind: "command", label: trimmed, command: command.trim() }
        : { id, kind: "onepassword", label: trimmed, ...(account.trim() ? { account: account.trim() } : {}) };
    if (await persist([...providers, next])) {
      setLabel("");
      setAccount("");
      setCommand("");
    }
  };
  const saveEdit = async () => {
    if (!editing) return;
    const label = editing.label.trim();
    if (!label || !providers.some(({ id }) => id === editing.id)) return;
    const next: SecretProvider = editing.kind === "command"
      ? { ...editing, label, command: editing.command.trim() }
      : { kind: editing.kind, id: editing.id, label, ...(editing.account?.trim() ? { account: editing.account.trim() } : {}) };
    if (next.kind === "command" && !next.command) return;
    if (await persist(providers.map((provider) => provider.id === next.id ? next : provider))) setEditing(null);
  };
  const remove = (id: string) => persist(providers.filter((provider) => provider.id !== id));
  const refresh = async () => {
    setBusy(true);
    try {
      await credentialService.refreshSecretReferences?.();
      setOutcome({ tone: "neutral", message: "Refreshed. The next use asks the configured provider again." });
    } finally {
      setBusy(false);
    }
  };
  const test = async (fresh = false) => {
    const trimmed = reference.trim();
    if (!isOnePasswordReference(trimmed) && !parseCommandSecretReference(trimmed)) {
      setOutcome({
        tone: "error",
        code: "invalid_syntax",
        message: "That is not a reference. Use op://vault/item/field or cmd://provider/key.",
      });
      return;
    }
    setBusy(true);
    try {
      if (credentialService.verifySecretReference) {
        const result = await credentialService.verifySecretReference(trimmed, { fresh });
        setOutcome(
          result.ok
            ? { tone: "success", message: result.message }
            : { tone: "error", code: result.code, message: result.message },
        );
      } else {
        const ok = (await credentialService.testSecretReference?.(trimmed)) === true;
        setOutcome(
          ok
            ? { tone: "success", message: "Resolved." }
            : { tone: "error", code: "unresolved", message: "Could not be resolved." },
        );
      }
    } catch {
      setOutcome({ tone: "error", code: "unresolved", message: "Could not be resolved." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6" data-testid={TID_SETTINGS_SECRETS}>
      <div className="max-w-[38rem] space-y-2.5 text-ui-base leading-6 text-foreground">
        <p>Keep secrets in your own password manager and give Orvlet only a reference.</p>
        <ul className="space-y-1.5 text-ui-base text-foreground-subtle">
          <li>
            <span className="font-medium text-foreground">1Password:</span>{" "}
            <code className="rounded bg-surface px-0.5 py-0.5 font-mono text-ui-xs text-foreground">op://Private/OpenAI/credential</code>{" "}
            resolved through your{" "}
            <code className="rounded bg-surface px-0.5 py-0.5 font-mono text-ui-xs text-foreground">op</code>{" "}
            CLI.
          </li>
          <li>
            <span className="font-medium text-foreground">Local command:</span>{" "}
            <code className="rounded bg-surface px-0.5 py-0.5 font-mono text-ui-xs text-foreground">cmd://provider/key</code>{" "}
            resolved by running your configured executable.
          </li>
        </ul>
        <p className="text-ui-sm leading-5 text-foreground-subtle">
          Credential fields support both schemes. When an external ACP agent starts, Orvlet resolves{" "}
          <code className="rounded bg-surface px-0.5 py-0.5 font-mono text-ui-xs text-foreground">op://</code>{" "}
          environment values and passes{" "}
          <code className="rounded bg-surface px-0.5 py-0.5 font-mono text-ui-xs text-foreground">cmd://</code>{" "}
          values through as written.
        </p>
      </div>
      <SettingsSubsection title="Secret providers" level="h3" separated>
        {providers.length === 0 ? (
          <p className="py-3 text-ui-base text-foreground-subtle" data-testid="settings-secrets-empty">
            No account added. References use the account your{" "}
            <code className="rounded bg-surface px-1 py-0.5 font-mono text-ui-xs text-foreground">op</code>{" "}
            tool is signed in to.
          </p>
        ) : (
          providers.map((provider) => editing?.id === provider.id ? (
            <div key={provider.id} className="space-y-2 py-3">
              <p className="text-ui-sm text-foreground-subtle">
                Provider ID <code>{provider.id}</code>
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Input aria-label="Edit provider name" value={editing.label} disabled={saving} className="w-56"
                  onChange={(event) => setEditing({ ...editing, label: event.target.value })} />
                {editing.kind === "command" ? (
                  <Input aria-label="Edit local command" value={editing.command} disabled={saving} className="w-72"
                    onChange={(event) => setEditing({ ...editing, command: event.target.value })} />
                ) : (
                  <Input aria-label="Edit 1Password account address" value={editing.account ?? ""} disabled={saving} className="w-64"
                    onChange={(event) => setEditing({ ...editing, account: event.target.value })} />
                )}
                <Button type="button" size="sm" onClick={() => void saveEdit()}
                  disabled={saving || !editing.label.trim() || (editing.kind === "command" && !editing.command.trim())}>
                  Save changes
                </Button>
                <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => {
                  setEditing(null);
                  setSaveError(null);
                }}>
                  Cancel
                </Button>
              </div>
              {saveError ? <p role="alert" className="text-ui-sm text-destructive">{saveError}</p> : null}
            </div>
          ) : (
            <SettingsRow
              key={provider.id}
              label={provider.label}
              description={provider.kind === "command" ? `Command: ${provider.command}` : provider.account ? `Account: ${provider.account}` : "Default account of the op tool"}
              control={
                <div className="flex gap-2">
                  <Button type="button" size="sm" variant="outline" disabled={saving || editing !== null}
                    aria-label={`Edit ${provider.label}`} onClick={() => {
                      setSaveError(null);
                      setEditing(provider);
                    }}>
                    Edit
                  </Button>
                  <Button type="button" size="sm" variant="outline" disabled={saving || editing !== null}
                    onClick={() => void remove(provider.id)} data-testid="settings-secrets-remove">
                    Remove
                  </Button>
                </div>
              }
            />
          ))
        )}
        <div className="flex flex-wrap items-end gap-2.5 py-3">
          <div className="flex flex-col gap-1">
            <span className="text-ui-base font-medium text-foreground">Provider type</span>
            <Select value={kind} onValueChange={(value) => setKind(value === "command" ? "command" : "onepassword")}>
              <SelectTrigger aria-label="Secret provider kind" className="w-40" data-testid="settings-secrets-kind">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="onepassword">1Password</SelectItem>
                <SelectItem value="command">Local command</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <label className="flex flex-col gap-1">
            <span className="text-ui-base font-medium text-foreground">Provider name</span>
            <Input aria-label="Provider name" placeholder="For example, Work" value={label} onChange={(event) => setLabel(event.target.value)} className="w-48" data-testid="settings-secrets-label" />
          </label>
          {kind === "command" ? (
            <label className="flex flex-col gap-1">
              <span className="text-ui-base font-medium text-foreground">Command path</span>
              <Input aria-label="Local command" placeholder="/usr/local/bin/my-vault" value={command} onChange={(event) => setCommand(event.target.value)} className="w-64" data-testid="settings-secrets-command" />
            </label>
          ) : (
            <label className="flex flex-col gap-1">
              <span className="text-ui-base font-medium text-foreground">Account address (optional)</span>
              <Input aria-label="1Password account address" placeholder="my.1password.com" value={account} onChange={(event) => setAccount(event.target.value)} className="w-56" data-testid="settings-secrets-account" />
            </label>
          )}
          <Button type="button" size="default" disabled={saving || editing !== null || !label.trim() || (kind === "command" && !command.trim()) || providers.length >= 10} onClick={() => void add()} data-testid="settings-secrets-add">
            Add secret provider
          </Button>
        </div>
        {!editing && saveError ? <p role="alert" className="pb-3 text-ui-sm text-destructive">{saveError}</p> : null}
      </SettingsSubsection>
      <SettingsSubsection title="References" level="h3" separated description="Resolved on demand through your own tool, kept in memory until Refresh, and given up after 45 seconds.">
        <div className="space-y-2.5 py-3">
          <label className="flex w-full max-w-xl flex-col gap-1">
            <span className="text-ui-base font-medium text-foreground">Secret reference</span>
            <Input
              aria-label="Reference to test"
              placeholder="op://vault/item/field"
              value={reference}
              onChange={(event) => setReference(event.target.value)}
              className="w-full font-mono text-ui-sm"
              data-testid="settings-secrets-reference"
            />
          </label>
          <p className="text-ui-xs text-foreground-subtle">
            Supported formats:{" "}
            <code className="rounded bg-surface px-0.5 py-0.5 font-mono text-ui-xs text-foreground">op://vault/item/field</code>{" "}
            or{" "}
            <code className="rounded bg-surface px-0.5 py-0.5 font-mono text-ui-xs text-foreground">cmd://provider/key</code>.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="default" variant="outline" disabled={busy || reference.trim() === ""} onClick={() => void test(false)} data-testid="settings-secrets-test">
              Check syntax &amp; cache
            </Button>
            <Button type="button" size="default" variant="outline" disabled={busy || reference.trim() === ""} onClick={() => void test(true)} data-testid="settings-secrets-verify-live">
              Verify with provider
            </Button>
            <Button type="button" size="default" variant="outline" disabled={busy} onClick={() => void refresh()} data-testid="settings-secrets-refresh">
              Refresh
            </Button>
          </div>
        </div>
        {outcome ? (
          <p
            className={cn(
              "flex items-center gap-1.5 pb-3 text-ui-sm",
              outcome.tone === "success"
                ? "text-success"
                : outcome.tone === "error"
                  ? "text-destructive"
                  : "text-foreground-subtle",
            )}
            role={outcome.tone === "error" ? "alert" : "status"}
            data-testid="settings-secrets-outcome"
            data-verify-code={outcome.code ?? (outcome.tone === "success" ? "ok" : "neutral")}
          >
            {outcome.tone === "success" ? (
              <CheckCircle2Icon aria-hidden className="size-3.5 shrink-0" />
            ) : outcome.tone === "error" ? (
              <AlertCircleIcon aria-hidden className="size-3.5 shrink-0" />
            ) : null}
            <span>{outcome.message}</span>
          </p>
        ) : null}
      </SettingsSubsection>
      <BitwardenVaultSection />
      <CliProxyHubSettings />
    </div>
  );
}
