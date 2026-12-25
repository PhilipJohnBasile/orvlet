// Compact List-view card and route row for one saved peer environment (specs/peer-environments.md).
import { useState } from "react";
import {
  PLACEMENT_PREFERENCES,
  ROUTE_KINDS,
  routeLabel,
  type DelegationRecord,
  type LinkAccessMode,
  type PeerEnvironmentsAction,
  type PeerEnvironmentsState,
  type PeerEnvironmentView,
  type PeerRouteView,
  type PlacementPreference,
  type RouteKind,
} from "@orvlet/shared/peer-environments";
import type { PeerPortForward } from "@orvlet/shared/preview-tunnel";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { DelegationBox, PeerSourceControlRow } from "@/settings/PeerEnvironmentsTools.js";
import { PeerPortForwardingSection } from "@/settings/PeerPortForwardingSection.js";

const KIND_LABEL: Record<RouteKind, string> = {
  lan: "Local network",
  tailscale: "Tailscale",
  vpn: "Other VPN",
  public: "Public URL",
  ssh: "SSH forward",
  relay: "Your relay",
};

export const LINK_LABEL: Record<LinkAccessMode, string> = {
  full: "Full: can change any thread",
  limited: "Limited: only threads the link started, no setup scripts",
  read: "Read only",
};

const PLACEMENT_LABEL: Record<PlacementPreference, string> = {
  normal: "Normal",
  prefer: "Prefer",
  less: "Less often",
  manual: "Manual only",
};

function when(at: number | undefined): string {
  return at ? new Date(at).toLocaleTimeString() : "never";
}

function RouteRow({
  environment,
  route,
  index,
  count,
  busy,
  act,
}: {
  environment: PeerEnvironmentView;
  route: PeerRouteView;
  index: number;
  count: number;
  busy: boolean;
  act: (action: PeerEnvironmentsAction) => void;
}) {
  const [open, setOpen] = useState(false);
  const status = route.inUse ? "In use" : route.lastError ? `Not answering: ${route.lastError}` : route.lastOkAt ? "Answers" : "Not checked";
  return (
    <div className="border-t border-border px-4 py-2" data-testid={`peer-route-${route.id}`} data-in-use={route.inUse ? "true" : "false"}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 text-ui-base">
          <span className="font-mono">{routeLabel(route)}</span>{" "}
          <span className="text-foreground-subtle">
            {KIND_LABEL[route.kind]}
            {route.source === "learned" ? " · learned" : ""}
          </span>{" "}
          <span data-testid={`peer-route-status-${route.id}`} className={route.inUse ? "font-medium" : "text-foreground-subtle"}>
            {status}
          </span>
        </span>
        <Button variant="outline" size="sm" disabled={busy || index === 0} aria-label="Move route up" data-testid={`peer-route-up-${route.id}`} onClick={() => act({ type: "moveRoute", environmentId: environment.id, routeId: route.id, direction: -1 })}>
          Up
        </Button>
        <Button variant="outline" size="sm" disabled={busy || index === count - 1} aria-label="Move route down" data-testid={`peer-route-down-${route.id}`} onClick={() => act({ type: "moveRoute", environmentId: environment.id, routeId: route.id, direction: 1 })}>
          Down
        </Button>
        <Button variant="outline" size="sm" onClick={() => setOpen((value) => !value)} data-testid={`peer-route-inspect-${route.id}`}>
          {open ? "Hide" : "Inspect"}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={busy || route.source === "learned"}
          title={route.source === "learned" ? "A learned route follows the host's addresses; remove the route that taught it." : undefined}
          data-testid={`peer-route-remove-${route.id}`}
          onClick={() => act({ type: "removeRoute", environmentId: environment.id, routeId: route.id })}
        >
          Remove
        </Button>
      </div>
      {open ? (
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-ui-sm text-foreground-subtle" data-testid={`peer-route-details-${route.id}`}>
          <dt>Address</dt>
          <dd className="font-mono">{routeLabel(route)}</dd>
          <dt>Kind</dt>
          <dd>{KIND_LABEL[route.kind]}</dd>
          <dt>Source</dt>
          <dd>{route.source === "learned" ? "Learned from a working connection" : "Added by you"}</dd>
          <dt>Last answered</dt>
          <dd>{when(route.lastOkAt)}</dd>
          <dt>Last failure</dt>
          <dd>{route.lastFailAt ? `${when(route.lastFailAt)}${route.lastError ? ` · ${route.lastError}` : ""}` : "none"}</dd>
          <dt>Permissions</dt>
          <dd data-testid={`peer-route-grant-${route.id}`}>
            {route.grant
              ? `${route.grant.scopes.join(", ")}${route.grant.includesAccessManagement ? " (includes access management)" : ""}`
              : "Shown for the route in use only."}
          </dd>
        </dl>
      ) : null}
    </div>
  );
}

export function PeerEnvironmentCard({
  environment,
  state,
  busy,
  act,
  delegations,
  forwards,
}: {
  environment: PeerEnvironmentView;
  state: PeerEnvironmentsState;
  busy: boolean;
  act: (action: PeerEnvironmentsAction) => void;
  delegations: DelegationRecord[];
  forwards: readonly PeerPortForward[];
}) {
  const [address, setAddress] = useState("");
  const [kind, setKind] = useState<RouteKind>("lan");
  return (
    <div className="border-t border-border" data-testid={`peer-environment-${environment.id}`}>
      <SettingsRow
        label={environment.name}
        description={
          environment.connected
            ? `Connected${environment.hostName ? ` to ${environment.hostName}` : ""}`
            : environment.error ?? "Not connected"
        }
        control={
          <div className="flex gap-2">
            <Button variant="outline" disabled={busy} data-testid={`peer-environment-reconnect-${environment.id}`} onClick={() => act({ type: "reconnect", environmentId: environment.id })}>
              Reconnect
            </Button>
            <Button variant="outline" disabled={busy} data-testid={`peer-environment-remove-${environment.id}`} onClick={() => act({ type: "remove", environmentId: environment.id })}>
              Remove
            </Button>
          </div>
        }
      />
      {environment.link ? (
        <SettingsRow
          label="Link"
          description={`${environment.link.state === "active" ? "Active" : environment.link.state === "expired" ? "Expired" : "Revoked"} · ${LINK_LABEL[environment.link.access]} · expires ${new Date(environment.link.expiresAt).toLocaleDateString()}`}
          control={
            environment.link.state === "active" ? (
              <div className="flex gap-2">
                <Button variant="outline" disabled={busy || !environment.connected} data-testid={`peer-environment-renew-link-${environment.id}`} onClick={() => act({ type: "renewLink", environmentId: environment.id })}>
                  Renew
                </Button>
                <Button variant="outline" disabled={busy} data-testid={`peer-environment-revoke-link-${environment.id}`} onClick={() => act({ type: "revokeLink", environmentId: environment.id })}>
                  Revoke link
                </Button>
              </div>
            ) : null
          }
        />
      ) : null}
      <div className="px-4 pb-1 text-ui-sm text-foreground-subtle">Routes are tried in this order. Earlier routes are checked again on a network change, when you return to the app, and at most once a minute.</div>
      {environment.routes.map((route, index) => (
        <RouteRow key={route.id} environment={environment} route={route} index={index} count={environment.routes.length} busy={busy} act={act} />
      ))}
      <div className="flex flex-wrap items-center gap-2 px-4 py-2">
        <Input
          aria-label="New route address"
          placeholder="host:port"
          className="min-w-48 flex-1"
          value={address}
          data-testid={`peer-add-route-address-${environment.id}`}
          onChange={(event) => setAddress(event.target.value)}
        />
        <Select value={kind} onValueChange={(value) => setKind(value as RouteKind)}>
          <SelectTrigger size="lg" aria-label="Route kind" className="w-44 justify-between">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ROUTE_KINDS.map((option) => (
              <SelectItem key={option} value={option}>
                {KIND_LABEL[option]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          variant="secondary"
          disabled={busy || address.trim() === ""}
          data-testid={`peer-add-route-${environment.id}`}
          onClick={() => {
            act({ type: "addRoute", environmentId: environment.id, address, kind });
            setAddress("");
          }}
        >
          Add route
        </Button>
      </div>
      <PeerPortForwardingSection environment={environment} forwards={forwards} busy={busy} />
      <PeerSourceControlRow environment={environment} act={act} />
      <DelegationBox environment={environment} records={delegations} act={act} busy={busy} />
      {state.autoBalance ? (
        <SettingsRow
          label="Placement of new threads"
          description="Used only for new drafts; an existing thread never moves."
          control={
            <Select value={environment.placement} onValueChange={(value) => act({ type: "setPlacement", environmentId: environment.id, preference: value as PlacementPreference })}>
              <SelectTrigger size="lg" aria-label="Placement" className="w-44 justify-between" data-testid={`peer-placement-${environment.id}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PLACEMENT_PREFERENCES.map((option) => (
                  <SelectItem key={option} value={option}>
                    {PLACEMENT_LABEL[option]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
      ) : null}
    </div>
  );
}
