// `/phone` (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706): Allow this chat to control a
// phone the user chooses. The Local Host owns the grant and the durable phone-local lock; this hook
// only shows them and sends the user's choice.
import { useCallback, useMemo, useState, type ReactNode } from "react";
import {
  PHONE_GRANT_DURATION_MS,
  PHONE_GRANT_MAX_ACTIONS,
  type PhoneControlConversationView,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";

export interface PhoneControlCommandInput {
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  cliSlashCommandNames: ReadonlySet<string>;
  temporary: boolean;
  activeWork: boolean;
}

/** Why `/phone` cannot open now, or null. Pure. */
export function refusePhoneControlCommand(input: { hasService: boolean; local: boolean; temporary: boolean; sessionId: string | null }): string | null {
  if (!input.sessionId) return "Send a first message, then allow phone control for this chat.";
  if (input.temporary) return "Temporary chats cannot control a phone.";
  if (!input.local || !input.hasService) return "Phone control is available only for local chats in the Orvlet desktop app.";
  return null;
}

export function usePhoneControlCommand(input: PhoneControlCommandInput): {
  appCommands: AppSlashCommand[];
  handleCommandText: (text: string, attachments: number) => "sent" | "blocked" | null;
  dialog: ReactNode;
} {
  const { sessionId, workspacePath, workspaceIdentity, remoteSessionId, cliSlashCommandNames, temporary, activeWork } = input;
  const services = useOptionalBaseWorkspaceServices();
  const local = isLocalAuthoringTarget({ ...(workspaceIdentity ? { workspaceIdentity } : {}), remoteSessionId: remoteSessionId ?? null });
  const service = local ? (services?.phoneControlService ?? null) : null;
  const available = !cliSlashCommandNames.has("phone");
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<PhoneControlConversationView | null>(null);
  const [devices, setDevices] = useState<Array<{ serial: string; state: string; model?: string }> | null>(null);
  const [platform, setPlatform] = useState<"android-adb" | "iphone-wda">("android-adb");
  const [device, setDevice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pairing, setPairing] = useState({ host: "", pairingPort: "", connectionPort: "", code: "" });
  const target = useMemo(
    () => (sessionId ? { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), sessionId } : null),
    [sessionId, workspaceIdentity, workspacePath],
  );

  const refresh = useCallback(async () => {
    if (!service || !target) return;
    setView(await service.getConversation(target));
    const listed = await service.listAndroidDevices();
    setDevices(listed.ok ? listed.devices : []);
    if (!listed.ok) setError(listed.error);
  }, [service, target]);

  const run = useCallback((): "sent" | "blocked" => {
    const refusal = refusePhoneControlCommand({ hasService: Boolean(service), local, temporary, sessionId });
    if (refusal) {
      toast(refusal);
      return "blocked";
    }
    setError(null);
    setOpen(true);
    void refresh().catch((refreshError: unknown) => setError(refreshError instanceof Error ? refreshError.message : String(refreshError)));
    return "sent";
  }, [local, refresh, service, sessionId, temporary]);

  const allow = useCallback(async () => {
    if (!service || !target || !device.trim()) return;
    if (activeWork) return setError("Wait for this task to finish or stop it before allowing phone control.");
    setBusy(true);
    setError(null);
    try {
      const result = await service.allowChat(target, { platform, device: device.trim() });
      if (!result.ok) return setError(result.error);
      setView(result.view);
      toast("Phone control allowed for this chat. It stays local-only from now on.");
    } catch (allowError) {
      setError(allowError instanceof Error ? allowError.message : String(allowError));
    } finally {
      setBusy(false);
    }
  }, [activeWork, device, platform, service, target]);

  // Wireless debugging: the one-time code goes to the Host only for `adb pair` on stdin; it is
  // cleared here right away and never stored.
  const pair = useCallback(async () => {
    if (!service) return;
    setBusy(true);
    setError(null);
    const request = {
      host: pairing.host.trim(),
      pairingPort: Number(pairing.pairingPort),
      connectionPort: Number(pairing.connectionPort),
      pairingCode: pairing.code.trim(),
    };
    setPairing((previous) => ({ ...previous, code: "" }));
    try {
      const result = await service.pairAndroidWireless(request);
      if (!result.ok) return setError(result.error);
      setDevice(result.serial);
      await refresh();
    } catch (pairError) {
      setError(pairError instanceof Error ? pairError.message : String(pairError));
    } finally {
      setBusy(false);
    }
  }, [pairing, refresh, service]);

  const disconnect = useCallback(async () => {
    if (!service || !target) return;
    setBusy(true);
    try {
      setView(await service.disconnectChat(target));
    } finally {
      setBusy(false);
    }
  }, [service, target]);

  const handleCommandText = useCallback(
    (text: string, attachments: number): "sent" | "blocked" | null => {
      if (!available || !/^\/phone\s*$/iu.test(text.trim())) return null;
      if (attachments > 0) {
        toast("/phone does not take attachments.");
        return "blocked";
      }
      return run();
    },
    [available, run],
  );

  const appCommands = useMemo<AppSlashCommand[]>(
    () =>
      available && sessionId && !temporary && service
        ? [
            {
              value: "phone",
              description: "Allow this chat to control your Android phone or iPhone for 15 minutes (keeps the chat local-only)",
              keywords: ["phone", "android", "iphone", "adb", "device", "allow this chat"],
              run: () => void run(),
            },
          ]
        : [],
    [available, run, service, sessionId, temporary],
  );

  const minutes = Math.round(PHONE_GRANT_DURATION_MS / 60_000);
  const grant = view?.grant;
  const dialog = (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-lg gap-4" data-testid="phone-control-dialog">
        <DialogHeader>
          <DialogTitle>Phone control</DialogTitle>
          <DialogDescription>
            Allow this chat to read and control one phone for {minutes} minutes or {PHONE_GRANT_MAX_ACTIONS} actions, whichever
            comes first. Every action asks you first. Once allowed, this chat and its forks stay local-only for good: no cloud
            models, external agents, web search, plugins, hooks or other chats can see it.
          </DialogDescription>
        </DialogHeader>
        {view?.phoneLocalOnly ? (
          <p className="text-ui-sm text-foreground" data-testid="phone-control-locked">
            This chat is phone-local.
            {grant
              ? ` Allowed on ${grant.device}: ${grant.actionsRemaining} actions left until ${new Date(grant.expiresAt).toLocaleTimeString()}${grant.pausedForUnchanged ? " (paused after three unchanged screens)" : ""}.`
              : " No phone is connected now."}
          </p>
        ) : null}
        {!grant ? (
          <div className="space-y-2">
            <div className="flex gap-2">
              <Button type="button" size="sm" variant={platform === "android-adb" ? "selected" : "outline"} onClick={() => { setPlatform("android-adb"); setDevice(""); }}>
                Android (adb)
              </Button>
              <Button type="button" size="sm" variant={platform === "iphone-wda" ? "selected" : "outline"} onClick={() => { setPlatform("iphone-wda"); setDevice(""); }}>
                iPhone (WebDriverAgent)
              </Button>
            </div>
            {platform === "android-adb" ? (
              <div className="space-y-1" data-testid="phone-control-android">
                {devices && devices.length === 0 ? (
                  <p className="text-ui-sm text-foreground-subtle">
                    No Android device found by adb. Connect the phone by USB with USB debugging on, or pair it with Wireless debugging.
                  </p>
                ) : null}
                {(devices ?? []).map((entry) => (
                  <Button
                    key={entry.serial}
                    type="button"
                    size="sm"
                    variant={device === entry.serial ? "selected" : "outline"}
                    disabled={entry.state !== "device"}
                    onClick={() => setDevice(entry.serial)}
                  >
                    {entry.model ?? entry.serial} ({entry.state})
                  </Button>
                ))}
                <details className="text-ui-sm" data-testid="phone-control-pair">
                  <summary className="cursor-pointer text-foreground-subtle">Pair over Wireless debugging (Android 11+)</summary>
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    <Input aria-label="Phone IP address" placeholder="192.168.1.20" value={pairing.host} onChange={(event) => setPairing({ ...pairing, host: event.target.value })} />
                    <Input aria-label="Pairing code" placeholder="6-digit code" inputMode="numeric" autoComplete="off" value={pairing.code} onChange={(event) => setPairing({ ...pairing, code: event.target.value })} />
                    <Input aria-label="Pairing port" placeholder="Pairing port" inputMode="numeric" value={pairing.pairingPort} onChange={(event) => setPairing({ ...pairing, pairingPort: event.target.value })} />
                    <Input aria-label="Connection port" placeholder="Connection port" inputMode="numeric" value={pairing.connectionPort} onChange={(event) => setPairing({ ...pairing, connectionPort: event.target.value })} />
                  </div>
                  <Button type="button" size="sm" className="mt-2" variant="outline" disabled={busy} onClick={() => void pair()}>
                    Pair and connect
                  </Button>
                </details>
              </div>
            ) : (
              <Input
                value={device}
                onChange={(event) => setDevice(event.target.value)}
                placeholder="http://127.0.0.1:8100"
                aria-label="WebDriverAgent URL"
                data-testid="phone-control-wda-url"
              />
            )}
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive" data-testid="phone-control-error">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          {grant ? (
            <Button type="button" variant="outline" disabled={busy} onClick={() => void disconnect()} data-testid="phone-control-disconnect">
              Disconnect phone
            </Button>
          ) : (
            <Button type="button" disabled={busy || !device.trim()} onClick={() => void allow()} data-testid="phone-control-allow">
              Allow this chat
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  return { appCommands, handleCommandText, dialog };
}
