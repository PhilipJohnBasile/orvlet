import { useEffect, useId, useState } from "react";
import {
  COMMAND_SANDBOX_NETWORK_PRESETS,
  commandSandboxNetworkPresetSchema,
  normalizeNetworkHostPattern,
  type CommandSandboxEnforcement,
  type CommandSandboxNetwork,
  type CommandSandboxNetworkPreset,
  type CommandSandboxPolicy,
} from "@orvlet/shared/command-sandbox";
import {
  isSandboxNetworkAllowed,
  sandboxRestrictionAuthority,
  type ManagedRequirements,
} from "@orvlet/shared/managed-requirements";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { CredentialBrokerRows } from "@/settings/CredentialBrokerRows.js";

/**
 * Network rows of a command sandbox policy (specs/command-sandbox.md, "Network allowlist"): the
 * Off / Allowlist / On picker and, for Allowlist, the registry presets and the host list.
 */

const NETWORK_CHOICES: Array<{ value: CommandSandboxNetwork; label: string; description: string }> = [
  {
    value: "off",
    label: "Off",
    description: "Sandboxed commands cannot open any connection, including localhost.",
  },
  {
    value: "allowlist",
    label: "Allowlist",
    description:
      "HTTP and HTTPS go through a local proxy that allows only the hosts below. Any other host asks you first; tools that ignore proxy settings cannot connect.",
  },
  {
    value: "on",
    label: "On",
    description: "Sandboxed commands can reach any host.",
  },
];

const PRESETS = commandSandboxNetworkPresetSchema.options;

export function parseAllowedHostsDraft(draft: string): { hosts: string[]; invalid: string[] } {
  const hosts: string[] = [];
  const invalid: string[] = [];
  for (const line of draft.split(/[\n,]+/u)) {
    const entry = line.trim();
    if (!entry) continue;
    const normalized = normalizeNetworkHostPattern(entry);
    if (!normalized) invalid.push(entry);
    else if (!hosts.includes(normalized)) hosts.push(normalized);
  }
  return { hosts, invalid };
}

export function CommandSandboxNetworkRows({
  title,
  policy,
  sandboxed,
  enforcement,
  disabled,
  testIdPrefix,
  onChange,
  managedRequirements,
  onSaveBrokerSecret,
}: {
  title: string;
  policy: CommandSandboxPolicy;
  sandboxed: boolean;
  enforcement: CommandSandboxEnforcement;
  disabled: boolean;
  testIdPrefix: string;
  onChange: (policy: CommandSandboxPolicy) => Promise<void>;
  /** Choices the administrator does not allow are shown disabled (specs/managed-policy.md). */
  managedRequirements?: ManagedRequirements | null;
  /** Stores a credential broker's secret on the agent's host (specs/credential-broker.md). */
  onSaveBrokerSecret?: (name: string, secret: string | null) => Promise<void>;
}) {
  const choice = NETWORK_CHOICES.find((entry) => entry.value === policy.network) ?? NETWORK_CHOICES[2]!;
  const description = !sandboxed
    ? "Applies only to Read only and Workspace write."
    : policy.network === "allowlist" && enforcement === "bubblewrap"
      ? "On Linux the allowlist blocks all network access: the proxy cannot be reached from bubblewrap's separate network."
      : choice.description;
  return (
    <>
      <SettingsRow
        label="Network access"
        description={description}
        control={
          <Select
            value={policy.network}
            disabled={disabled || !sandboxed}
            onValueChange={(value) => void onChange({ ...policy, network: value as CommandSandboxNetwork })}
          >
            <SelectTrigger
              size="lg"
              className="w-full min-w-0 justify-between"
              aria-label={`${title} network access`}
              data-testid={`${testIdPrefix}-network`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {NETWORK_CHOICES.map((entry) => (
                <SelectItem
                  key={entry.value}
                  value={entry.value}
                  disabled={!isSandboxNetworkAllowed(managedRequirements, entry.value)}
                  data-testid={`${testIdPrefix}-network-${entry.value}`}
                >
                  {isSandboxNetworkAllowed(managedRequirements, entry.value)
                    ? entry.label
                    : `${entry.label} (not allowed by ${sandboxRestrictionAuthority(managedRequirements, { network: entry.value })})`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      {sandboxed && policy.network === "allowlist" ? (
        <>
          <PresetRow
            policy={policy}
            disabled={disabled}
            testIdPrefix={testIdPrefix}
            onChange={onChange}
          />
          <HostListRow
            title={title}
            policy={policy}
            disabled={disabled}
            testIdPrefix={testIdPrefix}
            onChange={onChange}
          />
          {onSaveBrokerSecret ? (
            <CredentialBrokerRows
              policy={policy}
              disabled={disabled}
              testIdPrefix={testIdPrefix}
              onChange={onChange}
              onSaveSecret={onSaveBrokerSecret}
            />
          ) : null}
        </>
      ) : null}
    </>
  );
}

function PresetRow({
  policy,
  disabled,
  testIdPrefix,
  onChange,
}: {
  policy: CommandSandboxPolicy;
  disabled: boolean;
  testIdPrefix: string;
  onChange: (policy: CommandSandboxPolicy) => Promise<void>;
}) {
  const baseId = useId();
  const selected = new Set<CommandSandboxNetworkPreset>(policy.networkPresets ?? []);
  const toggle = (preset: CommandSandboxNetworkPreset, checked: boolean) => {
    const next = PRESETS.filter((entry) => (entry === preset ? checked : selected.has(entry)));
    const { networkPresets: _previous, ...rest } = policy;
    void onChange(next.length > 0 ? { ...rest, networkPresets: next } : rest);
  };
  return (
    <SettingsRow
      label="Package registries"
      description="Allow the hosts of common registries without listing them."
      control={null}
      detail={
        <div className="grid gap-2 sm:grid-cols-2">
          {PRESETS.map((preset) => {
            const id = `${baseId}-${preset}`;
            const entry = COMMAND_SANDBOX_NETWORK_PRESETS[preset];
            return (
              <label key={preset} htmlFor={id} className="flex min-w-0 items-start gap-2">
                <Checkbox
                  id={id}
                  className="mt-0.5"
                  checked={selected.has(preset)}
                  disabled={disabled}
                  data-testid={`${testIdPrefix}-preset-${preset}`}
                  onCheckedChange={(checked) => toggle(preset, checked === true)}
                />
                <span className="min-w-0">
                  <span className="block text-ui-base text-foreground">{entry.label}</span>
                  <span className="block truncate text-ui-sm text-foreground-subtle" title={entry.hosts.join(", ")}>
                    {entry.hosts.join(", ")}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      }
    />
  );
}

function HostListRow({
  title,
  policy,
  disabled,
  testIdPrefix,
  onChange,
}: {
  title: string;
  policy: CommandSandboxPolicy;
  disabled: boolean;
  testIdPrefix: string;
  onChange: (policy: CommandSandboxPolicy) => Promise<void>;
}) {
  const stored = (policy.allowedDomains ?? []).join("\n");
  const [draft, setDraft] = useState(stored);
  useEffect(() => {
    setDraft(stored);
  }, [stored]);
  const parsed = parseAllowedHostsDraft(draft);
  const dirty = parsed.hosts.join("\n") !== stored;
  const save = () => {
    if (parsed.invalid.length > 0) return;
    const { allowedDomains: _previous, ...rest } = policy;
    void onChange(parsed.hosts.length > 0 ? { ...rest, allowedDomains: parsed.hosts } : rest);
  };
  return (
    <SettingsRow
      label="Allowed hosts"
      description="One per line: an exact host (registry.example.com), an IP address or *.example.com for every subdomain. Only exact hosts listed here may reach localhost or private addresses. Hosts you approved with “Always allow” are under Permission rules."
      control={
        <Button
          type="button"
          size="sm"
          disabled={disabled || !dirty || parsed.invalid.length > 0}
          data-testid={`${testIdPrefix}-hosts-save`}
          onClick={save}
        >
          Save hosts
        </Button>
      }
      detail={
        <div className="space-y-2">
          <Textarea
            value={draft}
            disabled={disabled}
            aria-label={`${title} allowed hosts`}
            aria-invalid={parsed.invalid.length > 0}
            placeholder={"registry.example.com\n*.example.org"}
            className="max-w-[520px] font-mono"
            data-testid={`${testIdPrefix}-hosts`}
            onChange={(event) => setDraft(event.currentTarget.value)}
          />
          {parsed.invalid.length > 0 ? (
            <p className="text-ui-sm text-foreground" data-testid={`${testIdPrefix}-hosts-error`}>
              Not a host name, IP address or *.example.com pattern: {parsed.invalid.join(", ")}
            </p>
          ) : null}
        </div>
      }
    />
  );
}
