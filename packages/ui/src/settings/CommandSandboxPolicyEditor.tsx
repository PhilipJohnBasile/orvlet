// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { ReactNode } from "react";
import {
  isSandboxedCommandMode,
  type CommandSandboxEnforcement,
  type CommandSandboxMode,
  type CommandSandboxPolicy,
} from "@orvlet/shared/command-sandbox";
import { commandSandboxModeLabel } from "@orvlet/shared/command-sandbox-labels";
import {
  isSandboxModeAllowed,
  sandboxRestrictionAuthority,
  type ManagedRequirements,
} from "@orvlet/shared/managed-requirements";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { CommandSandboxNetworkRows } from "@/settings/CommandSandboxNetworkRows.js";
import { CommandSandboxEnvironmentRows } from "@/settings/CommandSandboxEnvironmentRows.js";
import { CommandSandboxApprovalControlsRows } from "@/settings/CommandSandboxApprovalControlsRows.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const MODES: Array<{ mode: CommandSandboxMode; description: string }> = [
  {
    mode: "read-only",
    description: "Commands can read files but write only to temporary folders.",
  },
  {
    mode: "workspace-write",
    description:
      "Commands can change files in the project folder, temporary folders and tool caches (npm, pnpm, Cargo and similar), and nothing else.",
  },
  {
    mode: "full-access",
    description: "Commands run without a sandbox, as before. Every command still asks unless you allowed it.",
  },
];

export function CommandSandboxPolicyEditor({
  title,
  description,
  policy,
  testIdPrefix,
  enforcement,
  managedRequirements,
  disabled,
  onChange,
  footer,
  onSaveBrokerSecret,
}: {
  title: string;
  description: string;
  policy: CommandSandboxPolicy;
  testIdPrefix: string;
  enforcement: CommandSandboxEnforcement;
  managedRequirements: ManagedRequirements | null;
  onSaveBrokerSecret?: (name: string, secret: string | null) => Promise<void>;
  disabled: boolean;
  onChange: (policy: CommandSandboxPolicy) => Promise<void>;
  footer?: ReactNode;
}) {
  const sandboxed = isSandboxedCommandMode(policy.mode);
  const modeDescription = MODES.find((entry) => entry.mode === policy.mode)?.description ?? "";
  return (
    <SettingsSubsection title={title} description={description}>
      <SettingsRow
        label="Sandbox"
        description={modeDescription}
        controlLayout="wide"
        control={
          <Select
            value={policy.mode}
            disabled={disabled}
            onValueChange={(value) => void onChange({ ...policy, mode: value as CommandSandboxMode })}
          >
            <SelectTrigger
              size="lg"
              className="w-full min-w-0 justify-between"
              aria-label={`${title} sandbox mode`}
              data-testid={`${testIdPrefix}-mode`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MODES.map((entry) => (
                <SelectItem
                  key={entry.mode}
                  value={entry.mode}
                  disabled={!isSandboxModeAllowed(managedRequirements, entry.mode)}
                  data-testid={`${testIdPrefix}-mode-${entry.mode}`}
                >
                  {isSandboxModeAllowed(managedRequirements, entry.mode)
                    ? commandSandboxModeLabel(entry.mode)
                    : `${commandSandboxModeLabel(entry.mode)} (not allowed by ${sandboxRestrictionAuthority(managedRequirements, { mode: entry.mode })})`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <CommandSandboxNetworkRows
        title={title}
        policy={policy}
        sandboxed={sandboxed}
        enforcement={enforcement}
        disabled={disabled}
        testIdPrefix={testIdPrefix}
        onChange={onChange}
        managedRequirements={managedRequirements}
        {...(onSaveBrokerSecret ? { onSaveBrokerSecret } : {})}
      />
      {/* specs/shell-environment-policy.md: applies whatever the sandbox mode is. */}
      <CommandSandboxEnvironmentRows
        title={title}
        policy={policy}
        disabled={disabled}
        testIdPrefix={testIdPrefix}
        onChange={onChange}
      />
      <SwitchRow
        label="Run sandboxed commands without asking"
        description={
          !sandboxed
            ? "Available with Read only or Workspace write."
            : enforcement === "none"
              ? "Unavailable: this system cannot enforce the sandbox."
              : "Commands that stay inside the sandbox run without a prompt. A command that needs to leave the sandbox always asks first."
        }
        checked={sandboxed && policy.autoApprove}
        disabled={disabled || !sandboxed || enforcement === "none"}
        testId={`${testIdPrefix}-auto-approve`}
        onChange={(checked) => onChange({ ...policy, autoApprove: checked })}
      />
      {/* specs/command-sandbox.md, "Asking to run outside the sandbox" (Codex's on-failure). */}
      <SwitchRow
        label="Offer to run a blocked command outside the sandbox"
        description={
          !sandboxed
            ? "Available with Read only or Workspace write."
            : !isSandboxModeAllowed(managedRequirements, "full-access")
              ? managedRequirements?.appliedRestrictedProfile
                ? "Not allowed by the restricted profile."
                : "Not allowed by your administrator."
              : "When the sandbox blocks a command, Orvlet asks whether to run it once without the sandbox. It never does so without your answer."
        }
        checked={sandboxed && policy.retryOnDenial === true}
        disabled={
          disabled ||
          !sandboxed ||
          enforcement === "none" ||
          !isSandboxModeAllowed(managedRequirements, "full-access")
        }
        testId={`${testIdPrefix}-retry-on-denial`}
        onChange={(checked) => onChange({ ...policy, retryOnDenial: checked })}
      />
      {/* specs/approval-controls.md: apply in every sandbox mode. */}
      <CommandSandboxApprovalControlsRows
        title={title}
        policy={policy}
        disabled={disabled}
        testIdPrefix={testIdPrefix}
        onChange={onChange}
      />
      {footer}
    </SettingsSubsection>
  );
}
