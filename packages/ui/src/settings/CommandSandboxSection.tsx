import { useState } from "react";
import { SettingsNoProjectNotice } from "@/settings/SettingsNoProjectNotice.js";
import {
  DEFAULT_COMMAND_SANDBOX_POLICY,
  type CommandSandboxEnforcement,
  type CommandSandboxPolicy,
} from "@orvlet/shared/command-sandbox";
import type { WorkspacePurpose } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useCommandSandboxSettings } from "@/hooks/useCommandSandboxSettings.js";
import { logger } from "@/logger.js";
import { CommandSandboxProfilesSection } from "@/settings/CommandSandboxProfilesSection.js";
import { CommandSandboxPolicyEditor } from "@/settings/CommandSandboxPolicyEditor.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { PermissionsTabs } from "@/settings/PermissionsTabs.js";
import { PrivateStateGuardRow } from "@/settings/PrivateStateGuardRow.js";
import { SandboxCertificateAuthorityRows } from "@/settings/SandboxCertificateAuthorityRows.js";
import { VmIsolationRow, VmResourcesStatus } from "@/settings/VmIsolationRow.js";
import { AgentBoundaryListSection } from "@/settings/AgentBoundaryListSection.js";
import { resolveWorkspaceFileSearchTarget } from "@/settings/workspaceFileSearchTarget.js";

/**
 * Settings → Command sandbox (specs/command-sandbox.md): the OS sandbox for shell commands the
 * agent runs, per project and as a default.
 */

/**
 * The project's "applied from profile" label (specs/permission-profiles.md) stays only while the
 * sandbox fields still match what was applied; the environment policy is not part of a profile.
 */
function withoutStaleProfileLabel(previous: CommandSandboxPolicy, next: CommandSandboxPolicy): CommandSandboxPolicy {
  if (!next.profile) return next;
  const sandboxFields = (policy: CommandSandboxPolicy) =>
    JSON.stringify([
      policy.mode,
      policy.network,
      policy.autoApprove,
      policy.extraWritableRoots ?? [],
      policy.allowedDomains ?? [],
      policy.networkPresets ?? [],
    ]);
  if (sandboxFields(previous) === sandboxFields(next)) return next;
  const { profile: _label, ...rest } = next;
  return rest;
}

function enforcementText(enforcement: CommandSandboxEnforcement): string {
  switch (enforcement) {
    case "seatbelt":
      return "Enforced by the macOS sandbox (Seatbelt).";
    case "bubblewrap":
      return "Enforced by bubblewrap.";
    default:
      return "Not sandboxed on this system: commands run without a sandbox whatever you choose here. On a Linux remote host, install bubblewrap (bwrap).";
  }
}

export function CommandSandboxSection({
  workspacePath,
  workspaceIdentity,
  workspacePurpose,
  workspaceLabel,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string;
  workspacePurpose?: WorkspacePurpose;
  workspaceLabel?: string;
}) {
  const target = resolveWorkspaceFileSearchTarget({
    workspacePath,
    workspaceIdentity,
    workspacePurpose,
    workspaceLabel,
  });
  const project = target.kind === "project" ? target : null;
  const sandbox = useCommandSandboxSettings({
    workspacePath: project?.path,
    workspaceIdentity: project ? workspaceIdentity : undefined,
  });
  const [saving, setSaving] = useState(false);

  const run = async (action: () => Promise<void>) => {
    setSaving(true);
    try {
      await action();
    } catch (error) {
      logger.warn("[command-sandbox] saving settings failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      toast(error instanceof Error ? error.message : "Could not save the command sandbox setting.", {
        variant: "warning",
      });
    } finally {
      setSaving(false);
    }
  };

  if (sandbox.unavailable) {
    return (
      <p className="text-ui-base text-foreground-subtle" data-testid="settings-command-sandbox-unavailable">
        The host running this workspace does not support the command sandbox.
      </p>
    );
  }
  const view = sandbox.view;
  if (!view) {
    return (
      <p className="text-ui-base text-foreground-subtle">
        {sandbox.error ?? "Loading command sandbox settings…"}
      </p>
    );
  }

  const defaultPolicy = view.settings.default ?? DEFAULT_COMMAND_SANDBOX_POLICY;
  const projectPolicy =
    project && view.effective.source === "project" ? view.effective.policy : undefined;
  const disabled = saving || Boolean(view.error);

  return (
    <div className="space-y-8" data-testid="settings-command-sandbox">
      <div className="space-y-2 text-ui-base leading-6 text-foreground-subtle">
        <p>
          Confines the shell commands the agent runs. Approvals, project rules and plan mode still
          apply; the sandbox is an extra, OS-enforced limit. Hooks, MCP servers and plugins are not
          sandboxed, but the environment settings below also decide which variables they inherit.
        </p>
        <p data-testid="settings-command-sandbox-enforcement">{enforcementText(view.enforcement)}</p>
        {view.managedRequirements?.appliedRestrictedProfile ? (
          <p className="text-foreground" data-testid="settings-command-sandbox-restricted-profile">
            The restricted profile is on: commands always run in the sandbox with network off. Your
            choices below are kept and apply again when the profile is turned off.
          </p>
        ) : null}
        {view.managedRequirements && !view.managedRequirements?.appliedRestrictedProfile ? (
          <p className="text-foreground" data-testid="settings-command-sandbox-managed">
            Your administrator limits the sandbox choices on this computer
            {view.managedRequirementsError ? ` (${view.managedRequirementsError} The most restrictive choices apply.)` : "."}{" "}
            Choices that are not allowed are shown but can't be selected, and a task that used one runs
            with the most restrictive allowed choice.
          </p>
        ) : null}
        {view.error ? (
          <p className="text-foreground" data-testid="settings-command-sandbox-file-error">
            {view.error} Commands run without a sandbox until you fix or remove {view.filePath}.
          </p>
        ) : null}
      </div>

      {project ? (
        <CommandSandboxPolicyEditor
          title={`This project: ${project.name}`}
          description={
            projectPolicy
              ? project.path
              : `${project.path} uses the default below.`
          }
          policy={projectPolicy ?? defaultPolicy}
          testIdPrefix="settings-command-sandbox-project"
          enforcement={view.enforcement}
          managedRequirements={view.managedRequirements ?? null}
          disabled={disabled}
          onChange={(policy) =>
            run(() => sandbox.saveProjectPolicy(withoutStaleProfileLabel(projectPolicy ?? defaultPolicy, policy)))
          }
          onSaveBrokerSecret={sandbox.saveBrokerSecret}
          footer={
            <>
            {/* specs/isolated-vm-workspace-v153-row-736.md: an explicit per-project choice. */}
            <VmIsolationRow
              policy={projectPolicy ?? defaultPolicy}
              platform={view.platform}
              resourcesConfigured={Boolean(view.settings.isolatedVm)}
              remote={project.isRemote}
              disabled={disabled}
              onChange={(policy) =>
                run(() => sandbox.saveProjectPolicy(withoutStaleProfileLabel(projectPolicy ?? defaultPolicy, policy)))
              }
            />
            {/* The per-project opt-out of the private-state guard (specs/command-sandbox.md). */}
            <PrivateStateGuardRow
              projectName={project.name}
              on={view.privateStateGuard !== false}
              disabled={disabled}
              onChange={(optOut) => run(() => sandbox.saveProjectPrivateStateGuardOptOut(optOut))}
            />
            {projectPolicy ? (
              <SettingsRow
                label="Use the default for this project"
                description="Removes this project's own choice."
                control={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled}
                    data-testid="settings-command-sandbox-project-reset"
                    onClick={() => void run(() => sandbox.saveProjectPolicy(null))}
                  >
                    Use default
                  </Button>
                }
              />
            ) : null}
            </>
          }
        />
      ) : (
        <SettingsNoProjectNotice testId="settings-command-sandbox-no-project">
          Open a project to choose a sandbox for it. The default below applies to every project
          without its own choice.
        </SettingsNoProjectNotice>
      )}

      {view.platform === "darwin" && !project?.isRemote && !view.error ? (
        <VmResourcesStatus resources={view.settings.isolatedVm} filePath={view.filePath} />
      ) : null}

      <CommandSandboxProfilesSection
        view={view}
        project={project ? { name: project.name } : null}
        projectPolicy={projectPolicy ?? defaultPolicy}
        defaultPolicy={defaultPolicy}
        disabled={disabled}
        // A profile never moves a VM-isolated project's commands back to this Mac.
        onApplyToProject={(policy) =>
          run(() =>
            sandbox.saveProjectPolicy(
              projectPolicy?.isolation ? { ...policy, isolation: projectPolicy.isolation } : policy,
            ),
          )
        }
        onSaveProfile={(id, profile) => run(() => sandbox.saveProfile(id, profile))}
      />

      <PermissionsTabs
        {...(project ? { project: { name: project.name, path: project.path } } : {})}
        {...(workspaceIdentity ? { workspaceIdentity } : {})}
      />

      <CommandSandboxPolicyEditor
        title="Default for projects"
        description="Used by projects without their own choice, including worktree tasks."
        policy={defaultPolicy}
        testIdPrefix="settings-command-sandbox-default"
        enforcement={view.enforcement}
        managedRequirements={view.managedRequirements ?? null}
        disabled={disabled}
        onChange={(policy) => run(() => sandbox.saveDefaultPolicy(policy))}
        onSaveBrokerSecret={sandbox.saveBrokerSecret}
      />

      {/* Row 3284: live Pre-Run Agent Boundary List contract card & atomic kill switch. */}
      <AgentBoundaryListSection
        workspacePath={project?.path ?? null}
        {...(workspaceIdentity ? { workspaceIdentity } : {})}
        {...(project?.name ? { workspaceLabel: project.name } : {})}
        sandboxPolicy={projectPolicy ?? defaultPolicy}
        enforcement={view.enforcement}
      />

      {/* Row 2710: install, rotate or remove the sandbox CA trust for this host. */}
      <SandboxCertificateAuthorityRows
        workspacePath={project?.path ?? null}
        workspaceIdentity={workspaceIdentity ?? null}
      />
    </div>
  );
}
