// "Restore coding-agent panes?" after the Mac restarted (specs/agent-pane-restart-restore.md). The
// window's Local Host lists the panes whose terminal host session is gone; nothing starts until the
// user presses Restore, and Don't Restore forgets them.
import { useEffect, useState } from "react";
import type { AgentPaneRestoreOffer as Offer } from "@orvlet/shared/agent-pane-restore";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";
import { requestAgentLaunchTerminal } from "@/agent-launchers/agentLaunchRequests.js";

export function AgentPaneRestoreOffer({
  workspaceKey,
  workspaceIdentity,
  enabled,
}: {
  workspaceKey: string;
  workspaceIdentity?: string;
  /** Local projects only. */
  enabled: boolean;
}) {
  const { terminalService } = useServices();
  const [offers, setOffers] = useState<{ key: string; list: Offer[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);

  useEffect(() => {
    if (!enabled || !workspaceKey || !terminalService.listAgentPaneRestoreOffers) return;
    let current = true;
    terminalService
      .listAgentPaneRestoreOffers({ workspaceKey })
      .then((list) => {
        if (current) setOffers({ key: workspaceKey, list });
      })
      .catch((error: unknown) => logger.warn("[agent-pane-restore] could not read the offer", error));
    return () => {
      current = false;
    };
  }, [enabled, terminalService, workspaceKey]);

  const list = offers?.key === workspaceKey ? offers.list : [];
  if ((list.length === 0 && problems.length === 0) || !terminalService.resolveAgentPaneRestore) return null;

  const resolve = async (decision: "restore" | "decline") => {
    setBusy(true);
    try {
      const outcome = await terminalService.resolveAgentPaneRestore!({
        workspaceKey,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        decision,
      });
      for (const launch of outcome.launched) {
        requestAgentLaunchTerminal({ launchId: launch.launchId, title: launch.title, cwd: launch.cwd });
      }
      setProblems(outcome.failed.map((failure) => `${failure.label}: ${failure.message}`));
      setOffers({ key: workspaceKey, list: [] });
    } catch (error) {
      setProblems([getErrorMessage(error)]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      role="dialog"
      aria-label="Restore coding-agent panes"
      data-testid="agent-pane-restore-offer"
      className="fixed bottom-4 right-4 z-40 w-[min(420px,calc(100vw-2rem))] space-y-2 rounded-xl border border-border bg-card p-4 text-ui-base text-foreground shadow-lg"
    >
      {list.length > 0 ? (
        <>
          <h2 className="font-medium">Restore coding-agent panes?</h2>
          <p className="text-ui-sm text-foreground-subtle">
            These agents were running when the Mac restarted or shut down. Nothing starts until you choose.
          </p>
          <ul className="space-y-1" aria-label="Panes to restore">
            {list.map((offer) => (
              <li key={offer.hostSessionId} className="text-ui-sm" data-agent-pane-offer={offer.agentId} data-resumable={offer.resumable ? "true" : "false"}>
                <span className="font-medium">{offer.label}</span> in <span className="break-all font-mono">{offer.cwd}</span> —{" "}
                {offer.resumable ? "resumes its session" : "starts fresh (cannot resume)"}
              </li>
            ))}
          </ul>
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={busy} data-testid="agent-pane-restore-decline" onClick={() => void resolve("decline")}>
              Don't Restore
            </Button>
            <Button type="button" size="sm" disabled={busy} data-testid="agent-pane-restore-accept" onClick={() => void resolve("restore")}>
              Restore
            </Button>
          </div>
        </>
      ) : null}
      {problems.map((problem) => (
        <p key={problem} role="alert" className="break-words text-ui-sm text-destructive">
          {problem}
        </p>
      ))}
      {list.length === 0 && problems.length > 0 ? (
        <div className="flex justify-end">
          <Button type="button" size="sm" variant="ghost" onClick={() => setProblems([])}>
            Close
          </Button>
        </div>
      ) : null}
    </section>
  );
}
