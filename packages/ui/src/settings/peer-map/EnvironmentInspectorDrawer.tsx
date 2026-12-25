// Click-to-inspect drawer for the Machine Topology Map (specs/peer-environments.md):
// shows peer route/link details, Renew/Revoke/Reconnect controls, transitive link initiation,
// and read-only remote threads preview with an explicit one-click Connect action.
import { useCallback, useEffect, useState } from "react";
import { RefreshCw, Link2, ShieldAlert, X, PlugZap, ExternalLink } from "lucide-react";
import {
  routeLabel,
  type PeerEnvironmentView,
  type PeerEnvironmentsAction,
  type PeerReadOnlyThreadSummary,
  type RemoteThreadsReadOnlyResult,
} from "@orvlet/shared/peer-environments";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { formatExpiryCountdown, type TopologyNode } from "./environmentsMapLogic.js";

const STATUS_TONE: Record<PeerReadOnlyThreadSummary["status"], string> = {
  approval: "text-warning",
  question: "text-warning",
  running: "text-primary",
  failed: "text-destructive",
  stopped: "text-foreground-subtle",
  done: "text-success",
};

const STATUS_LABEL: Record<PeerReadOnlyThreadSummary["status"], string> = {
  approval: "Needs approval",
  question: "Waiting",
  running: "Running",
  failed: "Failed",
  stopped: "Stopped",
  done: "Done",
};

function formatTime(at: number): string {
  return at > 0 ? new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "—";
}

export interface EnvironmentInspectorDrawerProps {
  node: TopologyNode;
  environment: PeerEnvironmentView | null;
  busy: boolean;
  now: number;
  act: (action: PeerEnvironmentsAction) => void;
  listRemoteThreadsReadOnly?: (environmentId: string) => Promise<RemoteThreadsReadOnlyResult>;
  onConnectThread?: (environment: PeerEnvironmentView, thread: PeerReadOnlyThreadSummary) => void;
  onOpenTransitiveBroker?: (viaEnvironmentId: string, targetLabel?: string) => void;
  onClose: () => void;
}

export function EnvironmentInspectorDrawer({
  node,
  environment,
  busy,
  now,
  act,
  listRemoteThreadsReadOnly,
  onConnectThread,
  onOpenTransitiveBroker,
  onClose,
}: EnvironmentInspectorDrawerProps) {
  const [threadsResult, setThreadsResult] = useState<RemoteThreadsReadOnlyResult | null>(null);
  const [loadingThreads, setLoadingThreads] = useState(false);
  const [connectedThreadIds, setConnectedThreadIds] = useState<ReadonlySet<string>>(() => new Set());

  const environmentId = environment?.id ?? null;
  const isConnected = environment?.connected === true;

  const refreshThreads = useCallback(async () => {
    if (!environmentId || !listRemoteThreadsReadOnly) return;
    setLoadingThreads(true);
    try {
      const result = await listRemoteThreadsReadOnly(environmentId);
      setThreadsResult(result);
    } catch (error: unknown) {
      setThreadsResult({
        environmentId,
        environmentName: environment?.name ?? environmentId,
        readOnly: true,
        connected: isConnected,
        threads: [],
        truncated: false,
        error: error instanceof Error ? error.message : "Could not read remote threads.",
      });
    } finally {
      setLoadingThreads(false);
    }
  }, [environment?.name, environmentId, isConnected, listRemoteThreadsReadOnly]);

  useEffect(() => {
    setThreadsResult(null);
    setConnectedThreadIds(new Set());
    if (environmentId && isConnected && listRemoteThreadsReadOnly) {
      void refreshThreads();
    }
  }, [environmentId, isConnected, listRemoteThreadsReadOnly, refreshThreads]);

  const handleConnect = (thread: PeerReadOnlyThreadSummary) => {
    if (!environment) return;
    setConnectedThreadIds((prev) => new Set(prev).add(thread.threadId));
    onConnectThread?.(environment, thread);
  };

  return (
    <section
      aria-label={`Details for ${node.label}`}
      data-testid={`peer-map-inspector-${node.id}`}
      className="border-t border-border bg-surface px-4 py-3"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="truncate text-ui-base font-medium text-foreground">{node.label}</h4>
            {node.kind === "local" ? (
              <Badge variant="secondary">This machine</Badge>
            ) : node.kind === "transitive" ? (
              <Badge variant="outline">Transitive peer</Badge>
            ) : (
              <>
                <Badge variant={node.connected ? "secondary" : "destructive"}>
                  {node.connected ? "Connected" : "Offline"}
                </Badge>
                {node.linkAccess ? <Badge variant="outline">{node.linkAccess} link</Badge> : <Badge variant="outline">Paired</Badge>}
              </>
            )}
          </div>
          {node.kind === "environment" && node.activeRouteLabel ? (
            <p className="font-mono text-ui-sm text-foreground-subtle">{node.activeRouteLabel}</p>
          ) : null}
          {node.kind === "local" ? (
            <p className="text-ui-sm text-foreground-subtle">
              Environment links are {node.linksEnabled ? "enabled" : "off"} on this machine.
            </p>
          ) : null}
        </div>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Close inspector" data-testid="peer-map-inspector-close" onClick={onClose}>
          <X className="size-4" />
        </Button>
      </div>

      {node.kind === "transitive" ? (
        <div className="mt-3 space-y-2 rounded-lg border border-border bg-card p-3">
          <p className="text-ui-sm text-foreground-subtle">
            Seen through another peer&apos;s outgoing links. Links do not implicitly chain permissions; pair directly or broker a short-lived code through a full-access peer.
          </p>
          {node.addresses.length > 0 ? (
            <div className="font-mono text-ui-xs text-foreground-subtle">{node.addresses.join(" · ")}</div>
          ) : null}
          {node.brokerEnvironmentId && onOpenTransitiveBroker ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid={`peer-map-broker-for-${node.fingerprint}`}
              onClick={() => onOpenTransitiveBroker(node.brokerEnvironmentId!, node.label)}
            >
              <Link2 className="size-3.5" />
              Link via {node.brokerEnvironmentName ?? "full-access peer"}
            </Button>
          ) : (
            <p className="text-ui-xs text-foreground-subtlest">
              Requires a connected full-access peer link to broker a transitive pairing code.
            </p>
          )}
        </div>
      ) : null}

      {node.kind === "environment" && environment ? (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              data-testid={`peer-map-reconnect-${environment.id}`}
              onClick={() => act({ type: "reconnect", environmentId: environment.id })}
            >
              Reconnect
            </Button>
            {environment.link && environment.link.state === "active" ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy || !environment.connected}
                  data-testid={`peer-map-renew-${environment.id}`}
                  onClick={() => act({ type: "renewLink", environmentId: environment.id })}
                >
                  <RefreshCw className="size-3.5" />
                  Renew link
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  data-testid={`peer-map-revoke-${environment.id}`}
                  onClick={() => act({ type: "revokeLink", environmentId: environment.id })}
                >
                  <ShieldAlert className="size-3.5" />
                  Revoke link
                </Button>
              </>
            ) : null}
            {node.canBrokerTransitive && onOpenTransitiveBroker ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy}
                data-testid={`peer-map-broker-from-${environment.id}`}
                onClick={() => onOpenTransitiveBroker(environment.id)}
              >
                <Link2 className="size-3.5" />
                Broker transitive code
              </Button>
            ) : null}
          </div>

          {environment.link ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-ui-sm text-foreground-subtle" data-testid={`peer-map-link-meta-${environment.id}`}>
              <span>State: <strong className="font-medium text-foreground">{environment.link.state}</strong></span>
              <span>Access: <strong className="font-medium text-foreground">{environment.link.access}</strong></span>
              <span>Expiry: <strong className="font-medium text-foreground">{formatExpiryCountdown(environment.link.expiresAt, now)}</strong></span>
            </div>
          ) : null}

          <div className="rounded-lg border border-border bg-card">
            <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
              <div className="min-w-0">
                <div className="text-ui-sm font-medium text-foreground">Read-only threads</div>
                <div className="text-ui-xs text-foreground-subtle">
                  Preview only — no write session is mounted until you click Connect.
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={loadingThreads || !environment.connected || !listRemoteThreadsReadOnly}
                data-testid={`peer-map-threads-refresh-${environment.id}`}
                onClick={() => void refreshThreads()}
              >
                <RefreshCw className={`size-3.5 ${loadingThreads ? "animate-spin" : ""}`} />
                Refresh
              </Button>
            </div>

            {!environment.connected ? (
              <div className="flex items-center justify-between gap-2 px-3 py-2.5 text-ui-sm text-foreground-subtle">
                <span>Connect to {environment.name} to browse its active threads.</span>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  data-testid={`peer-map-connect-env-${environment.id}`}
                  onClick={() => act({ type: "reconnect", environmentId: environment.id })}
                >
                  <PlugZap className="size-3.5" />
                  Connect
                </Button>
              </div>
            ) : loadingThreads && !threadsResult ? (
              <p className="px-3 py-2.5 text-ui-sm text-foreground-subtle" data-testid="peer-map-threads-loading">
                Loading read-only thread summaries…
              </p>
            ) : threadsResult?.error ? (
              <p className="px-3 py-2.5 text-ui-sm text-destructive" data-testid="peer-map-threads-error">
                {threadsResult.error}
              </p>
            ) : threadsResult && threadsResult.threads.length === 0 ? (
              <p className="px-3 py-2.5 text-ui-sm text-foreground-subtle" data-testid="peer-map-threads-empty">
                No active threads reported by {environment.name}.
              </p>
            ) : threadsResult ? (
              <ul className="divide-y divide-border" data-testid={`peer-map-threads-list-${environment.id}`}>
                {threadsResult.threads.map((thread) => {
                  const connected = connectedThreadIds.has(thread.threadId);
                  return (
                    <li
                      key={`${thread.workspaceIdentity}:${thread.threadId}`}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                      data-testid={`peer-thread-row-${thread.threadId}`}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-ui-base font-medium text-foreground">{thread.title}</span>
                          <span className={`text-ui-xs font-medium ${STATUS_TONE[thread.status]}`}>
                            {STATUS_LABEL[thread.status]}
                          </span>
                          <span className="text-ui-xs text-foreground-subtlest">{formatTime(thread.updatedAt)}</span>
                        </div>
                        <div className="truncate font-mono text-ui-xs text-foreground-subtle" data-testid={`peer-thread-workspace-${thread.threadId}`}>
                          {thread.workspaceIdentity}
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant={connected ? "secondary" : "outline"}
                        disabled={busy}
                        data-testid={`peer-thread-connect-${thread.threadId}`}
                        onClick={() => handleConnect(thread)}
                      >
                        <ExternalLink className="size-3.5" />
                        {connected ? "Connected" : "Connect"}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            ) : null}

            {threadsResult?.truncated ? (
              <div className="border-t border-border px-3 py-1.5 text-ui-xs text-foreground-subtle">
                Showing the latest {threadsResult.threads.length} threads.
              </div>
            ) : null}
          </div>

          {environment.routes.length > 0 ? (
            <div className="text-ui-xs text-foreground-subtle">
              Routes: {environment.routes.map((route) => `${routeLabel(route)}${route.inUse ? " (in use)" : ""}`).join(" · ")}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
