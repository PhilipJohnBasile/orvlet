// Settings → Secrets → Bitwarden vault (row 3241; specs/bitwarden-vault-row3241.md): named
// references to the user's own Bitwarden items. Orvlet stores names and field selectors only; the
// values come from the user's own bw CLI for an approved tool call and are never shown here.
import { useEffect, useState } from "react";
import { bitwardenFieldLabel, type BitwardenVaultEntryView } from "@orvlet/shared/bitwarden-vault";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { useBitwardenVault } from "@/settings/useBitwardenVault.js";

export const TID_SETTINGS_BITWARDEN_VAULT = "settings-bitwarden-vault";

const FIELD_OPTIONS = [
  { value: "password", label: "Password" },
  { value: "username", label: "Username" },
  { value: "notes", label: "Notes" },
  { value: "custom", label: "Custom field" },
] as const;

function statusLine(status: ReturnType<typeof useBitwardenVault>["status"], loading: boolean): string {
  if (loading) return "Checking…";
  if (!status) return "Locked.";
  if (!status.indexReadable) return "The saved reference list could not be read. Nothing is resolved or overwritten.";
  const session = status.unlocked ? "Unlocked." : "Locked.";
  return `${session} ${status.entries} named secret${status.entries === 1 ? "" : "s"}.`;
}

function EntryRow({
  entry,
  busy,
  onCopy,
  onRemove,
}: {
  entry: BitwardenVaultEntryView;
  busy: boolean;
  onCopy: (placeholder: string) => void;
  onRemove: (id: string) => void;
}) {
  return (
    <SettingsRow
      label={entry.name}
      description={
        <>
          {bitwardenFieldLabel(entry.field)} · <code data-testid="settings-bitwarden-placeholder">{entry.placeholder}</code>
        </>
      }
      control={
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => onCopy(entry.placeholder)} data-testid="settings-bitwarden-copy">
            Copy placeholder
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => onRemove(entry.id)} data-testid="settings-bitwarden-remove">
            Remove
          </Button>
        </div>
      }
    />
  );
}

export function BitwardenVaultSection() {
  const vault = useBitwardenVault();
  const [session, setSession] = useState("");
  const [name, setName] = useState("");
  const [field, setField] = useState<(typeof FIELD_OPTIONS)[number]["value"]>("password");
  const [customField, setCustomField] = useState("");
  const [cliPath, setCliPath] = useState("bw");

  useEffect(() => {
    if (vault.status) setCliPath(vault.status.cliPath);
  }, [vault.status]);

  if (!vault.available) {
    return (
      <SettingsSubsection
        title="Bitwarden vault"
        level="h3"
        description="This Orvlet Host does not provide the Bitwarden vault service, so it cannot resolve named Bitwarden references."
      >
        <p className="py-3 text-ui-base text-foreground-subtle" data-testid="settings-bitwarden-unavailable">
          Named Bitwarden secrets are not available in this version of Orvlet.
        </p>
      </SettingsSubsection>
    );
  }

  const status = vault.status;
  const unlocked = status?.unlocked === true;
  const selectedField = field === "custom" ? (customField.trim() ? `custom:${customField.trim()}` : "") : field;
  const add = async () => {
    const saved = await vault.add(name, selectedField);
    if (saved) {
      setName("");
      setCustomField("");
    }
  };

  return (
    <div data-testid={TID_SETTINGS_BITWARDEN_VAULT}>
      <SettingsSubsection
        title="Bitwarden vault"
        level="h3"
        separated
        description={
          <>
            Keep named references to items in your own Bitwarden vault. Orvlet stores only the item name and field; the value comes from your{" "}
            <code className="rounded bg-surface px-0.5 py-0.5 font-mono text-ui-xs text-foreground">bw</code>{" "}
            command-line tool when an approved tool call needs it.
          </>
        }
      >
        <SettingsRow
          label="Vault session"
          description="Unlock your own bw CLI in a terminal and paste the session it prints. The session stays in Orvlet's memory only, never on disk, and ends after 30 minutes without use."
          controlLayout="stacked"
          control={
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1">
                <span className="text-ui-sm font-medium text-foreground">Session key</span>
                <Input
                  aria-label="Bitwarden session key"
                  placeholder="Output of bw unlock --raw"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={session}
                  onChange={(event) => setSession(event.target.value)}
                  className="w-80"
                  data-testid="settings-bitwarden-session"
                />
              </label>
              <Button
                type="button"
                size="default"
                disabled={vault.busy || session.trim() === ""}
                onClick={() => void vault.unlock(session).then(() => setSession(""))}
                data-testid="settings-bitwarden-unlock"
              >
                Unlock
              </Button>
              {unlocked ? (
                <Button type="button" size="default" variant="outline" disabled={vault.busy} onClick={() => void vault.lock()} data-testid="settings-bitwarden-lock">
                  Lock
                </Button>
              ) : null}
              <Button type="button" size="default" variant="outline" disabled={vault.busy} onClick={() => void vault.refreshValues()} data-testid="settings-bitwarden-refresh">
                Refresh
              </Button>
            </div>
          }
        />
        <SettingsRow
          label="Bitwarden CLI"
          description="The bw executable on this Mac. Use a full path when Orvlet cannot find bw on its PATH."
          controlLayout="stacked"
          control={
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1">
                <span className="text-ui-sm font-medium text-foreground">CLI path</span>
                <Input
                  aria-label="Bitwarden CLI path"
                  placeholder="bw"
                  value={cliPath}
                  onChange={(event) => setCliPath(event.target.value)}
                  className="w-72 font-mono text-ui-sm"
                  data-testid="settings-bitwarden-cli-path"
                />
              </label>
              <Button type="button" size="default" variant="outline" disabled={vault.busy} onClick={() => void vault.saveCliPath(cliPath)} data-testid="settings-bitwarden-cli-save">
                Save path
              </Button>
            </div>
          }
        />
        <div className="border-t border-border py-3" data-testid="settings-bitwarden-status">
          <span className="text-ui-base text-foreground-subtle">{statusLine(status, vault.loading)}</span>
        </div>
        {vault.message ? (
          <p className="pb-3 text-ui-sm text-foreground-subtle" role="status" data-testid="settings-bitwarden-message">
            {vault.message}
          </p>
        ) : null}
        {vault.problem ? (
          <p className="pb-3 text-ui-sm text-destructive" role="alert" data-testid="settings-bitwarden-problem">
            {vault.problem}
          </p>
        ) : null}
      </SettingsSubsection>

      <SettingsSubsection
        title="Named secrets"
        level="h3"
        separated
        description="Add the item name exactly as it appears in Bitwarden and choose the field. Copy the placeholder into a message; an approved tool call fills it in and the output is masked again."
      >
        <div className="flex flex-wrap items-center gap-2 border-b border-border py-3">
          <Input
            aria-label="Bitwarden item name"
            placeholder="Item name, for example OpenAI"
            value={name}
            onChange={(event) => setName(event.target.value)}
            className="w-64"
            data-testid="settings-bitwarden-name"
          />
          <Select
            value={field}
            onValueChange={(value) => setField(value as (typeof FIELD_OPTIONS)[number]["value"])}
          >
            <SelectTrigger aria-label="Bitwarden field" className="w-40" data-testid="settings-bitwarden-field">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {FIELD_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {field === "custom" ? (
            <Input
              aria-label="Custom field name"
              placeholder="Custom field name"
              value={customField}
              onChange={(event) => setCustomField(event.target.value)}
              className="w-48"
              data-testid="settings-bitwarden-custom-field"
            />
          ) : null}
          <Button
            type="button"
            size="sm"
            disabled={vault.busy || name.trim() === "" || selectedField === ""}
            onClick={() => void add()}
            data-testid="settings-bitwarden-add"
          >
            Add named secret
          </Button>
        </div>
        {vault.entries.length === 0 ? (
          <p className="py-3 text-ui-base text-foreground-subtle" data-testid="settings-bitwarden-empty">
            No named secrets yet. Names and field selectors are saved encrypted; values stay in Bitwarden.
          </p>
        ) : (
          vault.entries.map((entry) => (
            <EntryRow
              key={entry.id}
              entry={entry}
              busy={vault.busy}
              onCopy={(placeholder) => void vault.copyPlaceholder(placeholder)}
              onRemove={(id) => void vault.remove(id)}
            />
          ))
        )}
      </SettingsSubsection>
    </div>
  );
}
