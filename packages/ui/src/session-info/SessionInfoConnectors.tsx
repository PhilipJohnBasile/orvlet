// Connectors section of the Session info pane (specs/session-info-panel.md "Connectors"): the
// project's MCP servers from a status-only read (never connects), joined with the task's own
// switch-offs and the servers whose tools the task's last request carried.
import { useEffect, useMemo, useState } from "react";
import type { SessionInfoSidePaneTab } from "@/lib/workspaceSidePane.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { buildTaskConnectorRows, type TaskConnectorRow } from "@/v4/composer/V4ComposerConnectorsMenu.js";
import { EMPTY } from "./sessionInfoControls.js";
import { connectorRowActions, connectorToggleLabel, type ConnectorActionId } from "./connectorActions.js";
import { connectorStatusPresentation } from "./sessionInfoModel.js";

type ConnectorStatuses = Record<string, { status: string; toolCount?: number; failureKind?: string; authorization?: unknown }>;

export interface SessionConnectors {
  available: boolean;
  statuses: ConnectorStatuses | null;
  error: boolean;
  rows: TaskConnectorRow[];
}

export function useSessionConnectors(input: {
  tab: Pick<SessionInfoSidePaneTab, "workspacePath" | "workspaceIdentity" | "remoteSessionId">;
  enabled: boolean;
  refreshKey: number;
  disabledServers: readonly string[] | undefined;
}): SessionConnectors {
  const { tab, enabled, refreshKey } = input;
  const services = useOptionalServices();
  const [statuses, setStatuses] = useState<ConnectorStatuses | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!enabled || !services?.mcpSyncService) return;
    let cancelled = false;
    setError(false);
    void services.mcpSyncService
      .listWorkspaceMcpServerStatuses({
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        // Status only: reading never starts or connects a server.
        mode: "status",
      })
      .then((result) => {
        if (!cancelled) setStatuses(result.statuses as ConnectorStatuses);
      })
      .catch((cause: unknown) => {
        logger.warn("[session-info] could not list the project's MCP servers", cause);
        if (!cancelled) {
          setStatuses({});
          setError(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, refreshKey, services, tab.workspaceIdentity, tab.workspacePath]);
  const disabledServers = input.disabledServers ?? EMPTY;
  const rows = useMemo(() => buildTaskConnectorRows(statuses ?? {}, disabledServers), [disabledServers, statuses]);
  return { available: Boolean(services?.mcpSyncService), statuses, error, rows };
}

export interface ConnectorRowHandlers {
  /** Turn the server off or on for this chat; applied from the chat's next model step. */
  onToggle: (server: string, enabled: boolean) => Promise<void>;
  /** Reconnect the project's servers (failed ones are retried). */
  onReconnect: () => Promise<void>;
  /** Open Settings → MCP (sign in or edit the server). */
  onOpenSettings: () => void;
}

const ACTION_LABELS: Record<Exclude<ConnectorActionId, "toggle">, string> = {
  reconnect: "Reconnect",
  "sign-in": "Sign in",
  edit: "Edit",
};

export function SessionInfoConnectorsBody({
  connectors,
  taskToolCounts,
  handlers,
}: {
  connectors: SessionConnectors;
  taskToolCounts: ReadonlyMap<string, number>;
  handlers?: ConnectorRowHandlers;
}) {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (key: string, action: () => Promise<void>) => {
    setPending(key);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(null);
    }
  };
  const { statuses, rows } = connectors;
  if (statuses === null) {
    return <p className="text-ui-sm text-foreground-subtle">{connectors.available ? "Loading…" : "Connectors are unavailable here."}</p>;
  }
  if (rows.length === 0) {
    return (
      <p className="text-ui-sm text-foreground-subtle">
        {connectors.error ? "Could not read the project's MCP servers." : "No MCP servers for this project."}
      </p>
    );
  }
  return (
    <>
    {error ? <p className="text-ui-sm text-destructive" role="alert">{error}</p> : null}
    <ul className="flex flex-col" data-testid="session-info-connectors">
      {rows.map((row) => {
        const taskTools = taskToolCounts.get(row.name) ?? 0;
        const presentation = connectorStatusPresentation(row.status, row.enabled, taskTools);
        const toolCount = taskTools > 0 ? taskTools : statuses[row.name]?.toolCount;
        const snapshot = statuses[row.name];
        const actions = handlers
          ? connectorRowActions({
              status: row.status,
              enabledForChat: row.enabled,
              ...(snapshot?.failureKind ? { failureKind: snapshot.failureKind } : {}),
              hasAuthorization: Boolean(snapshot?.authorization),
            })
          : [];
        return (
          <li key={row.name} className="flex min-h-7 min-w-0 flex-wrap items-center gap-2 text-ui-sm" data-connector={row.name}>
            <span className="flex size-3 shrink-0 items-center justify-center" aria-hidden="true">
              <StatusDot tone={presentation.tone} spinning={presentation.spinning} />
            </span>
            <span className="min-w-0 flex-1 truncate font-mono text-foreground">{row.name}</span>
            {typeof toolCount === "number" && toolCount > 0 && row.enabled ? (
              <span className="shrink-0 text-ui-xs tabular-nums text-foreground-subtlest">
                {toolCount} {toolCount === 1 ? "tool" : "tools"}
              </span>
            ) : null}
            <span className="shrink-0 text-ui-xs text-foreground-subtle">{presentation.label}</span>
            {handlers
              ? actions.map((action) => (
                  <button
                    key={action}
                    type="button"
                    className="shrink-0 rounded px-1.5 text-ui-xs text-foreground-subtle hover:bg-menu-hover hover:text-foreground disabled:opacity-50"
                    disabled={pending !== null}
                    data-connector-action={action}
                    aria-label={action === "toggle" ? `${connectorToggleLabel(row.enabled)}: ${row.name}` : `${ACTION_LABELS[action]} ${row.name}`}
                    onClick={() =>
                      action === "toggle"
                        ? void run(`${row.name}:toggle`, () => handlers.onToggle(row.name, !row.enabled))
                        : action === "reconnect"
                          ? void run(`${row.name}:reconnect`, handlers.onReconnect)
                          : handlers.onOpenSettings()
                    }
                  >
                    {action === "toggle" ? connectorToggleLabel(row.enabled) : ACTION_LABELS[action]}
                  </button>
                ))
              : null}
          </li>
        );
      })}
    </ul>
    </>
  );
}
