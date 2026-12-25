import { useEffect, useState } from "react";
import type { RemoteControlInterfaceOption, RemoteControlState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { QrCodeImage } from "@/components/QrCodeImage.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { RemoteEnvironmentLimitSubsection } from "@/settings/RemoteEnvironmentLimitSubsection.js";
import { RemoteControlArtifactSharesSubsection } from "@/settings/RemoteControlArtifactSharesSubsection.js";
import { DeviceHostsSubsection } from "@/settings/DeviceHostsSubsection.js";
import { RemoteControlPhonePagesSubsection } from "@/settings/RemoteControlPhonePagesSubsection.js";
import { StartProjectsSubsection } from "@/settings/RemoteControlStartProjectsSubsection.js";
import { RemoteControlScopesPicker } from "@/settings/RemoteControlScopesPicker.js";
import { PeerEnvironmentsSubsection } from "@/settings/PeerEnvironmentsSubsection.js";
import { RemoteControlAllowedHostsRow } from "@/settings/RemoteControlAllowedHostsRow.js";
import { RemoteControlPreviewTunnelRow } from "@/settings/RemoteControlPreviewTunnelRow.js";
import { RemoteControlTailscaleRows } from "@/settings/RemoteControlTailscaleRows.js";
import { RemoteMcpEndpointSection } from "@/settings/RemoteMcpEndpointSection.js";
import type { EnvironmentScope } from "@orvlet/shared/peer-environments";

/**
 * Settings → Remote control (specs/remote-control.md): off by default; the address and port, pairing
 * with a QR code and a short code, paired devices with Revoke, and recent remote activity.
 */

const KIND_LABEL: Record<RemoteControlInterfaceOption["kind"], string> = {
  lan: "Local network",
  tailscale: "Tailscale",
  netbird: "NetBird",
  loopback: "This Mac only",
  address: "Address",
};

const ACTION_LABEL: Record<string, string> = {
  approve: "Approved once",
  deny: "Denied",
  answer: "Answered a question",
  reply: "Sent a message",
  stop: "Stopped a task",
  start: "Started a task",
  pair: "Paired",
  revoke: "Revoked on this Mac",
  signout: "Signed out",
  share: "Shared an artifact",
  unshare: "Stopped sharing an artifact",
  suggest: "Suggested a change",
};

function formatTime(at: number | null): string {
  return at ? new Date(at).toLocaleString() : "Never";
}

export function RemoteControlSection() {
  const platform = useOptionalPlatform();
  const [state, setState] = useState<RemoteControlState | null>(null);
  const [busy, setBusy] = useState(false);
  const [portDraft, setPortDraft] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [pairScopes, setPairScopes] = useState<EnvironmentScope[]>([]);

  useEffect(() => {
    if (!platform?.getRemoteControlState) return;
    let disposed = false;
    void platform
      .getRemoteControlState()
      .then((next) => {
        if (!disposed) setState(next);
      })
      .catch((error: unknown) => logger.warn("[remote-control] state read failed", error));
    const dispose = platform.onRemoteControlStateChanged?.((next) => setState(next));
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [platform]);

  // Only a saved port resets the draft.
  const savedPort = state?.config.port;
  useEffect(() => {
    if (savedPort !== undefined) setPortDraft(String(savedPort));
  }, [savedPort]);

  const pairingActive = Boolean(state?.pairing);
  useEffect(() => {
    if (!pairingActive) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [pairingActive]);

  if (!platform?.getRemoteControlState) {
    return (
      <p className="text-ui-base text-foreground-subtle" data-testid="settings-remote-control-unsupported">
        Remote control is available in the Orvlet desktop app.
      </p>
    );
  }
  if (!state) return <p className="text-ui-base text-foreground-subtle">Loading…</p>;

  const selectedAddress =
    state.config.address ??
    state.interfaces.find((option) => option.kind === "lan")?.address ??
    state.interfaces.find((option) => option.kind === "tailscale")?.address ??
    state.interfaces.find((option) => option.kind === "netbird")?.address ??
    null;
  const run = async (operation: () => Promise<RemoteControlState> | undefined, failure: string) => {
    setBusy(true);
    try {
      const next = await operation();
      if (next) setState(next);
    } catch (error) {
      logger.warn("[remote-control] settings action failed", error);
      toast(failure, { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };
  const withHosts = (hosts: readonly string[] | undefined) => (hosts?.length ? { allowedHosts: [...hosts] } : {});
  const configure = (enabled: boolean, address: string | null, port: number) =>
    run(() => platform.configureRemoteControl?.({ enabled, address, port, ...withHosts(state.config.allowedHosts) }), "Could not change remote control.");
  const saveAllowedHosts = (hosts: string[]) =>
    run(() => platform.configureRemoteControl?.({ enabled: state.config.enabled, address: selectedAddress, port: state.config.port, ...withHosts(hosts) }), "Could not save the allowed names.");
  const savePort = () => {
    const port = Number(portDraft);
    if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
      toast("Choose a port from 1024 to 65535.", { variant: "warning" });
      setPortDraft(String(state.config.port));
      return;
    }
    if (port !== state.config.port) void configure(state.config.enabled, selectedAddress, port);
  };
  const secondsLeft = state.pairing ? Math.max(0, Math.round((state.pairing.expiresAt - now) / 1000)) : 0;

  return (
    <div className="space-y-8" data-testid="settings-remote-control">
      <RemoteEnvironmentLimitSubsection />
      <SettingsSubsection
        title="Connection"
        description="See your tasks, read conversations, reply, stop tasks, approve once and start tasks in projects you allow, from a phone or another browser on the same network or Tailscale. Orvlet serves this itself over HTTPS; nothing goes through a relay. Paired devices cannot browse files, change settings or open a terminal unless you turn those pages on for that device below, and high-risk approvals still need this Mac."
      >
        <SwitchRow
          label="Allow remote control"
          description={state.running && state.url ? `Listening at ${state.url}` : "Off. Nothing listens for devices. Turning this on checks encrypted storage; macOS may ask for Keychain permission."}
          checked={state.config.enabled}
          disabled={busy || (!state.config.enabled && !selectedAddress)}
          testId="settings-remote-control-enabled"
          onChange={(checked) => configure(checked, selectedAddress, state.config.port)}
        />
        <SettingsRow
          label="Network"
          description="Only the address you choose is used. Every-interface addresses are never used."
          controlLayout="wide"
          control={
            <Select
              value={selectedAddress ?? ""}
              disabled={busy || state.interfaces.length === 0}
              onValueChange={(address) => void configure(state.config.enabled, address, state.config.port)}
            >
              <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Network address" data-testid="settings-remote-control-address">
                <SelectValue placeholder="No usable address" />
              </SelectTrigger>
              <SelectContent>
                {state.interfaces.map((option) => (
                  <SelectItem key={option.address} value={option.address}>
                    {`${KIND_LABEL[option.kind]}: ${option.address} (${option.interfaceName})`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        <SettingsRow
          label="Port"
          control={
            <Input
              inputMode="numeric"
              aria-label="Port"
              value={portDraft}
              disabled={busy}
              data-testid="settings-remote-control-port"
              onChange={(event) => setPortDraft(event.target.value)}
              onBlur={savePort}
              onKeyDown={(event) => {
                if (event.key === "Enter") savePort();
              }}
            />
          }
        />
        {state.running ? <RemoteControlAllowedHostsRow hosts={state.config.allowedHosts ?? []} busy={busy} onSave={saveAllowedHosts} /> : null}
        <RemoteControlTailscaleRows
          state={state}
          busy={busy}
          onToggle={platform?.setRemoteControlTailscaleHttps ? (checked) => void run(() => platform.setRemoteControlTailscaleHttps?.(checked), "Could not change Tailscale HTTPS.") : undefined}
        />
        <RemoteControlPreviewTunnelRow state={state} busy={busy} />
        {state.blockedByAdministrator ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle" role="status" data-testid="settings-remote-control-managed">
            Not allowed by your administrator. Orvlet listens on this Mac only and paired devices are removed.
          </p>
        ) : null}
        {state.error ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle" role="status" data-testid="settings-remote-control-error">
            {state.error}
            {state.config.enabled && !state.running ? (
              <Button variant="link" className="ml-2 h-auto p-0" onClick={() => void configure(true, selectedAddress, state.config.port)}>
                Try again
              </Button>
            ) : null}
          </p>
        ) : null}
        {state.fingerprint ? (
          <SettingsRow
            label="Certificate fingerprint (SHA-256)"
            description={<code className="break-all text-ui-sm">{state.fingerprint}</code>}
            control={null}
          />
        ) : null}
      </SettingsSubsection>

      <SettingsSubsection
        title="Pair a device"
        description="Scan the QR code with the device, or open the address in its browser. Accept the certificate after checking that its SHA-256 fingerprint matches the one above, then type the code. The code works once and expires after 5 minutes."
      >
        {state.pairing ? (
          <div className="flex flex-wrap items-start gap-6 px-4 py-4" data-testid="settings-remote-control-pairing">
            <QrCodeImage text={state.pairing.qrText} label="QR code with the address of this Mac" testId="remote-control-qr" />
            <div className="space-y-2">
              <div className="text-ui-base text-foreground-subtle">Address</div>
              <div className="font-mono text-ui-base">{state.url}</div>
              {state.pairing.linkCeiling ? (
                <div className="text-ui-base" data-testid="settings-remote-control-link-ceiling">
                  Linking an environment, up to {state.pairing.linkCeiling} access
                </div>
              ) : null}
              <div className="text-ui-base text-foreground-subtle">Pairing code</div>
              <div className="font-mono text-ui-xl font-semibold tabular-nums" data-testid="settings-remote-control-code">
                {state.pairing.code}
              </div>
              <div className="text-ui-sm text-foreground-subtle">Expires in {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, "0")}</div>
              <Button variant="outline" disabled={busy} onClick={() => void run(() => platform.cancelRemoteControlPairing?.(), "Could not stop pairing.")}>
                Stop pairing
              </Button>
            </div>
          </div>
        ) : (
          <>
          <RemoteControlScopesPicker selected={pairScopes} onChange={setPairScopes} disabled={busy} />
          <SettingsRow
            label="Pair a device"
            description={state.pairingEndedReason ?? (state.running ? "Shows a QR code and a one-time code." : "Turn on remote control first.")}
            control={
              <Button
                // Secondary keeps a filled shape, so the button still reads as one while it is disabled.
                variant="secondary"
                size="lg"
                disabled={busy || !state.running || state.blockedByAdministrator === true}
                className="disabled:text-foreground-subtle disabled:opacity-100"
                data-testid="settings-remote-control-pair"
                onClick={() => void run(() => platform.startRemoteControlPairing?.(pairScopes), "Could not start pairing.")}
              >
                Pair a device
              </Button>
            }
          />
          </>
        )}
      </SettingsSubsection>

      <PeerEnvironmentsSubsection />

      <RemoteMcpEndpointSection
        listenerUrl={state.url}
        port={
          platform.listRemoteMcpClients && platform.revokeRemoteMcpClient
            ? {
                listRemoteMcpClients: platform.listRemoteMcpClients,
                revokeRemoteMcpClient: platform.revokeRemoteMcpClient,
                ...(platform.setRemoteMcpClientAccess ? { setRemoteMcpClientAccess: platform.setRemoteMcpClientAccess } : {}),
              }
            : undefined
        }
      />

      {state.protectedDataLoaded === false ? (
        <p className="px-4 py-3 text-ui-base text-foreground-subtle" role="status" data-testid="settings-remote-control-protected-unloaded">
          Stored device settings are still encrypted. Turn on remote control to load them; macOS may ask for Keychain permission.
        </p>
      ) : <>
      <SettingsSubsection title="Paired devices" description="A revoked device is disconnected at once and must pair again.">
        {state.devices.length === 0 ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle">No paired devices.</p>
        ) : (
          state.devices.map((device) => (
            <SettingsRow
              key={device.id}
              label={device.name}
              description={`${device.link ? `Outside agent (${device.link.access} access) · ` : ""}Paired ${formatTime(device.pairedAt)} · Last seen ${formatTime(device.lastSeenAt)} · ${(device.scopes ?? []).length} permissions: ${(device.scopes ?? []).join(", ")}`}
              control={
                <Button
                  variant="outline"
                  disabled={busy}
                  data-testid={`settings-remote-control-revoke-${device.id}`}
                  onClick={() => void run(() => platform.revokeRemoteControlDevice?.(device.id), "Could not revoke the device.")}
                >
                  Revoke
                </Button>
              }
            />
          ))
        )}
      </SettingsSubsection>

      <RemoteControlPhonePagesSubsection
        state={state}
        busy={busy}
        onChange={(deviceId, access) => void run(() => platform.setRemoteControlPhoneAccess?.(deviceId, access), "Could not change the phone pages.")}
      />

      <DeviceHostsSubsection />

      <StartProjectsSubsection
        state={state}
        busy={busy}
        onSave={(projects) =>
          void run(() => platform.setRemoteControlStartProjects?.(projects), "Could not change the projects for new tasks.")
        }
      />

      <RemoteControlArtifactSharesSubsection
        state={state}
        busy={busy}
        onStop={(shareId) => void run(() => platform.revokeRemoteControlArtifactShare?.(shareId), "Could not stop sharing.")}
      />

      <SettingsSubsection title="Recent remote activity" description="What paired devices did, newest first. Message text is not recorded.">
        {state.activity.length === 0 ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle">Nothing yet.</p>
        ) : (
          <ul className="divide-y divide-border" data-testid="settings-remote-control-activity">
            {state.activity.slice(0, 50).map((entry, index) => (
              <li key={`${entry.at}-${index}`} className="px-4 py-2 text-ui-base">
                <span className="font-medium">{entry.device}</span>{" "}
                {ACTION_LABEL[entry.action] ?? entry.action}
                {entry.taskTitle ? ` in “${entry.taskTitle}”` : ""}
                {entry.outcome === "done" ? "" : ` (${entry.outcome})`}
                <span className="ml-2 text-ui-sm text-foreground-subtle">{formatTime(entry.at)}</span>
              </li>
            ))}
          </ul>
        )}
      </SettingsSubsection>
      </>}
    </div>
  );
}
