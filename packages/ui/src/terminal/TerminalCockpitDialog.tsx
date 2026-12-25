/**
 * Cockpit view of terminal and agent session status across windows (specs/herd.md, "Cockpit"; row
 * 2490). It asks every window for its open terminals, shows the status the shell or agent emitted
 * (Idle, Running, Waiting for input, Finished, Failed) and focuses the session on a click.
 */
import { useCallback, useEffect, useState } from "react";
import { RefreshCw, TerminalSquareIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { cn } from "@/components/lib/utils.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { terminalAgentBrand } from "@/terminal/terminalAgentCatalog.js";
import {
  cockpitStatusLabel,
  collectCockpitSessions,
  focusCockpitSession,
  type CockpitSession,
  type CockpitStatus,
} from "@/terminal/terminalCockpit.js";

const STATUS_CLASS: Record<CockpitStatus, string> = {
  waiting: "bg-warning/15 text-warning",
  running: "bg-brand/15 text-brand",
  finished: "bg-success/15 text-success",
  failed: "bg-destructive/15 text-destructive",
  idle: "bg-surface-subtle text-foreground-subtle",
  unknown: "bg-surface-subtle text-foreground-subtlest",
};

export function TerminalCockpitDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const platform = usePlatform();
  const [sessions, setSessions] = useState<CockpitSession[]>([]);
  const [loading, setLoading] = useState(false);
  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setSessions(await collectCockpitSessions());
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const load = () => {
      void collectCockpitSessions().then((next) => {
        if (!cancelled) setSessions(next);
      });
    };
    setLoading(true);
    void collectCockpitSessions().then((next) => {
      if (cancelled) return;
      setSessions(next);
      setLoading(false);
    });
    const timer = setInterval(load, 2_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [open]);

  const windowLabels = new Map<string, string>();
  for (const session of sessions) {
    if (!windowLabels.has(session.windowId)) windowLabels.set(session.windowId, `Window ${windowLabels.size + 1}`);
  }

  const focus = async (session: CockpitSession) => {
    // Switch this window to the session's workspace first when it belongs to another tab of this window.
    await platform.activateOrSetWorkspace(session.workspaceKey).catch(() => undefined);
    if (!focusCockpitSession(session)) {
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
      focusCockpitSession(session);
    }
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[80vh] max-w-2xl overflow-y-auto" data-testid="terminal-cockpit">
        <DialogHeader>
          <DialogTitle>Agent session cockpit</DialogTitle>
          <DialogDescription>
            Every terminal in every Orvlet window with the status its shell or agent reported. Select one to focus it.
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2">
          <span className="flex-1 text-ui-sm text-foreground-subtle" data-testid="cockpit-count">
            {sessions.length} {sessions.length === 1 ? "session" : "sessions"}
            {loading ? " · refreshing…" : ""}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="cockpit-refresh"
            onClick={() => void refresh()}
          >
            <RefreshCw className="size-3.5" /> Refresh
          </Button>
        </div>
        {sessions.length === 0 ? (
          <p className="px-1 py-4 text-ui-sm text-foreground-subtle" data-testid="cockpit-empty">
            No terminal sessions are open. Open a terminal in any window and refresh.
          </p>
        ) : (
          <ul className="flex flex-col gap-1" data-testid="cockpit-sessions">
            {sessions.map((session) => {
              const brand = session.agent ? terminalAgentBrand(session.agent) : null;
              const Icon = brand?.icon ?? TerminalSquareIcon;
              return (
                <li key={`${session.windowId}:${session.terminalId}`}>
                  <button
                    type="button"
                    className="flex w-full min-w-0 items-center gap-2 rounded-md border border-border px-2 py-1.5 text-left hover:bg-hover"
                    data-testid="cockpit-session"
                    data-status={session.status}
                    data-agent={session.agent ?? ""}
                    onClick={() => void focus(session)}
                  >
                    <Icon
                      className={cn("size-4 shrink-0", !brand && "text-foreground-subtle")}
                      {...(brand ? { style: { color: brand.color } } : {})}
                    />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-ui-base font-medium text-foreground">
                        {brand?.label ?? session.agent ?? "Shell"} · {session.label}
                      </span>
                      <span className="truncate text-ui-xs text-foreground-subtle">
                        {windowLabels.get(session.windowId) ?? "Window"} · {session.cwd}
                        {session.message ? ` · ${session.message}` : ""}
                      </span>
                    </span>
                    <span
                      className={cn("shrink-0 rounded-md px-1.5 py-0.5 text-ui-xs font-medium", STATUS_CLASS[session.status])}
                      data-testid="cockpit-status"
                    >
                      {cockpitStatusLabel(session.status)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}
