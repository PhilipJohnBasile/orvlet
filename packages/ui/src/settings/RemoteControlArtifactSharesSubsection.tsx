// Settings → Remote control → Shared artifacts (specs/remote-control-shared-artifacts-row1364.md):
// every artifact version shared with paired devices, with Stop sharing. Nothing local is deleted.
import type { RemoteControlState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function RemoteControlArtifactSharesSubsection({
  state,
  busy,
  onStop,
}: {
  state: RemoteControlState;
  busy: boolean;
  onStop: (shareId: string) => void;
}) {
  const shares = state.artifactShares ?? [];
  return (
    <SettingsSubsection
      title="Shared artifacts"
      description="Artifact versions paired devices may read, shared from the artifact pane. Stopping a share closes access at once; the artifact and its versions stay on this Mac."
    >
      {shares.length === 0 ? (
        <p className="px-4 py-3 text-ui-base text-foreground-subtle">Nothing is shared. Use Share with paired devices… in an artifact.</p>
      ) : (
        shares.map((share) => (
          <SettingsRow
            key={share.id}
            label={share.title}
            description={`${share.projectName}${share.remote ? " (remote)" : ""} · version ${share.versionHash.slice(0, 8)} · ${share.access === "suggest" ? "View and suggest" : "View"} · ${share.deviceIds
              .map((id) => state.devices.find((device) => device.id === id)?.name ?? "Removed device")
              .join(", ")}`}
            control={
              <Button variant="outline" disabled={busy} data-testid={`settings-remote-control-unshare-${share.id}`} onClick={() => onStop(share.id)}>
                Stop sharing
              </Button>
            }
          />
        ))
      )}
    </SettingsSubsection>
  );
}
