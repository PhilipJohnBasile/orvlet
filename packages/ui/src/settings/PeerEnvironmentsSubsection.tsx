// Settings → Remote control → Environments (specs/peer-environments.md): other Orvlet apps this one
// connects to, with Topology Map and compact List views, batch & transitive linking, ordered routes,
// read-only remote thread browsing, and the Labs-gated link, balance and source-control choices.
import { useEffect, useState } from "react";
import { Link2 } from "lucide-react";
import {
  LINK_ACCESS_MODES,
  type LinkAccessMode,
  type PeerEnvironmentView,
  type PeerEnvironmentsAction,
  type PeerEnvironmentsState,
  type PeerReadOnlyThreadSummary,
  type PeerTransitiveEdge,
} from "@orvlet/shared/peer-environments";
import type { PeerPortForward } from "@orvlet/shared/preview-tunnel";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { LINK_LABEL, PeerEnvironmentCard } from "@/settings/PeerEnvironmentCard.js";
import { PeerToolsPanel, useDelegations, usePeerQuery } from "@/settings/PeerEnvironmentsTools.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { EnvironmentsMap } from "@/settings/peer-map/EnvironmentsMap.js";
import { LinkSeveralEnvironmentsDialog } from "@/settings/peer-map/LinkSeveralEnvironmentsDialog.js";

export function PeerEnvironmentsSubsection() {
  const platform = useOptionalPlatform();
  const [state, setState] = useState<PeerEnvironmentsState | null>(null);
  const [forwards, setForwards] = useState<PeerPortForward[]>([]);
  const [transitiveEdges, setTransitiveEdges] = useState<PeerTransitiveEdge[]>([]);
  const [viewMode, setViewMode] = useState<"list" | "map">("list");
  const [busy, setBusy] = useState(false);
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [linkAccess, setLinkAccess] = useState<LinkAccessMode | "none">("none");
  const [hostCeiling, setHostCeiling] = useState<LinkAccessMode>("limited");
  const [batchDialog, setBatchDialog] = useState<{ open: boolean; mode: "batch" | "transitive"; brokerId: string | null; targetLabel: string }>({
    open: false,
    mode: "batch",
    brokerId: null,
    targetLabel: "",
  });

  useEffect(() => {
    if (!platform?.getPeerEnvironmentsState) return;
    let disposed = false;
    void platform
      .getPeerEnvironmentsState()
      .then((next) => {
        if (!disposed) setState(next);
      })
      .catch((error: unknown) => logger.warn("[peer-environments] state read failed", error));
    const dispose = platform.onPeerEnvironmentsStateChanged?.((next) => setState(next));
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [platform]);

  useEffect(() => {
    if (!platform?.listPeerPortForwards) return;
    let disposed = false;
    void platform
      .listPeerPortForwards()
      .then((next) => {
        if (!disposed) setForwards(next);
      })
      .catch((error: unknown) => logger.warn("[preview-tunnel] port forwards read failed", error));
    const dispose = platform.onPeerPortForwardsChanged?.((next) => setForwards(next));
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [platform]);

  const queryFn = platform?.peerEnvironmentsQuery;
  useEffect(() => {
    if (viewMode !== "map" || !queryFn || !state?.environments.some((env) => env.connected)) return;
    let disposed = false;
    void queryFn({ type: "topologyLinks" })
      .then((result) => {
        if (!disposed && result.type === "topologyLinks") setTransitiveEdges(result.edges);
      })
      .catch((error: unknown) => logger.warn("[peer-environments] topology query failed", error));
    return () => {
      disposed = true;
    };
  }, [queryFn, state?.environments, viewMode]);

  const delegations = useDelegations(queryFn, state);
  const { run: runQuery } = usePeerQuery(queryFn);
  if (!platform?.peerEnvironmentsAct || !state) return null;

  const act = (action: PeerEnvironmentsAction) => {
    setBusy(true);
    platform
      .peerEnvironmentsAct!(action)
      .then((next) => {
        setState(next);
        if (action.type === "add") {
          setAddress("");
          setCode("");
          setName("");
        }
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/u, "") : "Could not change environments.";
        logger.warn("[peer-environments] action failed", error);
        toast(message, { variant: "warning" });
      })
      .finally(() => setBusy(false));
  };

  const handleConnectThread = (environment: PeerEnvironmentView, thread: PeerReadOnlyThreadSummary) => {
    toast(`Connected to "${thread.title}" on ${environment.name} (${thread.workspaceIdentity}).`);
  };

  return (
    <SettingsSubsection
      title="Environments"
      description="Other Orvlet apps this one connects to, over HTTPS pinned to the certificate you check. An environment can have several routes (local network, Tailscale, another VPN, a public URL, an SSH forward or a relay you run); Orvlet uses the first that answers. Nothing connects until you add one."
    >
      <div data-testid="peer-environments">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
          <SegmentedControl
            label="Environments view"
            value={viewMode}
            onValueChange={setViewMode}
            testId="peer-environments-view-toggle"
            options={[
              { value: "list", label: "List", testId: "peer-view-list" },
              { value: "map", label: "Topology map", testId: "peer-view-map" },
            ]}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy || !state.linksEnabled}
            data-testid="peer-open-link-several"
            onClick={() => setBatchDialog({ open: true, mode: "batch", brokerId: null, targetLabel: "" })}
          >
            <Link2 className="size-3.5" />
            Link several…
          </Button>
        </div>

        {viewMode === "map" ? (
          <EnvironmentsMap
            state={state}
            transitiveEdges={transitiveEdges}
            busy={busy}
            act={act}
            listRemoteThreadsReadOnly={platform.listRemoteThreadsReadOnly}
            onConnectThread={handleConnectThread}
            onOpenLinkSeveral={(brokerId, targetLabel) =>
              setBatchDialog({
                open: true,
                mode: brokerId ? "transitive" : "batch",
                brokerId: brokerId ?? null,
                targetLabel: targetLabel ?? "",
              })
            }
          />
        ) : state.environments.length === 0 ? (
          <p className="border-t border-border px-4 py-3 text-ui-base text-foreground-subtle" data-testid="peer-environments-empty">
            No environments. On the other Mac open Settings → Remote control, turn it on and press Pair a device, then paste its link and code below.
          </p>
        ) : (
          state.environments.map((environment) => (
            <PeerEnvironmentCard
              key={environment.id}
              environment={environment}
              state={state}
              busy={busy}
              act={act}
              delegations={delegations}
              forwards={forwards}
            />
          ))
        )}

        <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-3">
          <Input aria-label="Environment link" placeholder="https://192.168.1.20:47831/#fp=…" className="min-w-64 flex-[2]" value={address} data-testid="peer-add-address" onChange={(event) => setAddress(event.target.value)} />
          <Input aria-label="Pairing code" placeholder="Pairing code" className="w-40" value={code} data-testid="peer-add-code" onChange={(event) => setCode(event.target.value)} />
          <Input aria-label="Environment name" placeholder="Name (optional)" className="w-40" value={name} data-testid="peer-add-name" onChange={(event) => setName(event.target.value)} />
          {state.linksEnabled ? (
            <Select value={linkAccess} onValueChange={(value) => setLinkAccess(value as LinkAccessMode | "none")}>
              <SelectTrigger size="lg" aria-label="Link access" className="w-56 justify-between" data-testid="peer-add-link-access">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Pair as a device</SelectItem>
                {LINK_ACCESS_MODES.map((mode) => (
                  <SelectItem key={mode} value={mode}>{`Link: ${LINK_LABEL[mode]}`}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <Button
            variant="secondary"
            disabled={busy || address.trim() === "" || code.trim().length < 4}
            data-testid="peer-add"
            onClick={() => act({ type: "add", address, code, ...(name.trim() ? { name } : {}), ...(linkAccess !== "none" ? { linkAccess } : {}) })}
          >
            Add environment
          </Button>
        </div>

        {state.linksEnabled ? (
          <SettingsRow
            label="Let another Orvlet link to this one"
            description="Opens a pairing code for a linked environment. It appears below as an outside agent, and you choose the most it may do."
            control={
              <div className="flex items-center gap-2">
                <Select value={hostCeiling} onValueChange={(value) => setHostCeiling(value as LinkAccessMode)}>
                  <SelectTrigger size="lg" aria-label="Most a link may do" className="w-56 justify-between" data-testid="peer-link-ceiling">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {LINK_ACCESS_MODES.map((mode) => (
                      <SelectItem key={mode} value={mode}>{LINK_LABEL[mode]}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  variant="secondary"
                  disabled={busy || !platform.startRemoteControlPairing}
                  data-testid="peer-link-open"
                  onClick={() => {
                    setBusy(true);
                    platform.startRemoteControlPairing!([], hostCeiling).catch((error: unknown) => {
                      logger.warn("[peer-environments] link pairing failed", error);
                      toast("Turn on remote control first, then open a link code.", { variant: "warning" });
                    }).finally(() => setBusy(false));
                  }}
                >
                  Open link code
                </Button>
              </div>
            }
          />
        ) : null}
        <PeerToolsPanel state={state} act={act} query={runQuery} busy={busy} />
        <SwitchRow
          label="Environment links (Labs)"
          description="Off by default, on both machines. While off no agent starts work over a link and link codes are refused."
          checked={state.linksEnabled}
          disabled={busy}
          testId="peer-links-enabled"
          onChange={(enabled) => act({ type: "setLinksEnabled", enabled })}
        />
      </div>

      <LinkSeveralEnvironmentsDialog
        open={batchDialog.open}
        onOpenChange={(open) => setBatchDialog((current) => ({ ...current, open }))}
        state={state}
        initialMode={batchDialog.mode}
        initialBrokerId={batchDialog.brokerId}
        initialTargetLabel={batchDialog.targetLabel}
        onLinkPeer={async (action) => {
          const next = await platform.peerEnvironmentsAct!(action);
          setState(next);
        }}
        onBrokerTransitive={platform.brokerPeerTransitivePairing}
      />
    </SettingsSubsection>
  );
}
