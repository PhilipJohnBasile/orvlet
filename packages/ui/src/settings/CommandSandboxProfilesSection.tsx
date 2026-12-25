import { useState } from "react";
import type { CommandSandboxPolicy, CommandSandboxSettingsView, PermissionProfile } from "@orvlet/shared/command-sandbox";
import { commandSandboxModeLabel } from "@orvlet/shared/command-sandbox-labels";
import {
  findPermissionProfile,
  listPermissionProfiles,
  permissionProfileFromPolicy,
  permissionProfileIdFromName,
  permissionProfilePolicy,
  permissionProfileWidening,
} from "@orvlet/shared/permission-profiles";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  PermissionProfileConfirmDialog,
  type PermissionProfileConfirmation,
} from "@/components/PermissionProfileConfirmDialog.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/**
 * Settings → Command sandbox → Permission profiles (specs/permission-profiles.md): the built-in and
 * user profiles, applying one to the project (with the widening confirmation), saving a policy as a
 * profile and deleting user profiles.
 */

function summary(profile: PermissionProfile): string {
  const parts = [commandSandboxModeLabel(profile.mode)];
  if (profile.mode !== "full-access") parts.push(`network ${profile.network}`);
  if (profile.autoApprove && profile.mode !== "full-access") parts.push("sandboxed commands without asking");
  if (profile.approvalMode) {
    parts.push(
      profile.approvalMode === "ask"
        ? "Ask before changes"
        : profile.approvalMode === "edit"
          ? "Edit automatically"
          : "Full access for tasks",
    );
  }
  return parts.join(" · ");
}

export function CommandSandboxProfilesSection({
  view,
  project,
  projectPolicy,
  defaultPolicy,
  disabled,
  onApplyToProject,
  onSaveProfile,
}: {
  view: CommandSandboxSettingsView;
  project: { name: string } | null;
  /** The project's effective policy (its own or the default). */
  projectPolicy: CommandSandboxPolicy;
  defaultPolicy: CommandSandboxPolicy;
  disabled: boolean;
  onApplyToProject: (policy: CommandSandboxPolicy) => Promise<void>;
  onSaveProfile: (id: string, profile: PermissionProfile | null) => Promise<void>;
}) {
  const confirmDialog = useConfirmDialog();
  const [pending, setPending] = useState<(PermissionProfileConfirmation & { policy: CommandSandboxPolicy }) | null>(
    null,
  );
  const [name, setName] = useState("");
  const profiles = listPermissionProfiles(view.settings);
  const fromProfile = projectPolicy.profile ? findPermissionProfile(view.settings, projectPolicy.profile) : undefined;
  const newId = permissionProfileIdFromName(name);

  const apply = (id: string, profile: PermissionProfile) => {
    // The project keeps its environment policy; the profile replaces the sandbox fields only.
    const policy = permissionProfilePolicy(id, profile, projectPolicy);
    const widening = permissionProfileWidening(projectPolicy, policy);
    if (widening.length > 0) {
      setPending({ profileName: profile.name, fullAccess: false, widening, target: "project", policy });
      return;
    }
    void onApplyToProject(policy);
  };

  const saveAs = async (policy: CommandSandboxPolicy) => {
    if (!newId) return;
    const existing = view.settings.permissionProfiles?.[newId];
    if (existing) {
      const confirmed = await confirmDialog({
        title: `Replace the profile ${existing.name}?`,
        description: "Tasks that already use it keep the settings they started with.",
        confirmLabel: "Replace",
      });
      if (!confirmed) return;
    }
    await onSaveProfile(newId, permissionProfileFromPolicy(name, policy));
    setName("");
  };

  return (
    <SettingsSubsection
      title="Permission profiles"
      description="Named bundles of sandbox, network, writable folders and approval settings. Choose one per task from the composer, or apply one to this project. A profile that allows more than the current settings asks you first."
    >
      <PermissionProfileConfirmDialog
        pending={pending}
        onKeep={() => setPending(null)}
        onConfirm={() => {
          const policy = pending?.policy;
          setPending(null);
          if (policy) void onApplyToProject(policy);
        }}
      />
      {fromProfile ? (
        <p className="text-ui-base text-foreground-subtle" data-testid="settings-permission-profile-project-source">
          This project's settings were applied from the profile {fromProfile.profile.name}. Later changes to the
          profile do not change the project.
        </p>
      ) : null}
      {profiles.map((entry) => {
        const isCurrent = projectPolicy.profile
          ? projectPolicy.profile === entry.id
          : entry.profile.mode === projectPolicy.mode &&
            entry.profile.network === projectPolicy.network &&
            Boolean(entry.profile.autoApprove) === Boolean(projectPolicy.autoApprove);
        return (
        <SettingsRow
          key={entry.id}
          label={
            <span className="inline-flex items-center gap-2">
              <span>{entry.builtIn ? entry.profile.name : `${entry.profile.name} (yours)`}</span>
              {isCurrent ? (
                <Badge variant="secondary" data-testid={`settings-permission-profile-current-${entry.id}`}>
                  Current
                </Badge>
              ) : null}
            </span>
          }
          description={`${entry.profile.description ? `${entry.profile.description} ` : ""}${summary(entry.profile)}`}
          control={
            <div className="flex gap-2">
              {project ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  data-testid={`settings-permission-profile-apply-${entry.id}`}
                  onClick={() => apply(entry.id, entry.profile)}
                >
                  Apply to project
                </Button>
              ) : null}
              {entry.builtIn ? null : (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={disabled}
                  data-testid={`settings-permission-profile-delete-${entry.id}`}
                  onClick={() => {
                    void confirmDialog({
                      title: `Delete the profile ${entry.profile.name}?`,
                      description: "Tasks that already use it keep the settings they started with.",
                      confirmLabel: "Delete",
                      confirmVariant: "destructive",
                    }).then((confirmed) => (confirmed ? onSaveProfile(entry.id, null) : undefined));
                  }}
                >
                  Delete
                </Button>
              )}
            </div>
          }
        />
        );
      })}
      <SettingsRow
        label="Save as profile"
        description={
          name && !newId
            ? "Use letters or digits in the name."
            : "Saves the sandbox mode, network, hosts, writable folders and automatic approval under this name."
        }
        control={
          <div className="flex gap-2">
            {project ? (
              <Button
                size="sm"
                variant="outline"
                disabled={disabled || !newId}
                data-testid="settings-permission-profile-save-project"
                onClick={() => void saveAs(projectPolicy)}
              >
                Save this project's settings
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || !newId}
              data-testid="settings-permission-profile-save-default"
              onClick={() => void saveAs(defaultPolicy)}
            >
              Save the default
            </Button>
          </div>
        }
        detail={
          <Input
            value={name}
            disabled={disabled}
            maxLength={60}
            placeholder="Profile name"
            aria-label="New permission profile name"
            className="max-w-[320px]"
            data-testid="settings-permission-profile-name"
            onChange={(event) => setName(event.currentTarget.value)}
          />
        }
      />
    </SettingsSubsection>
  );
}
