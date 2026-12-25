/**
 * tmux control mode (`tmux -CC`) pane view (row 2446, specs/tmux-control-mode.md). The child runs in
 * the Local Host; this dialog only renders the layouts it reports. A malformed pane is drawn as its
 * own degraded box and never removes another pane or closes this window.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw, TerminalSquareIcon } from "lucide-react";
import type { TmuxControlPane, TmuxControlSnapshot } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";

function PaneBox({ pane, maxCols, maxRows }: { pane: TmuxControlPane; maxCols: number; maxRows: number }) {
  return (
    <div
      className="absolute min-h-6 min-w-6 overflow-hidden rounded-md border border-border bg-background p-1 font-mono text-ui-xs"
      style={{
        left: `${(pane.x / maxCols) * 100}%`,
        top: `${(pane.y / maxRows) * 100}%`,
        width: `${(pane.cols / maxCols) * 100}%`,
        height: `${(pane.rows / maxRows) * 100}%`,
      }}
      data-tmux-pane={pane.id}
      data-tmux-pane-size={`${pane.cols}x${pane.rows}`}
    >
      <span className="text-foreground-subtlest">%{pane.id}</span>
      <pre className="mt-1 max-h-full overflow-hidden whitespace-pre-wrap break-all text-foreground">{pane.text}</pre>
    </div>
  );
}

export function TmuxControlDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const services = useServices();
  const [sessionName, setSessionName] = useState("");
  const [snapshot, setSnapshot] = useState<TmuxControlSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const connection = useRef<{ id: string; dispose: { dispose(): void } } | null>(null);

  const closeConnection = useCallback(() => {
    const held = connection.current;
    connection.current = null;
    if (!held) return;
    held.dispose.dispose();
    void services.terminalService.closeTmuxControl({ id: held.id }).catch(() => undefined);
  }, [services.terminalService]);

  useEffect(() => {
    if (!open) closeConnection();
    return () => closeConnection();
  }, [closeConnection, open]);

  const connect = async () => {
    setError(null);
    setConnecting(true);
    closeConnection();
    try {
      const opened = await services.terminalService.openTmuxControl({
        sessionName,
        cols: 120,
        rows: 32,
      });
      connection.current = {
        id: opened.id,
        dispose: services.terminalService.onTmuxControl(opened.id)((next) => setSnapshot(next)),
      };
      setSnapshot(opened.snapshot);
    } catch (connectError) {
      logger.warn("[Terminal] tmux control-mode attach failed", { error: String(connectError) });
      setError(connectError instanceof Error ? connectError.message : String(connectError));
    } finally {
      setConnecting(false);
    }
  };

  const refresh = () => {
    if (connection.current) void services.terminalService.writeTmuxControl({ id: connection.current.id, command: "refresh-client -C 120,32" });
  };

  const maxCols = Math.max(1, ...(snapshot?.windows.flatMap((window) => window.panes.map((pane) => pane.x + pane.cols)) ?? [1]));
  const maxRows = Math.max(1, ...(snapshot?.windows.flatMap((window) => window.panes.map((pane) => pane.y + pane.rows)) ?? [1]));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-4xl overflow-y-auto" data-testid="tmux-control-dialog">
        <DialogHeader>
          <DialogTitle>tmux control mode</DialogTitle>
          <DialogDescription>
            Attach to a tmux session by name. A pane whose layout is malformed is shown as degraded on
            its own; the other panes and this window stay.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-end gap-2">
          <label className="min-w-40 flex-1 space-y-1 text-ui-sm">
            <span className="font-medium">Session name</span>
            <input
              className="h-8 w-full rounded-md border border-border bg-background px-2"
              value={sessionName}
              data-testid="tmux-control-session"
              onChange={(event) => setSessionName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void connect();
              }}
            />
          </label>
          <Button
            type="button"
            size="sm"
            disabled={connecting || sessionName.trim().length === 0}
            data-testid="tmux-control-connect"
            onClick={() => void connect()}
          >
            <TerminalSquareIcon className="size-4" />
            Connect
          </Button>
          <Button type="button" size="icon-md" variant="ghost" title="Refresh the layout" onClick={refresh} disabled={!connection.current}>
            <RefreshCw className="size-4" />
          </Button>
        </div>
        {error ? <p className="text-ui-sm text-destructive" role="alert">{error}</p> : null}
        {snapshot ? (
          <div className="space-y-3" data-testid="tmux-control-snapshot">
            <p className="text-ui-sm text-foreground-subtle">
              {snapshot.sessionName ? `Session ${snapshot.sessionName}` : "No session"} · {snapshot.windows.length} window
              {snapshot.windows.length === 1 ? "" : "s"}
              {snapshot.ended ? " · ended" : ""}
            </p>
            {snapshot.note ? (
              <p className="text-ui-sm text-warning" role="status" data-tmux-note="">
                {snapshot.note}
              </p>
            ) : null}
            {snapshot.windows.map((window) => (
              <section key={window.id} className="rounded-lg border border-border p-2" data-tmux-window={window.id}>
                <header className="mb-2 flex items-center gap-2 text-ui-xs text-foreground-subtle">
                  <span>Window {window.id}</span>
                  {window.active ? <span className="text-brand">active</span> : null}
                </header>
                <div
                  className="relative w-full overflow-hidden rounded-md bg-surface"
                  style={{ height: `${Math.max(10, Math.min(40, maxRows * 0.6))}rem` }}
                  data-tmux-window-grid={window.id}
                >
                  {window.panes.map((pane) => (
                    <PaneBox key={pane.id} pane={pane} maxCols={maxCols} maxRows={maxRows} />
                  ))}
                </div>
                {window.degraded.length ? (
                  <ul className="mt-2 flex flex-wrap gap-2" data-tmux-degraded="">
                    {window.degraded.map((pane) => (
                      <li key={`${pane.id}:${pane.reason}`} className="rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1 text-ui-xs text-destructive">
                        Pane {pane.id < 0 ? "?" : pane.id}: {pane.reason}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            ))}
            {snapshot.windows.length === 0 ? (
              <p className="text-ui-sm text-foreground-subtle" role="status">No windows have been reported yet.</p>
            ) : null}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
