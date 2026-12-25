import type { RemoteControlState } from "@orvlet/shared";
import { SwitchRow } from "@/settings/SettingsFormRows.js";

/** Optional Tailscale HTTPS for remote control (row 3153, specs/remote-control.md). */
export function RemoteControlTailscaleRows({
  state,
  busy,
  onToggle,
}: {
  state: RemoteControlState;
  busy: boolean;
  onToggle: ((checked: boolean) => void) | undefined;
}) {
  return (
    <>
      {onToggle && state.running && !state.blockedByAdministrator ? (
        <SwitchRow
          label="Use Tailscale HTTPS"
          description={
            state.tailscaleHttps?.active
              ? `Published by your own Tailscale at ${state.tailscaleHttps.url}. Turning this off removes only that mapping.`
              : "Publishes this page on your tailnet's .ts.net name with your own tailscale CLI. It needs Tailscale installed and signed in; Orvlet runs no service and holds no account."
          }
          checked={state.tailscaleHttps?.active === true}
          disabled={busy}
          testId="settings-remote-control-tailscale"
          onChange={onToggle}
        />
      ) : null}
      {state.tailscaleHttps?.message ? (
        <p className="px-4 py-3 text-ui-base text-foreground-subtle" role="status" data-testid="settings-remote-control-tailscale-message">
          {state.tailscaleHttps.message}
        </p>
      ) : null}
    </>
  );
}
