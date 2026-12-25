import { ExternalLinkIcon } from "lucide-react";
import {
  APPLE_CONNECTOR_IDS,
  APPLE_CONNECTOR_PERMISSION,
  APPLE_CONNECTOR_TOOLS,
  normalizeAppleConnectorIds,
  type AppleConnectorId,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useAppleConnectorsStatus } from "@/hooks/useAppleConnectorsStatus.js";
import { useCloudModelProviderLabels } from "@/hooks/useCloudModelProviderLabels.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { AccountConnectorsSection } from "@/settings/AccountConnectorsSection.js";
import { CalDavSection } from "@/settings/CalDavSection.js";
import { GoogleWorkspaceSettings } from "@/settings/GoogleWorkspaceSettings.js";
import { LinearSettings } from "@/settings/LinearSettings.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";
import {
  canRequestConnectorAccess,
  connectorPermissionNote,
  connectorUnavailableMessage,
  describeConnectorAuthorization,
} from "@/lib/appleConnectorsPresentation.js";

/**
 * Settings → Connectors (specs/apple-connectors.md): Calendar, Reminders, Contacts, Notes, Mail,
 * Messages, Maps, Music and Shortcuts on this Mac, each off until turned on, with the live macOS
 * permission state. Reading the state never prompts; only Request access does.
 */

const CONNECTORS: Record<AppleConnectorId, { label: string; description: string }> = {
  calendar: {
    label: "Calendar",
    description: "Lets the agent list events from your calendars (read only).",
  },
  reminders: {
    label: "Reminders",
    description: "Lets the agent list your reminders and create one (a change: it asks unless you allowed it).",
  },
  contacts: {
    label: "Contacts",
    description: "Lets the agent search your contacts by name, organization, email or phone (read only).",
  },
  notes: {
    label: "Notes",
    description: "Lets the agent search and read your notes and create a note (a change: it asks unless you allowed it).",
  },
  mail: {
    label: "Mail",
    description:
      "Lets the agent search and read messages in Mail and open a draft for you to review (a change: it asks unless you allowed it). It never sends mail.",
  },
  messages: {
    label: "Messages",
    description:
      "Lets the agent read your recent Messages conversations (needs Full Disk Access) and send an iMessage, which asks every time: sending cannot be undone. Refused while Work offline is on.",
  },
  maps: {
    label: "Maps",
    description:
      "Lets the agent search places with Apple Maps (the search text is sent to Apple; refused while Work offline is on) and make directions links.",
  },
  music: {
    label: "Music",
    description: "Lets the agent see what Music is playing and play, pause or skip (asks unless you allowed it; refused while Work offline is on).",
  },
  shortcuts: {
    label: "Shortcuts",
    description:
      "Lets the agent list your shortcuts and run one with text input (asks unless you allowed it; refused while Work offline is on). A shortcut can do anything it was built to do.",
  },
};

export function ConnectorsSection({ isRemoteWorkspace, project = null }: { isRemoteWorkspace: boolean; project?: string | null }) {
  const platform = useOptionalPlatform();
  const { status, available, refresh } = useAppleConnectorsStatus({ pollMs: 3_000 });
  const { settings, update } = useSettings();
  const enabled = normalizeAppleConnectorIds(settings?.appleConnectorsEnabled);
  const cloudProviders = useCloudModelProviderLabels();

  const setEnabled = async (connector: AppleConnectorId, on: boolean) => {
    const stored = settings?.appleConnectorsEnabled ?? [];
    // Unknown stored ids are kept; only this connector changes.
    const next = on ? [...new Set([...stored, connector])] : stored.filter((id) => id !== connector);
    try {
      await update({ appleConnectorsEnabled: next });
    } catch (error) {
      logger.warn("[apple-connectors] settings update failed", error);
      toast("Could not save the connector setting.", { variant: "warning" });
    }
  };

  const requestAccess = async (connector: AppleConnectorId) => {
    try {
      await platform?.requestAppleConnectorAccess?.(connector);
    } finally {
      await refresh();
    }
  };

  // The user's Google account for Docs and Slides export (specs/google-docs-slides-export.md) and
  // their own service accounts (specs/account-connectors.md) come first: they do not depend on
  // macOS or the Apple helper.
  const accounts = (
    <>
      <GoogleWorkspaceSettings isRemoteWorkspace={isRemoteWorkspace} />
      <LinearSettings />
      <AccountConnectorsSection project={project} isRemoteWorkspace={isRemoteWorkspace} />
      <CalDavSection isRemoteWorkspace={isRemoteWorkspace} />
    </>
  );
  if (!available) {
    return (
      <div className="space-y-8" data-testid="settings-connectors">
        {accounts}
        <p className="text-ui-base text-foreground-subtle" data-testid="settings-connectors-unsupported">
          Apple data connectors are available in the Orvlet desktop app on macOS.
        </p>
      </div>
    );
  }
  if (!status) {
    return (
      <div className="space-y-8" data-testid="settings-connectors">
        {accounts}
        <p className="text-ui-base text-foreground-subtle">Checking connectors…</p>
      </div>
    );
  }
  const unavailable = connectorUnavailableMessage(status);

  return (
    <div className="space-y-8" data-testid="settings-connectors">
      {accounts}
      <SettingsSubsection
        title="Apple data on this Mac"
        description="Each connector adds tools that read your data on this Mac through macOS. Connectors are off until you turn them on, macOS asks before Orvlet can read anything, and every call asks for your approval unless you allow it. Changes apply to new conversations and to conversations you reopen."
      >
        {unavailable ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle" data-testid="settings-connectors-unavailable">
            {unavailable}
          </p>
        ) : null}
        {isRemoteWorkspace ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle">
            Connectors work with local workspaces only; the current workspace is remote.
          </p>
        ) : null}
        {APPLE_CONNECTOR_IDS.map((connector) => {
          const info = CONNECTORS[connector];
          const on = enabled.includes(connector);
          return (
            <SwitchRow
              key={connector}
              label={info.label}
              description={`${info.description} Tools: ${APPLE_CONNECTOR_TOOLS[connector].join(", ")}.`}
              checked={on}
              disabled={unavailable !== null}
              testId={`settings-connectors-${connector}-enabled`}
              onChange={(checked) => setEnabled(connector, checked)}
            />
          );
        })}
      </SettingsSubsection>

      {unavailable === null ? (
        <SettingsSubsection
          title="macOS privacy"
          description="The state below updates while this page is open. Request access shows the macOS prompt; nothing is requested otherwise."
        >
          {APPLE_CONNECTOR_IDS.map((connector) => {
            const state = status.authorization?.[connector];
            const described = describeConnectorAuthorization(connector, state);
            const usageMissing = status.usageDescriptionMissing.includes(connector);
            const sendState = connector === "messages" ? status.authorization?.messages_send : undefined;
            const note = connectorPermissionNote(connector, sendState);
            return (
              <SettingsRow
                key={connector}
                label={
                  <span className="flex items-center gap-2">
                    <StatusDot tone={described.tone} />
                    {CONNECTORS[connector].label}
                    <span
                      className="text-ui-sm font-normal text-foreground-subtle"
                      data-testid={`settings-connectors-${connector}-state`}
                    >
                      {described.text}
                    </span>
                  </span>
                }
                description={
                  usageMissing && (state === "notDetermined" || state === "unknown")
                    ? "macOS cannot ask for this permission: the running app does not declare why it needs it. Use a packaged Orvlet or `pnpm dev:desktop`, which declare it."
                    : (note ?? undefined)
                }
                controlLayout="wide"
                control={
                  <div className="flex justify-end gap-2">
                    {canRequestConnectorAccess(connector, state, sendState) && !usageMissing ? (
                      <Button
                        type="button"
                        size="lg"
                        variant="outline"
                        data-testid={`settings-connectors-${connector}-request`}
                        onClick={() => void requestAccess(connector)}
                      >
                        {connector === "messages" ? "Allow sending" : "Request access"}
                      </Button>
                    ) : null}
                    {APPLE_CONNECTOR_PERMISSION[connector] === "none" ? null : (
                    <Button
                      type="button"
                      size="lg"
                      variant="outline"
                      data-testid={`settings-connectors-${connector}-open`}
                      onClick={() => void platform?.openAppleConnectorPrivacySettings?.(connector)}
                    >
                      <ExternalLinkIcon className="size-4" />
                      Open System Settings
                    </Button>
                    )}
                  </div>
                }
              />
            );
          })}
          {status.error ? (
            <p className="border-t border-border px-4 py-3 text-ui-sm text-foreground-subtle">{status.error}</p>
          ) : null}
          {status.permissionOwner ? (
            <p className="border-t border-border px-4 py-3 text-ui-sm text-foreground-subtle">
              macOS attributes these permissions to{" "}
              <span className="break-all font-mono">{status.permissionOwner}</span>.
            </p>
          ) : null}
        </SettingsSubsection>
      ) : null}

      <SettingsSubsection
        title="Where your data goes"
        description="Connector results stay on this Mac except inside the request to the model provider of the conversation, and in the conversation history on this Mac. Maps searches go to Apple. Reading Messages needs Full Disk Access, which lets Orvlet read every file on this Mac; grant it only if you want that."
      >
        <p className="px-4 py-3 text-ui-base text-foreground" data-testid="settings-connectors-destination">
          {cloudProviders.length === 0
            ? "All enabled providers run on this Mac or your local network, so connector results do not leave your network."
            : `Cloud providers: ${cloudProviders.join(", ")}. When a conversation uses one of them, the calendar events, reminders, contacts, notes, mail, messages and other results that tools return are sent to that provider.`}
        </p>
      </SettingsSubsection>
    </div>
  );
}
