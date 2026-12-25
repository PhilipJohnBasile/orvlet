/**
 * Model library → Engine → Share on the local network (specs/orvlet-engine-lan-sharing.md). Off by
 * default. While on, devices on the network use the loaded model with the LAN key; the engine
 * refuses everything else. The key reaches this page only when the user presses Copy key.
 */
import { useBackgroundActivity } from "@/hooks/useBackgroundActivity.js";
import { useCallback, useEffect, useState } from "react";
import { CopyIcon, DownloadIcon, KeyRoundIcon, Loader2Icon, RefreshCwIcon, ShieldCheckIcon, SquareIcon } from "lucide-react";
import {
  DEFAULT_ORVLET_ENGINE_LAN_SETTINGS,
  orvletEngineLanBaseUrl,
  type OrvletEngineLanView,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { ENGINE_MONITOR_POLL_MS, lanAdvertiseNote, lanClientText, lanPortNote } from "./engineMonitorShared.js";
import { EngineLanNamedKeys } from "./EngineLanNamedKeys.row2369.js";
import { EngineLanPasskeySection } from "./EngineLanPasskeySection.row1515.js";

const KIND_LABEL = { lan: "Local network", tailscale: "Tailscale" } as const;

export const LAN_SHARING_WARNING =
  "Anyone on this network who has the key can use the loaded model. Traffic is not encrypted: the key, prompts and answers cross the network in plain text. Share only on a network you trust, or over Tailscale.";

export const LAN_SHARING_HTTPS_NOTE =
  "Anyone on this network who has the key can use the loaded model. Traffic is encrypted with a certificate this Mac made for itself: devices must install it or check its fingerprint, and many apps cannot, so HTTP stays available. Share only on a network you trust. Devices must reach this Mac on the network that owns this address; a virtual machine or Internet Sharing client on this Mac should use the address of its own network.";

export function EngineLanSharingCard({ active, visible }: { active: boolean; visible: boolean }) {
  const { providerSettingsService } = useServices();
  const [view, setView] = useState<OrvletEngineLanView | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [address, setAddress] = useState<string | null>(null);
  const [portDraft, setPortDraft] = useState(String(DEFAULT_ORVLET_ENGINE_LAN_SETTINGS.port));
  const [advertise, setAdvertise] = useState(DEFAULT_ORVLET_ENGINE_LAN_SETTINGS.advertise);
  const [advertiseOpenAI, setAdvertiseOpenAI] = useState(DEFAULT_ORVLET_ENGINE_LAN_SETTINGS.advertiseOpenAI);
  const [https, setHttps] = useState(false);
  // A minted passkey session token (row 1515): memory only, attached to Start and Copy key.
  const [passkeySessionToken, setPasskeySessionToken] = useState<string | null>(null);
  const platform = useOptionalPlatform();
  const [now, setNow] = useState(() => Date.now() / 1000);

  const apply = useCallback((next: OrvletEngineLanView, adoptSettings: boolean) => {
    setView(next);
    setNow(Date.now() / 1000);
    if (adoptSettings) {
      // Nothing is preselected in the stored settings; the first local network address is only suggested.
      setAddress(next.settings.address ?? next.interfaces[0]?.address ?? null);
      setPortDraft(String(next.settings.port));
      setAdvertise(next.settings.advertise);
      setAdvertiseOpenAI(next.settings.advertiseOpenAI);
      setHttps(next.settings.https === true);
    }
  }, []);

  const read = useCallback(
    async (adoptSettings: boolean) => {
      try {
        apply(await providerSettingsService.getOrvletEngineLanSharing(), adoptSettings);
        setError(null);
      } catch (readError) {
        logger.warn("[ModelLibrary] Reading LAN sharing failed", readError);
        setError(describe(readError));
      }
    },
    [apply, providerSettingsService],
  );

  useEffect(() => {
    if (active) void read(true);
  }, [active, read]);

  // While sharing, the client list refreshes with the monitor's cadence, only while the tab is shown.
  const sharing = view?.status.enabled === true;
  // The background activity profile sets this health refresh and pauses it (specs/background-activity.md).
  const healthMs = useBackgroundActivity().healthMs;
  useEffect(() => {
    if (!active || !visible || !sharing || error || healthMs === null) return;
    const timer = setInterval(() => void read(false), Math.max(ENGINE_MONITOR_POLL_MS, healthMs));
    return () => clearInterval(timer);
  }, [active, visible, sharing, error, read, healthMs]);

  const run = async (work: () => Promise<OrvletEngineLanView>, done?: string) => {
    setBusy(true);
    try {
      apply(await work(), false);
      setError(null);
      if (done) toast(done);
    } catch (actionError) {
      logger.warn("[ModelLibrary] LAN sharing action failed", actionError);
      toast(describe(actionError), { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const start = () => {
    const port = Number(portDraft);
    if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
      toast("Choose a port from 1024 to 65535.", { variant: "warning" });
      return;
    }
    if (!address) {
      toast("Choose the network address to share on.", { variant: "warning" });
      return;
    }
    void run(() =>
      providerSettingsService.startOrvletEngineLanSharing({
        address,
        port,
        advertise,
        advertiseOpenAI,
        https,
        ...(view?.passkey?.enabled && passkeySessionToken ? { passkeySessionToken } : {}),
      }),
    );
  };
  const stop = () => void run(() => providerSettingsService.stopOrvletEngineLanSharing(), "Stopped sharing on the network.");

  const copyKey = async () => {
    try {
      const key = await providerSettingsService.getOrvletEngineLanKey(
        view?.passkey?.enabled ? (passkeySessionToken ?? undefined) : undefined,
      );
      await navigator.clipboard.writeText(key);
      toast("LAN key copied.");
    } catch (copyError) {
      logger.warn("[ModelLibrary] Copying the LAN key failed", copyError);
      toast(describe(copyError), { variant: "warning" });
    }
  };

  const exportCertificate = async () => {
    try {
      const pem = await providerSettingsService.getOrvletEngineLanCertificate();
      const data = new TextEncoder().encode(pem);
      const name = "orvlet-engine-certificate.pem";
      if (platform?.saveFile) {
        const result = await platform.saveFile({ data: data.buffer as ArrayBuffer, suggestedName: name });
        if (result.canceled) return;
        if (!result.success) throw new Error(result.error || "The certificate could not be saved.");
        toast(`Saved to ${result.path}`);
        return;
      }
      const url = URL.createObjectURL(new Blob([data], { type: "application/x-pem-file" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      URL.revokeObjectURL(url);
    } catch (exportError) {
      logger.warn("[ModelLibrary] Exporting the sharing certificate failed", exportError);
      toast(describe(exportError), { variant: "warning" });
    }
  };

  if (!view) {
    return (
      <SettingsGroupCard>
        <div className="px-4 py-3" data-testid="engine-lan-sharing">
          {error ? (
            <div className="flex flex-wrap items-center gap-2" role="alert">
              <p className="text-ui-sm text-destructive">{error}</p>
              <Button type="button" size="sm" variant="outline" onClick={() => void read(true)}>
                <RefreshCwIcon aria-hidden="true" />
                Retry
              </Button>
            </div>
          ) : (
            <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
              <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
              Reading sharing settings…
            </p>
          )}
        </div>
      </SettingsGroupCard>
    );
  }

  const status = view.status;
  const url = orvletEngineLanBaseUrl(status);
  const portNote = lanPortNote(status);
  const advertiseNote = lanAdvertiseNote(status);

  return (
    <SettingsGroupCard>
      <div data-testid="engine-lan-sharing">
        <SwitchRow
          label="Share on the local network"
          description={
            sharing && url
              ? `Devices use ${url} with the LAN key.${portNote ? ` ${portNote}` : ""}`
              : "Off. Nothing listens on the network. Other devices could use the model loaded in the Orvlet Engine, with a separate key."
          }
          checked={sharing}
          disabled={busy || (!sharing && !address)}
          testId="engine-lan-sharing-switch"
          onChange={(checked) => (checked ? start() : stop())}
        />
        {advertiseNote ? (
          <div className="border-t border-border px-4 py-3">
            <p className="text-ui-sm text-warning" role="alert" data-testid="engine-lan-sharing-advertise-error">
              {advertiseNote}
            </p>
          </div>
        ) : null}
        <div className="border-t border-border px-4 py-3">
          <p className="text-ui-sm text-warning" role="note" data-testid="engine-lan-sharing-warning">
            {(sharing ? status.scheme === "https" : https) ? LAN_SHARING_HTTPS_NOTE : LAN_SHARING_WARNING}
          </p>
          <p className="mt-1 text-ui-xs text-foreground-subtle">
            Devices can list models, chat and embed with the loaded model only. They cannot load or unload models,
            download, read the monitor or change settings. Each device is rate limited, and client addresses are
            recorded in the engine log. macOS may ask to allow Orvlet on the local network the first time.
          </p>
        </div>
        <SettingsRow
          label="Address"
          description="Only this address is used. Every-interface addresses are never used."
          controlLayout="wide"
          control={
            <Select value={address ?? ""} disabled={busy || sharing || view.interfaces.length === 0} onValueChange={setAddress}>
              <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Sharing address" data-testid="engine-lan-sharing-address">
                <SelectValue placeholder="No local network address" />
              </SelectTrigger>
              <SelectContent>
                {view.interfaces.map((option) => (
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
          description="If it is in use, the next free port of the following nine is used."
          control={
            <Input
              inputMode="numeric"
              aria-label="Sharing port"
              value={portDraft}
              disabled={busy || sharing}
              data-testid="engine-lan-sharing-port"
              onChange={(event) => setPortDraft(event.target.value)}
            />
          }
        />
        <div className="space-y-2 border-t border-border px-4 py-3">
          <label className="flex items-center gap-2 text-ui-base text-foreground">
            <Checkbox
              checked={advertise}
              disabled={busy || sharing}
              onCheckedChange={(checked) => setAdvertise(checked === true)}
              data-testid="engine-lan-sharing-advertise"
            />
            Advertise with Bonjour (_orvlet._tcp) while sharing
          </label>
          <label className="flex items-center gap-2 text-ui-base text-foreground">
            <Checkbox
              checked={advertiseOpenAI}
              disabled={busy || sharing || !advertise}
              onCheckedChange={(checked) => setAdvertiseOpenAI(checked === true)}
              data-testid="engine-lan-sharing-advertise-openai"
            />
            Also advertise as an OpenAI-compatible server (_openai._tcp)
          </label>
          <label className="flex items-center gap-2 text-ui-base text-foreground">
            <Checkbox
              checked={https}
              disabled={busy || sharing}
              onCheckedChange={(checked) => setHttps(checked === true)}
              data-testid="engine-lan-sharing-https"
            />
            Use HTTPS with a certificate this Mac makes for itself
          </label>
        </div>
        {view.certificate || https ? (
          <SettingsRow
            label="Certificate"
            description={
              view.certificate ? (
                <span className="break-all" data-testid="engine-lan-sharing-fingerprint">
                  SHA-256 {view.certificate.fingerprint} · valid until {new Date(view.certificate.expiresAt).toLocaleDateString()}. Devices
                  install it, or check this fingerprint. Kept in a file only you can read; its passphrase is in macOS Keychain.
                </span>
              ) : (
                "Made the first time you share with HTTPS, with macOS's own OpenSSL. Nothing is added to your Keychain."
              )
            }
            controlLayout="wide"
            control={
              <div className="flex flex-wrap justify-end gap-2">
                <Button type="button" size="sm" variant="outline" disabled={busy || !view.certificate} onClick={() => void exportCertificate()}
                  data-testid="engine-lan-sharing-export-certificate">
                  <DownloadIcon aria-hidden="true" />
                  Export certificate
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  data-testid="engine-lan-sharing-regenerate-certificate"
                  onClick={() =>
                    void run(
                      () => providerSettingsService.regenerateOrvletEngineLanCertificate(),
                      "New certificate made. Devices must trust the new fingerprint.",
                    )
                  }
                >
                  <ShieldCheckIcon aria-hidden="true" />
                  Regenerate certificate
                </Button>
              </div>
            }
          />
        ) : null}
        <SettingsRow
          label="LAN key"
          description={
            view.hasKey
              ? "Stored encrypted with macOS Keychain. Devices send it as Authorization: Bearer. It is not the engine's internal token."
              : "Created the first time you share. Stored encrypted with macOS Keychain."
          }
          controlLayout="wide"
          control={
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" size="sm" variant="outline" disabled={busy || !view.hasKey} onClick={() => void copyKey()} data-testid="engine-lan-sharing-copy-key">
                <CopyIcon aria-hidden="true" />
                Copy key
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || !view.hasKey}
                data-testid="engine-lan-sharing-regenerate-key"
                onClick={() =>
                  void run(
                    () => providerSettingsService.regenerateOrvletEngineLanKey(),
                    "New LAN key created. Devices using the old key must be given the new one.",
                  )
                }
              >
                <KeyRoundIcon aria-hidden="true" />
                Regenerate key
              </Button>
            </div>
          }
        />
        <EngineLanNamedKeys namedKeys={view.namedKeys} onChanged={(next) => apply(next, false)} />
        {view.passkey ? (
          <EngineLanPasskeySection passkey={view.passkey} onSession={setPasskeySessionToken} onChanged={() => void read(false)} />
        ) : null}
        {sharing ? (
          <div className="space-y-2 border-t border-border px-4 py-3" data-testid="engine-lan-sharing-clients">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-ui-base font-medium text-foreground">Devices during this share</span>
              <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={stop} data-testid="engine-lan-sharing-stop">
                <SquareIcon aria-hidden="true" />
                Stop sharing
              </Button>
            </div>
            {status.clients.length === 0 ? (
              <p className="text-ui-sm text-foreground-subtle">No device has connected yet.</p>
            ) : (
              <ul className="space-y-1 font-mono text-ui-sm text-foreground">
                {status.clients.map((client) => (
                  <li key={client.address} data-testid="engine-lan-sharing-client">
                    {lanClientText(client, now)}
                    <span className="text-foreground-subtle"> · last seen {new Date(client.lastSeen * 1000).toLocaleTimeString()}</span>
                  </li>
                ))}
              </ul>
            )}
            {status.advertised.length > 0 ? (
              <p className="text-ui-xs text-foreground-subtle">Advertised with Bonjour as {status.advertised.join(" and ")}.</p>
            ) : null}
          </div>
        ) : null}
      </div>
    </SettingsGroupCard>
  );
}
