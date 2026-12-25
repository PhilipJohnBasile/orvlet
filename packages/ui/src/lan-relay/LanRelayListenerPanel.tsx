// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Start or stop one feature's listener on the user's network and show its fingerprint
// (specs/lan-member-relay.md). Main owns the listener; this panel only asks it.
import { useState } from "react";
import { LAN_RELAY_DEFAULT_PORTS, type LanRelayFeature, type LanRelaySessionView, type RemoteControlInterfaceOption } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useLanRelayStore } from "@/lan-relay/lanRelayStore.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const KIND_LABEL: Record<RemoteControlInterfaceOption["kind"], string> = {
  lan: "Local network",
  tailscale: "Tailscale",
  netbird: "NetBird",
  loopback: "This Mac only",
  address: "Address",
};

export function useLanRelaySession(feature: LanRelayFeature): LanRelaySessionView | null {
  return useLanRelayStore((store) => store.state?.sessions.find((session) => session.feature === feature) ?? null);
}

export function LanRelayListenerPanel({ feature, label }: { feature: LanRelayFeature; label: string }) {
  const platform = useOptionalPlatform();
  const state = useLanRelayStore((store) => store.state);
  const session = useLanRelaySession(feature);
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const interfaces = state?.interfaces ?? [];
  const chosen = address || interfaces.find((option) => option.kind === "lan")?.address || interfaces[0]?.address || "";
  if (!platform?.startLanRelay) return <p className="text-ui-sm text-muted-foreground">Connecting other devices is available in the desktop app.</p>;
  if (session && !session.ownedHere) return <p className="text-ui-sm text-muted-foreground">Another window is listening for this. Use that window.</p>;
  if (session) {
    return (
      <div className="flex flex-col gap-1 text-ui-sm" data-testid={`lan-relay-${feature}-listening`}>
        <span>
          Listening at <span className="font-mono">{session.url}</span>
        </span>
        <span className="text-muted-foreground">
          Fingerprint <span className="font-mono break-all">{session.fingerprint}</span>. The other person compares it with the one their invitation shows.
        </span>
        <span>{session.members.length ? `Connected: ${session.members.map((member) => member.name).join(", ")}` : "Nobody is connected."}</span>
        <div>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void platform.stopLanRelay?.(feature)}>
            Stop listening
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-ui-sm">
      <label className="flex items-center gap-2">
        {label}
        <Select value={chosen} onValueChange={(nextValue) => setAddress(nextValue)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" data-testid={`lan-relay-${feature}-address`}>
<SelectValue />
</SelectTrigger>
<SelectContent>
          {interfaces.map((option) => (
            <SelectItem value={option.address} key={option.address}>
              {`${KIND_LABEL[option.kind]}: ${option.address}`}
            </SelectItem>
          ))}
        </SelectContent>
</Select>
      </label>
      <Button
        size="sm"
        disabled={busy || !chosen}
        data-testid={`lan-relay-${feature}-start`}
        onClick={() => {
          setBusy(true);
          void platform
            .startLanRelay?.({ feature, address: chosen, port: LAN_RELAY_DEFAULT_PORTS[feature] })
            .finally(() => setBusy(false));
        }}
      >
        Start listening
      </Button>
      {state?.error ? <span className="text-destructive">{state.error}</span> : null}
    </div>
  );
}
