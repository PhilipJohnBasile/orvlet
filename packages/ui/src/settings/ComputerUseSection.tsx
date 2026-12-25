import { useMemo, useState } from "react";
import { ChronicleSettingsGroup } from "./ChronicleSettings.js";
import { ActivityTimelineSettingsGroup } from "./ActivityTimelineSettings.js";
import { DemonstrationSettingsGroup } from "./DemonstrationRecorder.js";
import { ExternalLinkIcon, PlusIcon, SquareIcon, XIcon } from "lucide-react";
import { isLocalNetworkHost } from "@orvlet/provider";
import {
  DesktopCommandIds,
  normalizeComputerUseApp,
  type ComputerUsePermissionKind,
  type ComputerUseStatus,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useComputerUseStatus } from "@/hooks/useComputerUseStatus.js";
import { useModelProviders } from "@/hooks/useModelProviders.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { getProviderFormLabel } from "@/lib/providerSettingsFormTypes.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { PERMISSIONS } from "@/settings/computerUsePermissionRows.js";
import { ComputerUseDeniedApps } from "@/settings/ComputerUseDeniedApps.js";
import { AppshotSettingsRows } from "@/settings/AppshotSettingsRows.js";

/**
 * Settings → Computer Use (specs/computer-use.md): the enable switch, live macOS permission state
 * with prompts and System Settings shortcuts, the allowed-apps list, Stop, and where screenshots go.
 */

export function unsupportedMessage(status: ComputerUseStatus): string | null {
  switch (status.unsupportedReason) {
    case "platform":
      return "Computer Use is available on macOS only.";
    case "os-version":
      return "Computer Use needs macOS 14 or later.";
    case "helper-missing":
      return "This build does not include the Computer Use helper. Build it with `pnpm --filter @orvlet/desktop prepare:computer-use` (needs the Xcode command line tools), then restart Orvlet.";
    default:
      return null;
  }
}

export function ComputerUseSection({ isRemoteWorkspace }: { isRemoteWorkspace: boolean }) {
  const platform = useOptionalPlatform();
  const { status, refresh } = useComputerUseStatus({ pollMs: 2_000 });
  const { settings, update } = useSettings();
  const enabled = settings?.computerUseEnabled === true;
  const allowedApps = settings?.computerUseAllowedApps ?? [];
  const readOnlyApps = settings?.computerUseReadOnlyApps ?? [];
  const [draftApp, setDraftApp] = useState("");
  const [draftReadOnlyApp, setDraftReadOnlyApp] = useState("");

  const saveSettings = async (patch: {
    computerUseEnabled?: boolean;
    computerUseAllowedApps?: string[];
    computerUseReadOnlyApps?: string[];
    computerUseUnhideApps?: boolean;
  }) => {
    try {
      await update(patch);
    } catch (error) {
      logger.warn("[computer-use] settings update failed", error);
      toast("Could not save the Computer Use setting.", { variant: "warning" });
    }
  };

  const requestPermission = async (kind: ComputerUsePermissionKind) => {
    try {
      await platform?.requestComputerUsePermission?.(kind);
    } finally {
      await refresh();
    }
  };

  const addApp = async () => {
    const app = draftApp.trim();
    if (!app) return;
    if (allowedApps.some((entry) => normalizeComputerUseApp(entry) === normalizeComputerUseApp(app))) {
      setDraftApp("");
      return;
    }
    await saveSettings({ computerUseAllowedApps: [...allowedApps, app] });
    setDraftApp("");
  };

  const addReadOnlyApp = async () => {
    const app = draftReadOnlyApp.trim();
    if (!app) return;
    if (readOnlyApps.some((entry) => normalizeComputerUseApp(entry) === normalizeComputerUseApp(app))) {
      setDraftReadOnlyApp("");
      return;
    }
    await saveSettings({ computerUseReadOnlyApps: [...readOnlyApps, app] });
    setDraftReadOnlyApp("");
  };

  if (!status) {
    return <p className="text-ui-base text-foreground-subtle">Checking Computer Use…</p>;
  }

  const unsupported = unsupportedMessage(status);
  const permissionsKnown = status.accessibility !== null;

  return (
    <div className="space-y-8" data-testid="settings-computer-use">
      <SettingsSubsection
        title="Access"
        description="Lets the agent see and operate apps on this Mac: read a window's controls, take window screenshots, click, type, press keys and scroll. Every app needs your approval the first time."
      >
        {unsupported ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle" data-testid="settings-computer-use-unsupported">
            {unsupported}
          </p>
        ) : null}
        <SwitchRow
          label="Allow Computer Use"
          description={
            isRemoteWorkspace
              ? "Works with local workspaces only; the current workspace is remote."
              : "Applies to new conversations and to conversations you reopen."
          }
          checked={enabled}
          disabled={!status.supported}
          testId="settings-computer-use-enabled"
          onChange={(checked) => saveSettings({ computerUseEnabled: checked })}
        />
        <SwitchRow
          label="Unhide apps when finished"
          description="While the agent controls an app in the foreground, Orvlet hides the other apps' windows so only the approved app and Orvlet stay visible. When the agent finishes, is stopped or Orvlet quits, the apps it hid come back. Turn this off to leave them hidden. Apps you had already hidden are never unhidden."
          checked={settings?.computerUseUnhideApps !== false}
          disabled={!status.supported}
          testId="settings-computer-use-unhide-apps"
          onChange={(checked) => saveSettings({ computerUseUnhideApps: checked })}
        />
      </SettingsSubsection>

      {status.supported ? (
        <SettingsSubsection
          title="macOS permissions"
          description="Orvlet asks macOS for these permissions; the state below updates while this page is open."
        >
          {PERMISSIONS.map((permission) => {
            const granted = status[permission.kind];
            return (
              <SettingsRow
                key={permission.kind}
                label={
                  <span className="flex items-center gap-2">
                    <StatusDot tone={granted === null ? "muted" : granted ? "green" : "amber"} />
                    {permission.label}
                    <span className="text-ui-sm font-normal text-foreground-subtle" data-testid={`settings-computer-use-${permission.kind}-state`}>
                      {granted === null ? "Unknown" : granted ? "Granted" : "Not granted"}
                    </span>
                  </span>
                }
                description={permission.description}
                controlLayout="wide"
                control={
                  <div className="flex justify-end gap-2">
                    {granted ? null : (
                      <Button
                        type="button"
                        size="lg"
                        variant="outline"
                        data-testid={`settings-computer-use-${permission.kind}-request`}
                        onClick={() => void requestPermission(permission.kind)}
                      >
                        Request
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="lg"
                      variant="outline"
                      data-testid={`settings-computer-use-${permission.kind}-open`}
                      onClick={() => void platform?.openComputerUsePermissionSettings?.(permission.kind)}
                    >
                      <ExternalLinkIcon className="size-4" />
                      Open System Settings
                    </Button>
                  </div>
                }
              />
            );
          })}
          {!permissionsKnown && status.error ? (
            <p className="border-t border-border px-4 py-3 text-ui-sm text-foreground-subtle">
              Could not read the permission state: {status.error}
            </p>
          ) : null}
          {status.permissionOwnerPath ? (
            <p className="border-t border-border px-4 py-3 text-ui-sm text-foreground-subtle">
              Grant access to this copy of the app:{" "}
              <span className="break-all font-mono" data-testid="settings-computer-use-owner-path">{status.permissionOwnerPath}</span>.
            </p>
          ) : null}
          {status.accessibility === false || status.screenRecording === false ? (
            <div className="space-y-3 border-t border-border px-4 py-3" data-testid="settings-computer-use-recovery">
              <p className="text-ui-sm text-foreground-subtle">
                Already enabled in System Settings? Remove the old Orvlet entry, add this copy
                again, then quit and reopen Orvlet. macOS may still remember a previous build.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" data-testid="settings-computer-use-refresh"
                  onClick={() => void refresh()}>
                  Refresh status
                </Button>
                {platform?.executeDesktopCommand ? (
                  <Button type="button" size="sm" variant="outline" data-testid="settings-computer-use-restart"
                    onClick={() => void platform.executeDesktopCommand(DesktopCommandIds.RelaunchApp)}>
                    Restart Orvlet
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </SettingsSubsection>
      ) : null}

      {status.supported ? (
        <SettingsSubsection
          title="Window capture"
          description="A shortcut you press in another app attaches a picture of its front window to your message. It does not depend on Allow Computer Use and gives the agent nothing."
        >
          <AppshotSettingsRows />
        </SettingsSubsection>
      ) : null}

      <SettingsSubsection
        title="Allowed apps"
        description="Apps listed here can be used without asking, in every project. Apps you always allow from an approval prompt are remembered for that project only."
      >
        {allowedApps.length === 0 ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle">No apps are pre-approved.</p>
        ) : (
          allowedApps.map((app) => (
            <div
              key={app}
              className="flex items-center justify-between gap-4 border-t border-border px-4 py-2 first:border-t-0"
            >
              <span className="truncate text-ui-base text-foreground">{app}</span>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={`Remove ${app}`}
                onClick={() =>
                  void saveSettings({ computerUseAllowedApps: allowedApps.filter((entry) => entry !== app) })
                }
              >
                <XIcon />
              </Button>
            </div>
          ))
        )}
        <form
          className="flex items-center gap-2 border-t border-border px-4 py-3"
          onSubmit={(event) => {
            event.preventDefault();
            void addApp();
          }}
        >
          <Input
            value={draftApp}
            placeholder="App name or bundle id, e.g. TextEdit"
            aria-label="App to allow"
            data-testid="settings-computer-use-allowed-app-input"
            onChange={(event) => setDraftApp(event.target.value)}
          />
          <Button type="submit" size="lg" variant="outline" disabled={!draftApp.trim()}>
            <PlusIcon className="size-4" />
            Add
          </Button>
        </form>
      </SettingsSubsection>

      <SettingsSubsection
        title="Read-only apps"
        description="Apps listed here can only be looked at: the agent reads their controls, screenshots and menus without asking, but clicking, typing, keys, scrolling, dragging and opening are always refused. An app listed here stays read-only even when it is also an allowed app."
      >
        {readOnlyApps.length === 0 ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle">No apps are read-only.</p>
        ) : (
          readOnlyApps.map((app) => (
            <div
              key={app}
              className="flex items-center justify-between gap-4 border-t border-border px-4 py-2 first:border-t-0"
            >
              <span className="truncate text-ui-base text-foreground">{app}</span>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={`Remove ${app} from read-only apps`}
                onClick={() =>
                  void saveSettings({ computerUseReadOnlyApps: readOnlyApps.filter((entry) => entry !== app) })
                }
              >
                <XIcon />
              </Button>
            </div>
          ))
        )}
        <form
          className="flex items-center gap-2 border-t border-border px-4 py-3"
          onSubmit={(event) => {
            event.preventDefault();
            void addReadOnlyApp();
          }}
        >
          <Input
            value={draftReadOnlyApp}
            placeholder="App name or bundle id, e.g. Mail"
            aria-label="App to make read-only"
            data-testid="settings-computer-use-read-only-app-input"
            onChange={(event) => setDraftReadOnlyApp(event.target.value)}
          />
          <Button type="submit" size="lg" variant="outline" disabled={!draftReadOnlyApp.trim()}>
            <PlusIcon className="size-4" />
            Add
          </Button>
        </form>
      </SettingsSubsection>

      <ComputerUseDeniedApps />

      <SettingsSubsection
        title="Safety"
        description="Shortcuts that quit, close, delete or force quit always ask first, in every permission mode. Computer Use never controls Orvlet itself, Keychain Access or password managers."
      >
        <SettingsRow
          label={
            <span>
              Stop shortcut <span className="font-mono">{status.stopShortcut}</span>
            </span>
          }
          description={
            status.activeApp
              ? `Computer Use is using ${status.activeApp} now.`
              : "While Computer Use is acting, this shortcut or the menu-bar item stops it at once and ends the turn."
          }
          control={
            <Button
              type="button"
              size="lg"
              variant="outline"
              disabled={!status.activeApp}
              data-testid="settings-computer-use-stop"
              onClick={() => void platform?.stopComputerUse?.()}
            >
              <SquareIcon className="size-4" />
              Stop now
            </Button>
          }
        />
      </SettingsSubsection>

      <ScreenshotDestination />

      {/* specs/chronicle-screen-memory.md */}
      <ChronicleSettingsGroup />

      {/* specs/browser-pane-refresh-2026-10.md, row 1829 */}
      <ActivityTimelineSettingsGroup />

      {/* specs/demonstration-skill-recorder.md */}
      <DemonstrationSettingsGroup />
    </div>
  );
}

/** Where screenshots and window contents go: only to the conversation's model provider. */
function ScreenshotDestination() {
  const { modelProviders } = useModelProviders({ workspacePath: "" });
  const cloudProviders = useMemo(
    () =>
      modelProviders
        .filter((provider) => provider.enabled)
        .filter((provider) => {
          const baseUrl = provider.config.api?.baseUrl?.trim();
          if (!baseUrl) return false;
          try {
            return !isLocalNetworkHost(new URL(baseUrl).hostname);
          } catch {
            return false;
          }
        })
        .map((provider) => getProviderFormLabel(provider)),
    [modelProviders],
  );
  return (
    <SettingsSubsection
      title="Where screenshots go"
      description="Screenshots and window contents stay on this Mac except inside the request to the model provider of the conversation. They are kept in the conversation history on this Mac."
    >
      <p className="px-4 py-3 text-ui-base text-foreground" data-testid="settings-computer-use-destination">
        {cloudProviders.length === 0
          ? "All enabled providers run on this Mac or your local network, so screenshots do not leave your network."
          : `Cloud providers: ${cloudProviders.join(", ")}. When a conversation uses one of them, its screenshots and window contents are sent to that provider.`}
      </p>
    </SettingsSubsection>
  );
}
