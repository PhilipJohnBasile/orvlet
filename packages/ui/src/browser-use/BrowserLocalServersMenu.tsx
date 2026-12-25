// "Local servers" section of the browser pane menu (row 3057, specs/browser-local-servers.md). Mounted inside the
// open menu, so the list is read when the menu opens. It shows the preview URLs of this project's scripts and the
// ports held by processes this environment's terminals or agents started; choosing one opens http://localhost:<port>.
import { useEffect, useMemo, useState } from "react";
import { type EnvironmentWorkspaceRef } from "@orvlet/shared";
import type { PeerPortForward } from "@orvlet/shared/preview-tunnel";
import { DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from "@/components/ui/dropdown-menu.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { isLocalEnvironmentWorkspace } from "@/environments/environmentUiModel.js";
import { buildLocalServerRows, type LocalServerRow } from "@/browser-use/localServerRows.js";
import { logger } from "@/logger.js";

export function BrowserLocalServersMenu({
  workspacePath,
  workspaceIdentity,
  onOpenUrl,
}: {
  workspacePath?: string;
  workspaceIdentity?: string;
  onOpenUrl: (url: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const services = useOptionalBaseWorkspaceServices();
  const ref = useMemo<EnvironmentWorkspaceRef | null>(
    () =>
      workspacePath && isLocalEnvironmentWorkspace(workspacePath, workspaceIdentity)
        ? { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) }
        : null,
    [workspaceIdentity, workspacePath],
  );
  const [state, setState] = useState<{ enabled: boolean; rows: LocalServerRow[] } | null>(null);
  const [forwardedPorts, setForwardedPorts] = useState<PeerPortForward[]>([]);
  useEffect(() => {
    const terminals = services?.terminalService;
    if (!terminals) return undefined;
    let disposed = false;
    void (async () => {
      const [discovered, runs] = await Promise.all([
        terminals.listLocalServers(),
        ref && services.environmentService ? services.environmentService.listRuns(ref) : Promise.resolve([]),
      ]);
      if (disposed) return;
      setState(
        buildLocalServerRows({
          runs,
          discovered,
          scriptLabel: (name) => intl.formatMessage({ id: "browser.menu.localServers.script" }, { name }),
          portLabel: (port, process) =>
            intl.formatMessage({ id: "browser.menu.localServers.port" }, { port, process }),
        }),
      );
    })().catch((error: unknown) => logger.warn("[browser-local-servers] listing failed", error));
    return () => {
      disposed = true;
    };
  }, [intl, ref, services]);
  useEffect(() => {
    if (!platform?.listPeerPortForwards) return undefined;
    let disposed = false;
    void platform
      .listPeerPortForwards()
      .then((next) => {
        if (!disposed) setForwardedPorts(next);
      })
      .catch((error: unknown) => logger.warn("[browser-local-servers] peer port forwards read failed", error));
    const dispose = platform.onPeerPortForwardsChanged?.((next) => setForwardedPorts(next));
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [platform]);
  if (!services?.terminalService && forwardedPorts.length === 0) return null;
  return (
    <>
      {services?.terminalService ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel data-testid="browser-menu-local-servers">
            {intl.formatMessage({ id: "browser.menu.localServers" })}
          </DropdownMenuLabel>
          {state?.rows.map((row) => (
            <DropdownMenuItem
              key={row.key}
              data-testid={`browser-menu-local-server-${row.kind}`}
              data-url={row.url}
              onSelect={() => onOpenUrl(row.url)}
            >
              <span>{row.label}</span>
            </DropdownMenuItem>
          ))}
          {state && state.rows.length === 0 ? (
            <DropdownMenuLabel data-testid="browser-menu-local-servers-empty">
              {intl.formatMessage({ id: state.enabled ? "browser.menu.localServers.none" : "browser.menu.localServers.disabled" })}
            </DropdownMenuLabel>
          ) : null}
          {state && !state.enabled && state.rows.length > 0 ? (
            <DropdownMenuLabel data-testid="browser-menu-local-servers-disabled">
              {intl.formatMessage({ id: "browser.menu.localServers.disabled" })}
            </DropdownMenuLabel>
          ) : null}
        </>
      ) : null}
      {forwardedPorts.length > 0 ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel data-testid="browser-menu-peer-port-forwards">
            Forwarded remote ports
          </DropdownMenuLabel>
          {forwardedPorts.map((forward) => (
            <DropdownMenuItem
              key={`${forward.environmentId}:${forward.remotePort}`}
              data-testid={`browser-menu-peer-port-forward-${forward.remotePort}`}
              data-url={forward.localUrl}
              onSelect={() => onOpenUrl(forward.localUrl)}
            >
              <span>
                {forward.environmentName} · <span className="font-mono">:{forward.remotePort}</span> →{" "}
                <span className="font-mono">127.0.0.1:{forward.localPort}</span>
              </span>
            </DropdownMenuItem>
          ))}
        </>
      ) : null}
    </>
  );
}
