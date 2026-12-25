import { useEffect, useRef, useState } from "react";
import { CopyIcon, Loader2Icon, RadarIcon } from "lucide-react";
import type { OrvletEngineClusterDiscoveryResult } from "@orvlet/shared/orvlet-engine-cluster-discovery";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { EngineDiscoveredProviderSetup } from "./EngineDiscoveredProviderSetup.v153Row1198.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

/** Settings → Model library → Engine: explicit peer discovery; it never joins or calls a peer. */
export function EngineClusterDiscoveryCard({
  active,
  visible,
}: {
  active: boolean;
  visible: boolean;
}) {
  const platform = useOptionalPlatform();
  const browse = platform?.discoverOrvletEnginePeers;
  const [result, setResult] = useState<OrvletEngineClusterDiscoveryResult | null>(null);
  const [loading, setLoading] = useState(false);
  const requestId = useRef(0);

  useEffect(
    () => () => {
      requestId.current += 1;
    },
    [],
  );

  const search = async () => {
    if (!browse || !active || !visible || loading) return;
    const id = ++requestId.current;
    setLoading(true);
    try {
      const next = await browse();
      if (id === requestId.current) setResult(next);
    } catch {
      if (id !== requestId.current) return;
      logger.warn("[ModelLibrary] Orvlet Engine peer discovery failed");
      toast("Orvlet could not search for Engines.", { variant: "warning" });
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  };

  const copyEndpoint = async (baseUrl: string) => {
    try {
      await navigator.clipboard.writeText(baseUrl);
      toast("Engine address copied. Its operator must provide the LAN key.");
    } catch {
      toast("Orvlet could not copy the Engine address.", { variant: "warning" });
    }
  };

  return (
    <SettingsGroupCard>
      <section className="space-y-3 px-4 py-3" data-testid="engine-cluster-discovery">
        <div>
          <h3 className="text-ui-base font-medium text-foreground">Find Orvlet Engines</h3>
          <p className="mt-1 text-ui-sm text-foreground-subtle">
            Search for local Bonjour advertisements and list online Tailscale devices. Discovery
            does not connect, authorize a device, or send it a model request.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="engine-cluster-discovery-search"
          disabled={!browse || !active || !visible || loading}
          onClick={() => void search()}
        >
          {loading ? (
            <Loader2Icon className="animate-spin" aria-hidden="true" />
          ) : (
            <RadarIcon aria-hidden="true" />
          )}
          {loading ? "Searching…" : "Find peers"}
        </Button>
        {!browse ? (
          <p className="text-ui-sm text-foreground-subtle">
            Peer discovery is available in the desktop app.
          </p>
        ) : null}
        {result?.errors.bonjour ? (
          <p
            className="text-ui-sm text-foreground-subtle"
            data-testid="engine-cluster-bonjour-state"
          >
            {result.errors.bonjour}
          </p>
        ) : null}
        {result?.errors.tailscale ? (
          <p
            className="text-ui-sm text-foreground-subtle"
            data-testid="engine-cluster-tailscale-state"
          >
            {result.errors.tailscale}
          </p>
        ) : null}
        {result && result.sources.bonjour === "available" && result.bonjourPeers.length === 0 ? (
          <p
            className="text-ui-sm text-foreground-subtle"
            data-testid="engine-cluster-bonjour-empty"
          >
            No Orvlet Engine advertisements were found on this network.
          </p>
        ) : null}
        {result &&
        result.sources.tailscale === "available" &&
        result.tailscalePeers.length === 0 ? (
          <p
            className="text-ui-sm text-foreground-subtle"
            data-testid="engine-cluster-tailscale-empty"
          >
            No online Tailscale peers were found.
          </p>
        ) : null}
        {result?.bonjourPeers.map((peer) => (
          <div
            key={peer.id}
            className="space-y-2 rounded-lg border border-border px-3 py-2"
            data-testid="engine-cluster-bonjour-peer"
          >
            <div className="min-w-0">
              <div className="break-all font-mono text-ui-sm text-foreground" title={peer.baseUrl}>
                {peer.baseUrl}
              </div>
              <div className="mt-0.5 break-words text-ui-sm text-foreground-subtle">
                {peer.displayName} · Bonjour announcement, not verified
                {peer.version ? ` · Engine ${peer.version}` : ""}
              </div>
            </div>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <EngineDiscoveredProviderSetup peer={peer} />
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void copyEndpoint(peer.baseUrl)}
                data-testid="engine-cluster-copy-endpoint"
              >
                <CopyIcon aria-hidden="true" />
                Copy address
              </Button>
            </div>
          </div>
        ))}
        {result?.tailscalePeers.map((peer) => (
          <div
            key={peer.id}
            className="rounded-lg border border-border px-3 py-2"
            data-testid="engine-cluster-tailscale-peer"
          >
            <div className="font-mono text-ui-sm text-foreground">{peer.address}</div>
            <div className="mt-0.5 break-words text-ui-sm text-foreground-subtle">
              {peer.displayName} · Tailscale device, not checked for an Orvlet Engine
            </div>
          </div>
        ))}
        {result && (result.truncated || result.unresolved > 0) ? (
          <p
            className="text-ui-sm text-foreground-subtle"
            data-testid="engine-cluster-discovery-note"
          >
            {result.truncated ? "More Bonjour devices were found than are shown. " : ""}
            {result.unresolved > 0
              ? `${result.unresolved} Bonjour ${result.unresolved === 1 ? "service could" : "services could"} not be resolved.`
              : ""}
          </p>
        ) : null}
      </section>
    </SettingsGroupCard>
  );
}
