// Credential brokers of a command sandbox policy (specs/credential-broker.md): services the
// allowlist proxy adds a stored secret for. The secret is saved on the host that runs the agent and
// is never shown again; commands only get a broker URL.
import { useState } from "react";
import {
  credentialBrokerEnvName,
  credentialBrokerRuleSchema,
  type CredentialBrokerRule,
} from "@orvlet/shared/credential-broker";
import type { CommandSandboxPolicy } from "@orvlet/shared/command-sandbox";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function CredentialBrokerRows({
  policy,
  disabled,
  testIdPrefix,
  onChange,
  onSaveSecret,
}: {
  policy: CommandSandboxPolicy;
  disabled: boolean;
  testIdPrefix: string;
  onChange: (policy: CommandSandboxPolicy) => Promise<void>;
  onSaveSecret: (name: string, secret: string | null) => Promise<void>;
}) {
  const brokers = policy.credentialBrokers ?? [];
  const [draft, setDraft] = useState({ name: "", url: "", header: "Authorization", format: "Bearer {secret}", secret: "" });
  const [error, setError] = useState<string | null>(null);

  const withBrokers = (next: CredentialBrokerRule[]): CommandSandboxPolicy => {
    const { credentialBrokers: _previous, ...rest } = policy;
    return next.length > 0 ? { ...rest, credentialBrokers: next } : rest;
  };

  const add = async () => {
    const parsed = credentialBrokerRuleSchema.safeParse({
      name: draft.name.trim(),
      url: draft.url.trim(),
      header: draft.header.trim() || undefined,
      format: draft.format || undefined,
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Check the broker fields.");
      return;
    }
    if (!draft.secret) {
      setError("Enter the secret the proxy adds.");
      return;
    }
    if (brokers.some((broker) => broker.name === parsed.data.name)) {
      setError(`A broker named ${parsed.data.name} exists.`);
      return;
    }
    setError(null);
    await onSaveSecret(parsed.data.name, draft.secret);
    await onChange(withBrokers([...brokers, parsed.data]));
    setDraft({ name: "", url: "", header: "Authorization", format: "Bearer {secret}", secret: "" });
  };

  const remove = async (name: string) => {
    await onChange(withBrokers(brokers.filter((broker) => broker.name !== name)));
    await onSaveSecret(name, null);
  };

  return (
    <SettingsRow
      label="Credential brokers"
      description="A sandboxed command calls the broker URL in its environment; the proxy forwards the request to the service with the stored secret in the header. The command never sees the secret."
      control={null}
      detail={
        <div className="space-y-3" data-testid={`${testIdPrefix}-brokers`}>
          {brokers.map((broker) => (
            <div key={broker.name} className="flex flex-wrap items-center gap-2 text-ui-sm">
              <code className="font-mono">{credentialBrokerEnvName(broker.name)}</code>
              <span className="text-foreground-subtle">→ {broker.url} ({broker.header})</span>
              <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => void remove(broker.name)}>
                Remove
              </Button>
            </div>
          ))}
          <div className="grid max-w-[640px] gap-2 sm:grid-cols-2">
            <Input size="lg" placeholder="Name (github)" aria-label="Broker name" value={draft.name} disabled={disabled} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            <Input size="lg" placeholder="https://api.example.com" aria-label="Service URL" value={draft.url} disabled={disabled} onChange={(event) => setDraft({ ...draft, url: event.target.value })} />
            <Input size="lg" placeholder="Authorization" aria-label="Header" value={draft.header} disabled={disabled} onChange={(event) => setDraft({ ...draft, header: event.target.value })} />
            <Input size="lg" placeholder="Bearer {secret}" aria-label="Header value" value={draft.format} disabled={disabled} onChange={(event) => setDraft({ ...draft, format: event.target.value })} />
            <Input size="lg" type="password" placeholder="Secret" aria-label="Secret" autoComplete="off" value={draft.secret} disabled={disabled} onChange={(event) => setDraft({ ...draft, secret: event.target.value })} />
            <Button type="button" size="sm" disabled={disabled} onClick={() => void add()} data-testid={`${testIdPrefix}-broker-add`}>
              Add broker
            </Button>
          </div>
          {error ? <p className="text-ui-sm text-foreground">{error}</p> : null}
        </div>
      }
    />
  );
}
