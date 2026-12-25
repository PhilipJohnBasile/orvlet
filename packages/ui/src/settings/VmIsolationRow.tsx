import type { CommandSandboxPolicy } from "@orvlet/shared/command-sandbox";
import { isSandboxedCommandMode } from "@orvlet/shared/command-sandbox";
import { SwitchRow } from "@/settings/SettingsFormRows.js";

/** Why the project cannot switch VM isolation on now, or undefined when it can (specs/isolated-vm-workspace-v153-row-736.md). */
export function vmIsolationUnavailableReason(params: {
  policy: CommandSandboxPolicy;
  platform: string;
  resourcesConfigured: boolean;
  remote?: boolean;
}): string | undefined {
  if (params.remote) return "Available for local projects on this Mac.";
  if (params.platform !== "darwin") return "Available on macOS with Apple silicon.";
  if (!params.resourcesConfigured) {
    return "Configure a VM runner, Linux kernel and initial ramdisk in the command sandbox settings file.";
  }
  if (!isSandboxedCommandMode(params.policy.mode)) return "Available with Read only or Workspace write.";
  if (params.policy.network === "allowlist") return "Available with network off or on; the allowlist does not reach the VM yet.";
  return undefined;
}

/**
 * Settings → Command sandbox → this project → Run commands in an isolated Linux VM. Off by default;
 * on, the agent's Bash and terminal commands run in a local VM that sees only the project folders
 * and never fall back to this Mac. Turning it on grants no approval, folder or network access.
 */
export function VmIsolationRow({
  policy,
  platform,
  resourcesConfigured,
  remote,
  disabled,
  onChange,
}: {
  policy: CommandSandboxPolicy;
  platform: string;
  resourcesConfigured: boolean;
  remote?: boolean;
  disabled: boolean;
  onChange: (policy: CommandSandboxPolicy) => Promise<void>;
}) {
  const on = policy.isolation === "vm";
  const unavailable = vmIsolationUnavailableReason({ policy, platform, resourcesConfigured, remote });
  return (
    <SwitchRow
      label="Run commands in an isolated Linux VM"
      description={
        on && unavailable
          ? `Commands are refused until this is fixed. ${unavailable}`
          : (unavailable ??
            "Bash and terminal commands run in a local VM that sees only this project's folders, never your home folder. A command the VM cannot run fails; it never runs on this Mac instead.")
      }
      checked={on}
      // Turning it off stays possible whatever else is wrong.
      disabled={disabled || (!on && unavailable !== undefined)}
      testId="settings-command-sandbox-project-vm-isolation"
      onChange={(checked) => {
        if (checked) return onChange({ ...policy, isolation: "vm" });
        const { isolation: _removed, ...rest } = policy;
        return onChange(rest);
      }}
    />
  );
}

export function VmResourcesStatus({ resources, filePath }: {
  resources: import("@orvlet/shared/command-isolation").IsolatedVmResources | undefined;
  filePath: string;
}) {
  return (
    <section className="space-y-2 text-ui-sm text-foreground-subtle" aria-label="Linux VM resources">
      <h3 className="text-ui-base font-medium text-foreground">Linux VM resources</h3>
      {resources ? (
        <dl className="space-y-1 break-words">
          <div><dt>VM runner</dt><dd className="font-mono">{resources.runnerPath}</dd></div>
          <div><dt>Linux kernel</dt><dd className="font-mono">{resources.kernelPath}</dd></div>
          <div><dt>Initial ramdisk</dt><dd className="font-mono">{resources.initialRamdiskPath}</dd></div>
        </dl>
      ) : <p>No VM resources configured.</p>}
      <p>Resource paths are managed in <code className="break-all">{filePath}</code>.</p>
    </section>
  );
}
