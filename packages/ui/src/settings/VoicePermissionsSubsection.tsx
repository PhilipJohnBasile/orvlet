import { ExternalLinkIcon } from "lucide-react";
import type { IPlatformService, VoicePermissionKind, VoicePermissionState, VoiceStatus } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";

function permissionText(state: VoicePermissionState | null): string {
  switch (state) {
    case "granted":
      return "Allowed";
    case "denied":
      return "Not allowed";
    case "restricted":
      return "Restricted by macOS";
    case "notDetermined":
      return "Not asked yet";
    case "notRequired":
      return "Not needed";
    default:
      return "Unknown";
  }
}

export function VoicePermissionsSubsection({
  status,
  platform,
  onRequestPermission,
}: {
  status: VoiceStatus;
  platform: Pick<IPlatformService, "openVoicePrivacySettings">;
  onRequestPermission: (kind: VoicePermissionKind) => Promise<void>;
}) {
  const permissions: Array<{
    kind: VoicePermissionKind;
    label: string;
    description: string;
    state: VoicePermissionState | null;
  }> = [
    {
      kind: "microphone",
      label: "Microphone",
      description:
        status.inputSource === "testAudio"
          ? "Test mode: dictation reads a test audio file instead of the microphone."
          : "Needed to hear you. macOS asks the first time you press the mic button, or when you choose Request access.",
      state: status.microphone,
    },
  ];
  if (status.engine === "sfSpeech") {
    permissions.push({
      kind: "speechRecognition",
      label: "Speech recognition",
      description: "On this macOS version speech recognition needs its own permission. It still runs on this Mac.",
      state: status.speechRecognition,
    });
  }

  return (
    <SettingsSubsection
      title="macOS permissions"
      description="Orvlet asks macOS only when you press the mic button for the first time or choose Request access here."
    >
      {permissions.map((permission) => (
        <SettingsRow
          key={permission.kind}
          label={
            <span className="flex items-center gap-2">
              <StatusDot
                tone={
                  permission.state === "granted" || permission.state === "notRequired"
                    ? "green"
                    : permission.state === null || permission.state === "notDetermined"
                      ? "muted"
                      : "amber"
                }
              />
              {permission.label}
              <span
                className="text-ui-sm font-normal text-foreground-subtle"
                data-testid={`settings-voice-${permission.kind}-state`}
              >
                {permissionText(permission.state)}
              </span>
            </span>
          }
          description={permission.description}
          controlLayout="wide"
          control={
            <div className="flex justify-end gap-2">
              {permission.state === "notDetermined" ? (
                <Button
                  type="button"
                  size="lg"
                  variant="outline"
                  data-testid={`settings-voice-${permission.kind}-request`}
                  onClick={() => void onRequestPermission(permission.kind)}
                >
                  Request access
                </Button>
              ) : null}
              <Button
                type="button"
                size="lg"
                variant="outline"
                data-testid={`settings-voice-${permission.kind}-open`}
                onClick={() => void platform.openVoicePrivacySettings?.(permission.kind)}
              >
                <ExternalLinkIcon className="size-4" />
                Open System Settings
              </Button>
            </div>
          }
        />
      ))}
      {status.permissionOwnerPath ? (
        <p className="border-t border-border px-4 py-3 text-ui-sm text-foreground-subtle">
          This development build runs inside{" "}
          <span className="break-all font-mono">{status.permissionOwnerPath}</span>; macOS lists the
          permission under that app.
        </p>
      ) : null}
    </SettingsSubsection>
  );
}
