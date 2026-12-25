/**
 * Connectors for this task (specs/composer-controls.md, "Connectors for this task"): a composer
 * popover that lists the project's MCP servers with a switch each. Turning one off affects only
 * this task (the runtime hides its tools from the next step); global MCP settings are unchanged.
 */
import { memo, useCallback, useEffect, useState } from "react";
import { PlugIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { Switch } from "@/components/ui/switch.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";

/** Reserved entry of the per-task set for the Shell switch (specs/shell-tool-switch.md); the runtime carries the same literal. */
export const TASK_SHELL_SWITCH_NAME = "orvlet:shell";

export interface TaskConnectorRow {
  name: string;
  enabled: boolean;
  /** Status from the project's MCP list; absent for a server that is off here but no longer listed. */
  status?: string;
}

/** Listed servers first (sorted), then servers this task turned off that are no longer listed. */
export function buildTaskConnectorRows(
  statuses: Readonly<Record<string, { status: string }>>,
  disabledServers: readonly string[],
): TaskConnectorRow[] {
  const disabled = new Set(disabledServers);
  disabled.delete(TASK_SHELL_SWITCH_NAME);
  const listed = Object.keys(statuses)
    .sort((left, right) => left.localeCompare(right))
    .map((name) => ({ name, enabled: !disabled.has(name), status: statuses[name]!.status }));
  const unlisted = [...disabled]
    .filter((name) => !(name in statuses))
    .sort((left, right) => left.localeCompare(right))
    .map((name) => ({ name, enabled: false }));
  return [...listed, ...unlisted];
}

function V4ComposerConnectorsMenuImpl({
  workspacePath,
  workspaceIdentity,
  disabledServers,
  disabled,
  onToggle,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  disabledServers: readonly string[];
  disabled?: boolean;
  onToggle: (server: string, enabled: boolean) => Promise<void>;
}) {
  const services = useOptionalServices();
  const [open, setOpen] = useState(false);
  const [statuses, setStatuses] = useState<Record<string, { status: string }> | null>(null);
  const [pendingServer, setPendingServer] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shellOverride, setShellOverride] = useState<boolean | null>(null);

  useEffect(() => {
    if (!open || !services?.mcpSyncService) return;
    let cancelled = false;
    void services.mcpSyncService
      .listWorkspaceMcpServerStatuses({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        // Status only: opening the menu never starts or connects a server.
        mode: "status",
      })
      .then((result) => {
        if (!cancelled) setStatuses(result.statuses);
      })
      .catch((listError: unknown) => {
        logger.warn("[connectors] could not list the project's MCP servers", listError);
        if (!cancelled) setStatuses({});
      });
    return () => {
      cancelled = true;
    };
  }, [open, services, workspaceIdentity, workspacePath]);

  const toggle = useCallback(
    async (server: string, enabled: boolean) => {
      setPendingServer(server);
      setError(null);
      try {
        await onToggle(server, enabled);
        if (server === TASK_SHELL_SWITCH_NAME) setShellOverride(enabled);
      } catch (toggleError) {
        setError(getErrorMessage(toggleError));
      } finally {
        setPendingServer(null);
      }
    },
    [onToggle],
  );

  const rows = buildTaskConnectorRows(statuses ?? {}, disabledServers);
  // Local copy of the last accepted Shell choice, shown until the projected set reports it.
  const shellEnabled = shellOverride ?? !disabledServers.includes(TASK_SHELL_SWITCH_NAME);
  const offCount = disabledServers.length;
  const label = offCount > 0 ? `Connectors (${offCount} off)` : "Connectors";

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <ControlHintTooltip title="Turn MCP servers on or off for this task only">
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="default"
            aria-label={label}
            data-testid="v4-composer-connectors"
            data-disabled-count={offCount}
            disabled={disabled}
          >
            <PlugIcon />
            {offCount > 0 ? <span className="text-ui-sm">{offCount} off</span> : null}
          </Button>
        </PopoverTrigger>
      </ControlHintTooltip>
      <PopoverContent align="start" className="w-72 p-2" data-testid="v4-composer-connectors-menu">
        <div className="px-1 pb-2 text-ui-sm text-foreground-subtle">
          Tools for this task. Turning one off hides its tools from this task only; Settings are unchanged.
        </div>
        <div className="flex items-center justify-between gap-2 rounded-md px-1 py-1" data-testid="v4-composer-shell-row">
          <span className="min-w-0 flex-1 truncate text-ui-base">Shell</span>
          <Switch
            checked={shellEnabled}
            disabled={disabled || pendingServer !== null}
            aria-label={`${shellEnabled ? "Turn off" : "Turn on"} the shell tool for this task`}
            data-testid="v4-composer-shell-switch"
            onCheckedChange={(checked) => void toggle(TASK_SHELL_SWITCH_NAME, checked === true)}
          />
        </div>
        {statuses === null ? (
          <div className="px-1 py-2 text-ui-sm text-foreground-subtle">Loading…</div>
        ) : rows.length === 0 ? (
          <div className="px-1 py-2 text-ui-sm text-foreground-subtle">This project has no MCP servers.</div>
        ) : (
          <ul className="flex flex-col gap-1">
            {rows.map((row) => (
              <li key={row.name} className="flex items-center justify-between gap-2 rounded-md px-1 py-1">
                <span className="min-w-0 flex-1 truncate text-ui-base" title={row.name}>
                  {row.name}
                  {row.status && row.status !== "connected" ? (
                    <span className="ml-1 text-ui-xs text-foreground-subtlest">{row.status}</span>
                  ) : null}
                </span>
                <Switch
                  checked={row.enabled}
                  disabled={disabled || pendingServer !== null}
                  aria-label={`${row.enabled ? "Turn off" : "Turn on"} ${row.name} for this task`}
                  data-testid={`v4-composer-connector-${row.name}`}
                  onCheckedChange={(checked) => void toggle(row.name, checked === true)}
                />
              </li>
            ))}
          </ul>
        )}
        {error ? <div className="px-1 pt-2 text-ui-sm text-destructive">{error}</div> : null}
      </PopoverContent>
    </Popover>
  );
}

export const V4ComposerConnectorsMenu = memo(V4ComposerConnectorsMenuImpl);
