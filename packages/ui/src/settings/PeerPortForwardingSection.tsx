// Settings → Remote control → Environments → Forwarded ports (specs/preview-loopback-tunnel.md).
// Single owner is Main's LoopbackTunnelManager; this view reads and sends commands via IPlatformService.
import { useState } from "react";
import type { PeerEnvironmentView } from "@orvlet/shared/peer-environments";
import { parsePreviewTunnelPort, PREVIEW_TUNNEL_REQUIRED_SCOPE, type PeerPortForward } from "@orvlet/shared/preview-tunnel";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

function cleanIpcError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  return error.message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/u, "") || fallback;
}

export function PeerPortForwardingSection({
  environment,
  forwards,
  busy,
}: {
  environment: PeerEnvironmentView;
  forwards: readonly PeerPortForward[];
  busy: boolean;
}) {
  const platform = useOptionalPlatform();
  const [portDraft, setPortDraft] = useState("");
  const [urlDraft, setUrlDraft] = useState("");
  const [working, setWorking] = useState(false);

  if (!platform?.openPeerPortForward || !platform?.closePeerPortForward) return null;

  const activeRoute = environment.routes.find((route) => route.inUse);
  const grantedScopes = activeRoute?.grant?.scopes;
  const lacksScope = Boolean(grantedScopes && !grantedScopes.includes(PREVIEW_TUNNEL_REQUIRED_SCOPE));
  const mine = forwards.filter((forward) => forward.environmentId === environment.id);
  const parsedPort = parsePreviewTunnelPort(portDraft);
  const disabled = busy || working || !environment.connected || lacksScope;

  const handleOpen = async () => {
    if (parsedPort === null) {
      toast("Choose a remote port from 1 to 65535.", { variant: "warning" });
      return;
    }
    setWorking(true);
    try {
      const opened = await platform.openPeerPortForward!({
        environmentId: environment.id,
        remotePort: parsedPort,
      });
      setPortDraft("");
      toast(`Forwarding localhost:${opened.remotePort} to ${opened.localUrl}.`);
    } catch (error) {
      logger.warn("[preview-tunnel] open port forward failed", error);
      toast(cleanIpcError(error, "Could not forward that port."), { variant: "warning" });
    } finally {
      setWorking(false);
    }
  };

  const handleMapUrl = async () => {
    const trimmed = urlDraft.trim();
    if (!trimmed || !platform?.mapPeerPreviewUrl) return;
    setWorking(true);
    try {
      const mapped = await platform.mapPeerPreviewUrl({
        environmentId: environment.id,
        url: trimmed,
      });
      setUrlDraft("");
      toast(`Mapped ${trimmed} to ${mapped.url}.`);
      if (platform.openExternal) {
        void platform.openExternal(mapped.url);
      }
    } catch (error) {
      logger.warn("[preview-tunnel] map peer preview URL failed", error);
      toast(cleanIpcError(error, "Could not map that remote localhost URL."), { variant: "warning" });
    } finally {
      setWorking(false);
    }
  };

  const handleClose = async (remotePort: number) => {
    setWorking(true);
    try {
      await platform.closePeerPortForward!({ environmentId: environment.id, remotePort });
    } catch (error) {
      logger.warn("[preview-tunnel] close port forward failed", error);
      toast(cleanIpcError(error, "Could not stop port forwarding."), { variant: "warning" });
    } finally {
      setWorking(false);
    }
  };

  return (
    <div
      className="space-y-2 border-t border-border px-4 py-3"
      data-testid={`peer-port-forwards-${environment.id}`}
    >
      <div className="text-ui-base font-medium text-foreground">Forwarded ports</div>
      <div className="text-ui-sm text-foreground-subtle">
        {lacksScope ? (
          <>
            Requires <span className="font-mono">{PREVIEW_TUNNEL_REQUIRED_SCOPE}</span> permission on the route in use.
          </>
        ) : (
          "Forward a loopback port from this environment onto 127.0.0.1 over the pinned HTTPS tunnel."
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label={`Remote port on ${environment.name}`}
          inputMode="numeric"
          placeholder="Remote port (e.g. 3000)"
          className="w-48"
          value={portDraft}
          disabled={disabled}
          data-testid={`peer-forward-port-input-${environment.id}`}
          onChange={(event) => setPortDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && parsedPort !== null && !disabled) {
              void handleOpen();
            }
          }}
        />
        <Button
          variant="secondary"
          size="sm"
          disabled={disabled || parsedPort === null}
          data-testid={`peer-forward-port-open-${environment.id}`}
          onClick={() => void handleOpen()}
        >
          Forward port
        </Button>
      </div>
      {platform.mapPeerPreviewUrl ? (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-label={`Remote localhost URL on ${environment.name}`}
            placeholder="http://localhost:3000/path"
            className="min-w-56 flex-1 font-mono"
            value={urlDraft}
            disabled={disabled}
            data-testid={`peer-forward-url-input-${environment.id}`}
            onChange={(event) => setUrlDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && urlDraft.trim() && !disabled) {
                void handleMapUrl();
              }
            }}
          />
          <Button
            variant="outline"
            size="sm"
            disabled={disabled || !urlDraft.trim()}
            data-testid={`peer-forward-url-open-${environment.id}`}
            onClick={() => void handleMapUrl()}
          >
            Open remote URL
          </Button>
        </div>
      ) : null}
      {mine.length > 0 ? (
        <ul className="space-y-1.5" data-testid={`peer-forward-list-${environment.id}`}>
          {mine.map((forward) => (
            <li
              key={`${forward.environmentId}:${forward.remotePort}`}
              className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface px-3 py-1.5"
              data-testid={`peer-forward-item-${environment.id}-${forward.remotePort}`}
            >
              <span className="min-w-0 flex-1 font-mono text-ui-sm text-foreground">
                localhost:{forward.remotePort} → {forward.localUrl}
              </span>
              {platform.openExternal ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={working}
                  data-testid={`peer-forward-open-url-${environment.id}-${forward.remotePort}`}
                  onClick={() => void platform.openExternal?.(forward.localUrl)}
                >
                  Open
                </Button>
              ) : null}
              <Button
                variant="outline"
                size="sm"
                disabled={working}
                data-testid={`peer-forward-stop-${environment.id}-${forward.remotePort}`}
                onClick={() => void handleClose(forward.remotePort)}
              >
                Stop
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
