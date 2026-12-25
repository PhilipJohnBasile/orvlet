import { useState } from "react";
import type { OrvletExtensionInfo } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useWorkspaceExtensions, type WorkspaceExtensionChange } from "@/hooks/useWorkspaceExtensions.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { ForeignExtensionsSection } from "@/settings/ForeignExtensionsSection.js";
import { ExtensionTestRunner, type RunExtensionTests } from "@/settings/ExtensionTestRunner.js";
import { SettingsBadge, SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import {
  describeExtensionModelProviderState,
  describeExtensionModels,
  describeExtensionRegistrations,
  EXTENSION_MODEL_PROVIDER_CONSENT,
  EXTENSION_SOURCE_LABELS,
  EXTENSION_STATUS_LABELS,
  extensionEnableBlockedReason,
  extensionSwitchChecked,
} from "@/settings/extensionsModel.js";

/**
 * Settings → Extensions (specs/extensions.md): the extensions discovered for the active project,
 * what each registered, its recent errors, and the Enabled, Allow tool call interception and
 * model provider Allow switches (specs/extensions-model-providers.md). Changes apply to tasks
 * started afterwards.
 */
export function ExtensionsSection({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}) {
  const state = useWorkspaceExtensions({ workspacePath, workspaceIdentity });
  const [message, setMessage] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const change = async (id: string, patch: WorkspaceExtensionChange) => {
    setBusyId(id);
    const error = await state.update(id, patch);
    setBusyId(null);
    setMessage(error);
  };

  const list = state.list;
  return (
    <div className="space-y-6" data-testid="settings-extensions">
      <SettingsSubsection
        title="Folders"
        description="TypeScript or JavaScript files that add tools, slash commands, context, event handlers and model providers. Their tools ask for approval like MCP tools, and a model provider stays off until you allow it. Changes apply to tasks you start afterwards."
      >
        <div className="flex items-start justify-between gap-4 px-4 py-3">
          <div className="min-w-0 space-y-1 text-ui-base text-foreground-subtle">
            {list ? (
              <>
                <p className="break-words">
                  User extensions: <span className="break-all font-mono text-ui-sm">{list.userDirectory}</span>
                </p>
                {list.projectDirectory ? (
                  <p className="break-words">
                    Project extensions:{" "}
                    <span className="break-all font-mono text-ui-sm">{list.projectDirectory}</span>
                    {list.folderTrusted ? "" : " (folder not trusted)"}
                  </p>
                ) : null}
              </>
            ) : (
              <p>{state.loading ? "Loading extensions…" : "Open a project to see its extensions."}</p>
            )}
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={state.loading}
            onClick={() => void state.refresh()}
            data-testid="settings-extensions-reload"
          >
            Reload
          </Button>
        </div>
      </SettingsSubsection>

      {state.error ? (
        <p className="text-ui-base text-foreground" data-testid="settings-extensions-error">
          {state.error}
        </p>
      ) : null}
      {list?.settingsError ? (
        <p className="text-ui-base text-foreground" data-testid="settings-extensions-settings-error">
          {list.settingsError} Project extensions stay off until the file is fixed.
        </p>
      ) : null}
      {message ? (
        <p className="text-ui-base text-foreground" data-testid="settings-extensions-message">
          {message}
        </p>
      ) : null}

      {list && list.extensions.length === 0 ? (
        <p className="text-ui-base text-foreground-subtle" data-testid="settings-extensions-empty">
          No extensions found. Add a .ts or .js file to one of the folders above.
        </p>
      ) : null}

      {list && list.extensions.length > 0 ? (
        <SettingsGroupCard>
          {list.extensions.map((extension) => (
            <ExtensionRow
              key={extension.id}
              extension={extension}
              folderTrusted={list.folderTrusted}
              busy={busyId === extension.id}
              onChange={(patch) => void change(extension.id, patch)}
              runTests={state.runTests}
            />
          ))}
        </SettingsGroupCard>
      ) : null}

      <ForeignExtensionsSection workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />
    </div>
  );
}

function ExtensionRow({
  extension,
  folderTrusted,
  busy,
  onChange,
  runTests,
}: {
  extension: OrvletExtensionInfo;
  folderTrusted: boolean;
  busy: boolean;
  onChange: (patch: WorkspaceExtensionChange) => void;
  runTests: RunExtensionTests;
}) {
  const blocked = extensionEnableBlockedReason(extension, folderTrusted);
  const canToggle = !busy && !blocked && !(extension.status === "failed" && !extension.enabled);
  return (
    <div
      className="space-y-2 border-t border-border px-4 py-3 first:border-t-0"
      data-testid={`settings-extension-${extension.id}`}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-ui-base font-medium text-foreground">{extension.name}</span>
            <SettingsBadge>{EXTENSION_SOURCE_LABELS[extension.source]}</SettingsBadge>
            <SettingsBadge>{EXTENSION_STATUS_LABELS[extension.status]}</SettingsBadge>
          </div>
          <p className="truncate text-ui-sm text-foreground-subtle" title={extension.path}>
            {extension.path}
          </p>
          <p className="text-ui-sm text-foreground-subtle">{describeExtensionRegistrations(extension)}</p>
          {blocked ? <p className="text-ui-sm text-foreground-subtle">{blocked}</p> : null}
          {extension.blockedReason ? (
            <p className="text-ui-sm text-destructive" data-testid={`extension-allowlist-blocked-${extension.name}`}>
              {extension.blockedReason}
            </p>
          ) : null}
        </div>
        <Switch
          aria-label={`Enable ${extension.name}`}
          checked={extensionSwitchChecked(extension)}
          disabled={!canToggle}
          data-testid={`settings-extension-enabled-${extension.id}`}
          onCheckedChange={(enabled) => onChange({ enabled })}
        />
      </div>
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="text-ui-sm font-medium text-foreground">Allow tool call interception</p>
          <p className="text-ui-sm text-foreground-subtle">
            Lets this extension block or change tool calls before they run.
          </p>
        </div>
        <Switch
          aria-label={`Allow ${extension.name} to intercept tool calls`}
          checked={extension.allowToolInterception}
          disabled={busy}
          data-testid={`settings-extension-intercept-${extension.id}`}
          onCheckedChange={(allowToolInterception) => onChange({ allowToolInterception })}
        />
      </div>
      {(extension.modelProviders ?? []).map((provider) => (
        <div
          key={provider.id}
          className="flex items-center justify-between gap-4"
          data-testid={`settings-extension-model-provider-${extension.id}-${provider.id}`}
        >
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-ui-sm font-medium text-foreground">Model provider: {provider.title}</p>
              {provider.changed && !provider.allowed ? (
                <SettingsBadge>Changed since you allowed it</SettingsBadge>
              ) : null}
            </div>
            <p className="text-ui-sm text-foreground-subtle">{describeExtensionModels(provider)}</p>
            <p className="text-ui-sm text-foreground-subtle">{EXTENSION_MODEL_PROVIDER_CONSENT}</p>
            <p
              className="text-ui-sm text-foreground-subtle"
              data-testid={`settings-extension-model-provider-state-${extension.id}-${provider.id}`}
            >
              {describeExtensionModelProviderState(provider)}
            </p>
          </div>
          <Switch
            aria-label={`Allow ${provider.title} from ${extension.name}`}
            checked={provider.allowed}
            disabled={busy || (extension.status !== "loaded" && !provider.allowed)}
            data-testid={`settings-extension-model-provider-allow-${extension.id}-${provider.id}`}
            onCheckedChange={(allowed) => onChange({ modelProviderGrant: { id: provider.id, allowed } })}
          />
        </div>
      ))}
      <ExtensionTestRunner extension={extension} runTests={runTests} />
      {extension.errors.length > 0 ? (
        <div className="space-y-1" data-testid={`settings-extension-errors-${extension.id}`}>
          <p className="text-ui-sm font-medium text-foreground">Recent errors</p>
          {extension.errors
            .slice(-5)
            .reverse()
            .map((error) => (
              <p key={`${error.at}-${error.phase}-${error.message}`} className="break-words text-ui-sm text-foreground-subtle">
                {new Date(error.at).toLocaleTimeString()} · {error.phase}: {error.message}
              </p>
            ))}
        </div>
      ) : null}
    </div>
  );
}
