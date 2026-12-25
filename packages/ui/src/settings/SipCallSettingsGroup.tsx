// Settings → Voice → SIP calls (specs/sip-call-control-row1536.md). The Local Host owns the call
// state machine and verifies event signatures; this group only shows the visible state and the
// local decisions, plus the user's own SIP account connection (server, transport, user name and
// password, held by the Host for this connection only). An acknowledged transfer is labelled by
// the Host as not yet handed off.
import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useSipCall } from "@/hooks/useSipCall.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

const PHASE_LABELS: Readonly<Record<string, string>> = {
  disconnected: "Not connected",
  connecting: "Connecting…",
  registered: "Registered",
  failed: "Connection failed",
};

export function SipCallSettingsGroup() {
  const { view, unavailable, notice, decide, connect, disconnect, canConnect } = useSipCall();
  const [transferTarget, setTransferTarget] = useState("");
  const [server, setServer] = useState("");
  const [port, setPort] = useState("5060");
  const [transport, setTransport] = useState<"udp" | "tcp">("udp");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);

  if (unavailable) return null;

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      logger.warn("[sip-call] decision failed", { error: message });
      toast(message, { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSubsection
      title="SIP calls"
      description="Call control for your own SIP account, registered by this Mac's Local Host. Orvlet connects only when you press Connect, answers only when you press Accept, and opens no public listener. Audio is not carried yet: calls are signalling only."
    >
      {view ? (
        <div className="space-y-3 px-4 py-3" data-testid="settings-sip-call">
          {canConnect ? (
            <div className="space-y-2" data-testid="settings-sip-connection">
              <p className="text-ui-sm text-foreground-subtle">
                Account: <span data-testid="settings-sip-connection-phase">{PHASE_LABELS[view.connection?.phase ?? "disconnected"]}</span>
                {view.connection?.server ? ` (${view.connection.username ?? ""}@${view.connection.server}, ${view.connection.transport?.toUpperCase() ?? ""})` : ""}
              </p>
              {view.connection?.phase === "failed" && view.connection.error ? (
                <p className="text-ui-sm text-foreground-subtle">{view.connection.error}</p>
              ) : null}
              {view.connection?.phase === "registered" || view.connection?.phase === "connecting" ? (
                <Button type="button" variant="outline" disabled={busy} onClick={() => void run(() => disconnect())}>
                  Disconnect
                </Button>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Input aria-label="SIP server" placeholder="sip.example.invalid" value={server} onChange={(event) => setServer(event.target.value)} className="max-w-[12rem]" />
                  <Input aria-label="SIP port" value={port} onChange={(event) => setPort(event.target.value)} className="w-20" />
                  <Select value={transport} disabled={busy} onValueChange={(value) => setTransport(value === "tcp" ? "tcp" : "udp")}>
                    <SelectTrigger aria-label="SIP transport">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="udp">UDP</SelectItem>
                      <SelectItem value="tcp">TCP</SelectItem>
                    </SelectContent>
                  </Select>
                  <Input aria-label="SIP user name" placeholder="User name" value={username} onChange={(event) => setUsername(event.target.value)} className="max-w-[10rem]" />
                  <Input aria-label="SIP password" type="password" placeholder="Password" value={password} onChange={(event) => setPassword(event.target.value)} className="max-w-[10rem]" />
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy || !server.trim() || !username.trim() || !password}
                    onClick={() =>
                      void run(async () => {
                        await connect({ server: server.trim(), port: Number(port), transport, username: username.trim(), password });
                        setPassword("");
                      })
                    }
                  >
                    Connect
                  </Button>
                </div>
              )}
            </div>
          ) : null}
          <p className="text-ui-base text-foreground">
            <span className="font-medium" data-testid="settings-sip-call-label">{view.label}</span>
            {view.callId ? <span className="text-foreground-subtle"> ({view.callId})</span> : null}
          </p>
          {!view.configured && view.connection?.phase !== "registered" ? (
            <p className="text-ui-sm text-foreground-subtle">
              No SIP shared secret is configured on this Host, so signed events from a SIP bridge are
              refused. Connect your SIP account above, or set ORVLET_SIP_SHARED_SECRET for the Host to
              admit signed events from your own bridge.
            </p>
          ) : null}
          {notice ? <p className="text-ui-sm text-foreground-subtle">{notice}</p> : null}
          {view.connection?.events.length ? (
            <ul className="space-y-0.5 text-ui-sm text-foreground-subtle" aria-label="Recent SIP events" data-testid="settings-sip-events">
              {view.connection.events.slice(-5).map((event) => (
                <li key={`${event.at}-${event.summary}`}>
                  {event.summary}: {event.accepted ? "admitted" : `refused (${event.refusal ?? "refused"})`}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" disabled={busy || view.state !== "ringing"} onClick={() => void run(() => decide("accept"))}>
              Accept
            </Button>
            <Button type="button" variant="outline" disabled={busy || view.state !== "ringing"} onClick={() => void run(() => decide("reject"))}>
              Reject
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy || view.state === "idle" || view.state === "ended"}
              onClick={() => void run(() => decide("hang-up"))}
            >
              Hang up
            </Button>
            <Button type="button" variant="outline" disabled={busy} onClick={() => void run(() => decide("revoke"))}>
              Revoke admission
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label="Transfer target"
              placeholder="sip:person@example.invalid"
              value={transferTarget}
              onChange={(event) => setTransferTarget(event.target.value)}
              className="max-w-xs"
            />
            <Button
              type="button"
              variant="outline"
              disabled={busy || view.state !== "in-call" || !transferTarget.trim()}
              onClick={() => void run(() => decide("approve-transfer", transferTarget.trim()))}
            >
              Approve transfer
            </Button>
          </div>
        </div>
      ) : null}
    </SettingsSubsection>
  );
}
