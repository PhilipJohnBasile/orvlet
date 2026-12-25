// "Hand off to Code" (specs/design-mode.md, row 2896): a review dialog with the exact first message of a new Code task and an intent
// note. Nothing is created until Create task; the task is created through the same createSession command as the feedback task.
import { useMemo, useState } from "react";
import { ArrowRightIcon } from "lucide-react";
import { buildDesignHandoff } from "@orvlet/shared/design-handoff";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { acquireWorkspaceConnection } from "@/v4/workspaceConnectionRegistry.js";

export function DesignHandoffButton({ tab, sources }: { tab: ArtifactSidePaneTab; sources: ReadonlyMap<string, string> }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="outline" disabled={sources.size === 0} data-testid="design-handoff-open" onClick={() => setOpen(true)}>
        <ArrowRightIcon className="size-3.5" /> Hand off to Code
      </Button>
      {open ? <DesignHandoffDialog tab={tab} sources={sources} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function DesignHandoffDialog({ tab, sources, onClose }: { tab: ArtifactSidePaneTab; sources: ReadonlyMap<string, string>; onClose: () => void }) {
  const resolution = useWorkspaceServicesResolution(tab.workspacePath, tab.remoteSessionId ?? null, tab.workspaceIdentity ?? null);
  const agentService = resolution.services.orvletAgentService;
  const remoteSessionId = resolution.remoteSessionId ?? tab.remoteSessionId;
  const [intent, setIntent] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const message = useMemo(
    () => buildDesignHandoff({ designs: [...sources].map(([path, source]) => ({ path, source })), intent }),
    [sources, intent],
  );
  const create = async () => {
    if (creating || !agentService) return;
    setCreating(true);
    setError(null);
    const lease = acquireWorkspaceConnection(
      { workspacePath: tab.workspacePath, ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}), ...(remoteSessionId ? { remoteSessionId } : {}) },
      agentService,
    );
    try {
      const ack = await lease.transport.sendCommand(
        createCommandEnvelope({
          type: "createSession",
          payload: { workspaceId: tab.workspaceIdentity?.trim() || tab.workspacePath, firstInput: { text: message } },
          sessionId: null,
        }),
      );
      if (ack.status !== "accepted" || ack.result?.type !== "createSession") {
        logger.warn("[design-handoff] creating the Code task was refused", { status: ack.status, reasonCode: ack.reasonCode ?? null });
        setError("The workspace did not create the task. Nothing was changed.");
        return;
      }
      toast("Created a Code task from the design");
      onClose();
    } catch (cause) {
      logger.warn("[design-handoff] creating the Code task failed", { error: cause instanceof Error ? cause.message : "unknown" });
      setError("The task could not be created. Nothing was changed.");
    } finally {
      lease.release();
      setCreating(false);
    }
  };
  return (
    <Dialog open onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogContent className="w-[min(720px,calc(100vw-2rem))] max-w-none" data-testid="design-handoff-dialog">
        <DialogTitle className="text-ui-lg font-medium text-foreground">Hand off to Code?</DialogTitle>
        <DialogDescription className="text-ui-base text-foreground-subtle">
          A new Code task starts in this workspace with the message below. Nothing is created until you choose Create task.
        </DialogDescription>
        <label className="text-ui-sm text-foreground-subtle" htmlFor="design-handoff-intent">
          Intent note: what matters, what is flexible
        </label>
        <textarea
          id="design-handoff-intent"
          data-testid="design-handoff-intent"
          className="min-h-16 rounded-md border border-border bg-input px-2 py-1 text-ui-base"
          value={intent}
          onChange={(event) => setIntent(event.target.value)}
        />
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-hover px-2 py-1 font-mono text-ui-sm text-foreground-subtle" data-testid="design-handoff-message">
          {message}
        </pre>
        {error ? (
          <p role="alert" className="text-ui-base text-destructive" data-testid="design-handoff-error">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" data-testid="design-handoff-cancel" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={creating || !agentService} aria-busy={creating || undefined} data-testid="design-handoff-create" onClick={() => void create()}>
            Create task
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
