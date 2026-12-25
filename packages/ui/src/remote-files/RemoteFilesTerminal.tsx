// Remote Files terminal (specs/remote-files.md): the app terminal component on the selected SSH or
// Mosh shell, opened and owned through IRemoteFilesService.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IRemoteFilesService, IServiceAccessor, ITerminalService, TerminalCreateResult } from "@orvlet/services";
import type { RemoteFilesSessionView, RemoteShellStatus, RemoteShellTransport } from "@orvlet/shared";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { TerminalSession } from "@/terminal/LazyTerminalSession.js";

/** An ITerminalService whose terminals are shells on the Remote Files connection. */
function createRemoteShellTerminalService(
  service: IRemoteFilesService,
  session: RemoteFilesSessionView,
  options: { persistent: boolean; trackDirectory: boolean; transport: RemoteShellTransport; onShell: (id: string, multiplexer: string | null) => void },
): ITerminalService {
  return {
    // A remote shell's foreground program is not visible from here: closing never asks.
    getForegroundProcess: async () => ({ busy: false, name: null }),
    // The process monitor lists this Mac's programs only (specs/process-monitor.md).
    listProcesses: async () => [],
    stopProcess: async () => ({ stopped: false, reason: "Programs on a remote shell are not managed here." }),
    // A remote shell's processes are not visible from here: no ports are listed for it.
    listLocalServers: async () => ({ enabled: true, servers: [] }),
    stopLocalServer: async () => ({ stopped: false, message: "Servers on a remote shell are not managed here." }),
    // A remote shell cannot name files of this Mac: graphics file transmissions are refused.
    readGraphicsFile: async () => ({ ok: false, error: "Files are not available in a remote shell." }),
    async create({ cols, rows, cwd }): Promise<TerminalCreateResult> {
      const opened = await service.openShell({ sessionId: session.sessionId, cols, rows, persistent: options.persistent, trackDirectory: options.trackDirectory, transport: options.transport, ...(cwd ? { cwd } : {}) });
      options.onShell(opened.id, opened.multiplexer);
      return {
        id: opened.id,
        shell: opened.transport === "mosh" ? "mosh" : opened.multiplexer ?? "ssh",
        fontFamily: "",
        fontFamilySource: "fallback",
        ...(options.persistent && !opened.multiplexer
          ? { backgroundNotice: "[This server has neither tmux nor GNU screen: the shell ends if the connection drops.]" }
          : {}),
      };
    },
    write: ({ id, data }) => service.writeShell({ id, data }),
    // A remote connection's tab name lives with the connection, not in a local terminal host.
    rename: async () => null,
    resize: ({ id, cols, rows }) => service.resizeShell({ id, cols, rows }),
    dispose: ({ id }) => service.closeShell({ id }),
    onDynamicData: (id) => service.onDynamicShellData(id),
    onDynamicExit: (id) => service.onDynamicShellExit(id),
    // tmux control mode is a Local Host attachment; a Remote Files shell is not one.
    openTmuxControl: async () => {
      throw new Error("tmux control mode is available in a local terminal, not this Remote Files shell.");
    },
    onTmuxControl: () => () => ({ dispose: () => undefined }),
    writeTmuxControl: async () => undefined,
    closeTmuxControl: async () => undefined,
    listBackgroundTerminals: async () => ({ unattached: 0 }),
    getBackgroundTerminalStatus: async () => ({ supported: false, running: 0 }),
    endBackgroundTerminals: async () => ({ ended: 0 }),
    importSettings: async () => ({ sources: [], settings: {}, notes: ["This terminal belongs to a remote host; terminal settings are imported on this Mac."] }),
  };
}

const STATUS_TEXT: Record<RemoteShellStatus, string> = {
  connected: "",
  reconnecting: "Connection lost — reconnecting…",
  reconnected: "Reconnected; the session kept running.",
  "new-shell": "Reconnected with a new shell.",
  failed: "The connection could not be restored.",
};

export function RemoteFilesTerminal({
  service,
  session,
  startPath,
  followFolders,
  persistent,
  transport,
  onShellFolder,
  onShellReady,
}: {
  service: IRemoteFilesService;
  session: RemoteFilesSessionView;
  startPath: string;
  followFolders: boolean;
  persistent: boolean;
  transport: RemoteShellTransport;
  onShellFolder: (path: string) => void;
  onShellReady: (id: string | null) => void;
}) {
  const services = useServices();
  const platform = usePlatform();
  const [label, setLabel] = useState("");
  const [status, setStatus] = useState<RemoteShellStatus>("connected");
  const [shellId, setShellId] = useState<string | null>(null);
  const folderRef = useRef(onShellFolder);
  folderRef.current = onShellFolder;
  // The terminal is created once per mount; later option changes apply to the next terminal.
  const [initial] = useState({ startPath, followFolders, persistent });
  const terminalServices = useMemo<IServiceAccessor>(
    () => ({
      ...services,
      terminalService: createRemoteShellTerminalService(service, session, {
        persistent: initial.persistent,
        trackDirectory: initial.followFolders,
        transport,
        onShell: (id, multiplexer) => {
          setShellId(id);
          setLabel(transport === "mosh" ? `Mosh${multiplexer ? ` + ${multiplexer}` : ""} (UDP roaming)` : multiplexer ? `${multiplexer} (keeps running if the connection drops)` : "shell");
        },
      }),
    }),
    [services, service, session, initial, transport],
  );
  useEffect(() => {
    onShellReady(shellId);
    if (!shellId) return;
    const subscriptions = [
      service.onDynamicShellCwd(shellId)((path) => folderRef.current(path)),
      service.onDynamicShellStatus(shellId)((next) => setStatus(next)),
    ];
    return () => {
      for (const subscription of subscriptions) subscription.dispose();
      onShellReady(null);
    };
  }, [service, shellId, onShellReady]);
  const onShellLabelChange = useCallback(() => undefined, []);

  return (
    <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-border" data-testid="remote-files-terminal">
      <div className="flex items-center gap-2 border-b border-border px-3 py-1 text-ui-sm text-foreground-subtle">
        <span>Terminal on {session.name}</span>
        {label ? <span>· {label}</span> : null}
        {STATUS_TEXT[status] ? (
          <span className={status === "failed" ? "text-destructive" : ""} role="status">
            · {STATUS_TEXT[status]}
          </span>
        ) : null}
      </div>
      <div className="min-h-0 flex-1">
        <TerminalSession
          sessionId={`remote-files-${session.sessionId}`}
          services={terminalServices}
          cwd={initial.startPath}
          isVisible
          onShellLabelChange={onShellLabelChange}
          onOpenBrowserUrl={(url) => platform.openExternal(url)}
        />
      </div>
    </div>
  );
}
