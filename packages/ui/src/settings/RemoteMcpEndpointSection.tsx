import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { RemoteMcpAccessControls } from "@/settings/RemoteMcpAccessControls.js";
import type { PeerEnvironmentView } from "@orvlet/shared/peer-environments";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import {
  describeRemoteMcpApprover,
  remoteMcpEndpointEntries,
  type RemoteMcpClientsPort,
  type RemoteMcpClientView,
} from "@/settings/remoteMcpEndpoint.js";

/**
 * Settings → Remote control → MCP endpoint (specs/remote-mcp-oauth.md): each environment's MCP URL
 * (the route in use plus /mcp) with Copy, and the approved MCP clients of this Mac with Revoke.
 */

function formatTime(at: number | null): string {
  return at ? new Date(at).toLocaleString() : "Never";
}

/**
 * Loads and revokes approved clients through the injected port; one owner of the list. Keyed by the
 * port's functions, so a caller may pass a fresh object on every render without refetching.
 */
export function useRemoteMcpClients(port: RemoteMcpClientsPort | undefined) {
  const [clients, setClients] = useState<RemoteMcpClientView[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const list = port?.listRemoteMcpClients;
  const revokeClient = port?.revokeRemoteMcpClient;
  const setAccessPort = port?.setRemoteMcpClientAccess;
  const owner = useRef({ list, revokeClient }); owner.current = { list, revokeClient };
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    if (!list || owner.current.list !== list) return;
    const request = ++generation.current;
    setLoading(true); setProblem(null);
    try {
      const next = await list();
      if (request === generation.current && owner.current.list === list) setClients(next);
    } catch {
      if (request === generation.current && owner.current.list === list) {
        logger.warn("[remote-mcp] client list failed");
        setProblem("Could not load approved MCP clients. Try Refresh.");
      }
    } finally {
      if (request === generation.current && owner.current.list === list) setLoading(false);
    }
  }, [list]);
  useEffect(() => {
    setClients(null); setBusy(false);
    void refresh();
    return () => { generation.current++; };
  }, [refresh]);
  const revoke = useCallback((grantId: string) => {
    if (!revokeClient || owner.current.revokeClient !== revokeClient) return;
    const request = ++generation.current;
    setBusy(true); setProblem(null);
    void revokeClient(grantId).then((next) => {
      if (request === generation.current && owner.current.revokeClient === revokeClient) setClients(next);
    }).catch(() => {
      if (request !== generation.current || owner.current.revokeClient !== revokeClient) return;
      logger.warn("[remote-mcp] revoke failed");
      setProblem("Could not revoke the MCP client.");
      toast("Could not revoke the MCP client.", { variant: "warning" });
    }).finally(() => {
      if (request === generation.current && owner.current.revokeClient === revokeClient) setBusy(false);
    });
  }, [revokeClient]);
  const setAccess = useCallback((grantId: string, access: { mode: "read" | "supervised" | "full"; workspaces: string[] }) => {
    if (!setAccessPort) return;
    const request = ++generation.current;
    setBusy(true); setProblem(null);
    void setAccessPort(grantId, access).then((next) => {
      if (request === generation.current) setClients(next);
    }).catch(() => {
      if (request !== generation.current) return;
      logger.warn("[remote-mcp] access change failed");
      setProblem("Could not change the MCP client's access.");
      toast("Could not change the MCP client's access.", { variant: "warning" });
    }).finally(() => {
      if (request === generation.current) setBusy(false);
    });
  }, [setAccessPort]);
  return { clients, busy: busy || loading, loading, problem, refresh, revoke, setAccess, canSetAccess: setAccessPort !== undefined };
}

/**
 * Saved environments as the peer-environments owner reports them (read only; this section never
 * changes them). Used when the caller does not pass `environments`.
 */
export function usePeerEnvironmentViews(enabled: boolean): readonly PeerEnvironmentView[] {
  const platform = useOptionalPlatform();
  const [environments, setEnvironments] = useState<readonly PeerEnvironmentView[]>([]);
  useEffect(() => {
    if (!enabled || !platform?.getPeerEnvironmentsState) return;
    let disposed = false;
    void platform
      .getPeerEnvironmentsState()
      .then((state) => {
        if (!disposed) setEnvironments(state.environments);
      })
      .catch((error: unknown) => logger.warn("[remote-mcp] environments read failed", error));
    const dispose = platform.onPeerEnvironmentsStateChanged?.((state) => setEnvironments(state.environments));
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [enabled, platform]);
  return environments;
}

export function RemoteMcpEndpointSection({
  listenerUrl,
  environments,
  port,
  localName = "This Mac",
}: {
  listenerUrl: string | null | undefined;
  /** Absent: read from the platform's peer-environments state. */
  environments?: readonly PeerEnvironmentView[] | undefined;
  port?: RemoteMcpClientsPort | undefined;
  localName?: string;
}) {
  const platform = useOptionalPlatform();
  const { clients, busy, loading, problem, refresh, revoke, setAccess, canSetAccess } = useRemoteMcpClients(port);
  const reported = usePeerEnvironmentViews(environments === undefined);
  const entries = remoteMcpEndpointEntries({ localName, listenerUrl, environments: environments ?? reported });
  const copy = (url: string) => {
    const write = platform?.writeClipboardText;
    if (!write) {
      toast("Copying is not available here.", { variant: "warning" });
      return;
    }
    write(url)
      .then(() => toast("MCP URL copied."))
      .catch((error: unknown) => {
        logger.warn("[remote-mcp] copy failed", error);
        toast("Could not copy the MCP URL.", { variant: "warning" });
      });
  };

  return (
    <>
      <SettingsSubsection
        title="MCP endpoint"
        description="Outside MCP clients can connect to an environment at its MCP URL: the route this device uses plus /mcp. The first connection opens an approval page that needs a fresh pairing code or a paired browser with access management. A new client is read only until you choose Supervised or Full below and the projects it may use; an approval lasts 30 days."
      >
        <div data-testid="remote-mcp-endpoints">
          {entries.map((entry) => (
            <SettingsRow
              key={entry.key}
              label={entry.name}
              description={entry.url ? <span className="font-mono break-all" data-testid={`remote-mcp-url-${entry.key}`}>{entry.url}</span> : "Not connected"}
              control={
                <Button variant="outline" disabled={!entry.url} data-testid={`remote-mcp-copy-${entry.key}`} onClick={() => entry.url && copy(entry.url)}>
                  Copy
                </Button>
              }
            />
          ))}
        </div>
      </SettingsSubsection>
      {port ? (
        <SettingsSubsection title="Approved MCP clients" description="Revoking a client ends its access at once; it must be approved again.">
          <div className="flex justify-end px-4 py-3">
            <Button size="sm" variant="outline" disabled={busy} data-testid="remote-mcp-refresh-clients" onClick={() => void refresh()}>Refresh</Button>
          </div>
          {loading ? <p role="status" className="px-4 text-ui-base text-foreground-subtle">Loading approved clients…</p> : null}
          {problem ? <p role="alert" className="px-4 text-ui-base text-foreground-subtle">{problem}</p> : null}
          <div data-testid="remote-mcp-clients">
            {clients === null ? null : clients.length === 0 ? (
              <p className="px-4 py-3 text-ui-base text-foreground-subtle" data-testid="remote-mcp-clients-empty">
                No approved MCP clients.
              </p>
            ) : (
              clients.map((client) => (
                <Fragment key={client.grantId}>
                <SettingsRow
                  key={client.grantId}
                  label={`An app that calls itself “${client.clientName}”`}
                  description={`Returns to ${client.returnOrigin} · Approved with ${describeRemoteMcpApprover(client.approvedBy)} on ${formatTime(client.approvedAt)} · Expires ${formatTime(client.expiresAt)} · Last used ${formatTime(client.lastUsedAt)}`}
                  control={
                    <Button variant="outline" disabled={busy} data-testid={`remote-mcp-revoke-${client.grantId}`} onClick={() => revoke(client.grantId)}>
                      Revoke
                    </Button>
                  }
                />
                {canSetAccess ? <RemoteMcpAccessControls client={client} busy={busy} onChange={(access) => setAccess(client.grantId, access)} /> : null}
                </Fragment>
              ))
            )}
          </div>
        </SettingsSubsection>
      ) : null}
    </>
  );
}
