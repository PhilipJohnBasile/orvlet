// Shown in a task's pane instead of its conversation and composer while the terminal drives the task
// (specs/terminal-handoff.md). Nothing here can send to the task; Take back control asks the Host.
import { useState } from "react";
import { SquareTerminal } from "lucide-react";
import type { ITerminalHandoffService } from "@orvlet/services";
import type { TerminalHandoffEntry } from "@orvlet/shared/terminal-handoff";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { errorText } from "@/project-authoring/projectAuthoringRequests.js";

function stateText(entry: TerminalHandoffEntry): string {
  switch (entry.state) {
    case "starting":
      return "Starting the Orvlet terminal interface…";
    case "returning":
      return entry.message ?? "Handing the task back to the desktop…";
    default:
      return "Quit the terminal interface (or close its tab) to hand the task back, or take back control here.";
  }
}

export function TerminalHandoffPanel({
  entry,
  service,
}: {
  entry: TerminalHandoffEntry;
  service: ITerminalHandoffService;
}) {
  const [busy, setBusy] = useState(false);
  const takeBack = async () => {
    setBusy(true);
    try {
      await service.takeBack({
        workspacePath: entry.workspacePath,
        ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
        taskId: entry.taskId,
      });
    } catch (error) {
      toast(errorText(error), { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      data-testid="terminal-handoff-panel"
      role="status"
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
    >
      <SquareTerminal className="size-8 text-foreground-subtle" aria-hidden="true" />
      <div className="text-ui-lg font-medium text-foreground">This task is being driven from the terminal.</div>
      <p className="max-w-md text-ui-base text-foreground-subtle">{stateText(entry)}</p>
      <Button
        type="button"
        variant="outline"
        data-testid="terminal-handoff-take-back"
        disabled={busy || entry.state === "starting"}
        onClick={() => void takeBack()}
      >
        Take back control
      </Button>
    </div>
  );
}
