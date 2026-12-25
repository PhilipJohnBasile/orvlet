// The "Move back to this Mac" dialog (specs/task-host-move.md, "Desktop"). Mounted once per desktop
// window next to the Move to runner dialog; nothing happens before Move back.
import { useEffect, useRef, useState } from "react";
import { LoaderIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Label } from "@/components/ui/label.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletAgentService } from "@/hooks/useOrvletAgentService.js";
import { requestStartSuggestedTask } from "@/lib/suggestedTaskStart.js";
import {
  describeMovedBack,
  runMoveTaskBack,
  type MoveTaskBackStep,
} from "@/runner-handoff/moveTaskBack.js";
import { addMoveTaskBackHost, type MoveTaskBackRequest } from "@/runner-handoff/moveToRunnerRequests.js";
import { moveTaskBackOverRunnerSession } from "@/runner-handoff/runnerHandoffCopy.js";

const STEP_TEXT: Record<MoveTaskBackStep, string> = {
  reading: "Reading the runner task…",
  returning: "Bringing the runner's Git state back…",
  starting: "Starting the task on this Mac…",
};

function MoveTaskBackForm({
  request,
  onClose,
  onPendingChange,
}: {
  request: MoveTaskBackRequest;
  onClose: () => void;
  onPendingChange: (pending: boolean) => void;
}) {
  // The runner task's own agent: routed by its identity and remote session id, never its path alone.
  const agent = useOrvletAgentService(
    request.workspacePath,
    request.remoteSessionId,
    request.workspaceIdentity,
  );
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [nextStep, setNextStep] = useState("");
  const [step, setStep] = useState<MoveTaskBackStep | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);

  const handleMoveBack = async () => {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    onPendingChange(true);
    const outcome = await runMoveTaskBack(
      {
        readSession: (params) => agent.readSession(params),
        moveBack: moveTaskBackOverRunnerSession,
        startTask: requestStartSuggestedTask,
        onStep: setStep,
      },
      {
        sessionId: request.taskId,
        workspacePath: request.workspacePath,
        workspaceIdentity: request.workspaceIdentity,
        remoteSessionId: request.remoteSessionId,
      },
      { includeSecretFiles: includeSecrets, ...(nextStep.trim() ? { nextStep: nextStep.trim() } : {}) },
    );
    busy.current = false;
    setStep(null);
    onPendingChange(false);
    if (outcome.status === "started") {
      toast(describeMovedBack(outcome.result));
      onClose();
      return;
    }
    setError(outcome.message);
  };

  const pending = step !== null;
  return (
    <DialogContent className="max-w-lg gap-4" data-testid="move-task-back-dialog">
      <DialogHeader>
        <DialogTitle>Move back to this Mac</DialogTitle>
        <DialogDescription>
          Brings this runner task's branch, commit and uncommitted changes back into a new Git
          worktree of the project on this Mac and starts a task there with this conversation. Your
          own checkout on this Mac is not changed; the runner task and its folder stay as they are.
        </DialogDescription>
      </DialogHeader>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void handleMoveBack();
        }}
      >
        <label className="flex items-start gap-2 text-ui-base text-foreground">
          <Checkbox
            className="mt-0.5"
            checked={includeSecrets}
            disabled={pending}
            data-testid="move-task-back-secrets"
            onCheckedChange={(checked) => setIncludeSecrets(checked === true)}
          />
          <span>
            Also bring back new files that may contain secrets
            <span className="block text-foreground-subtle">
              .env files, private keys and credential files stay on the runner unless you check this.
            </span>
          </span>
        </label>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="move-task-back-next">Next step (optional)</Label>
          <Textarea
            id="move-task-back-next"
            rows={3}
            value={nextStep}
            disabled={pending}
            placeholder="Without a next step the task continues where the runner task stopped."
            data-testid="move-task-back-next"
            onChange={(event) => setNextStep(event.target.value)}
          />
        </div>
        {step ? (
          <p className="text-ui-base text-foreground-subtle" data-testid="move-task-back-step">
            {STEP_TEXT[step]}
          </p>
        ) : null}
        {error ? (
          <p className="text-ui-base text-destructive" data-testid="move-task-back-error">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={pending} data-testid="move-task-back-confirm">
            {pending ? <LoaderIcon className="animate-spin" /> : null}
            Move back
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

/** Listens for "Move back to this Mac" from the task menus while mounted. */
export function MoveTaskBackDialogHost() {
  const [request, setRequest] = useState<MoveTaskBackRequest | null>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => addMoveTaskBackHost((next) => setRequest((current) => current ?? next)), []);
  return (
    <Dialog open={request !== null} onOpenChange={(open) => !open && !pending && setRequest(null)}>
      {request ? (
        <MoveTaskBackForm
          key={`${request.workspaceIdentity}\u0000${request.taskId}`}
          request={request}
          onClose={() => setRequest(null)}
          onPendingChange={setPending}
        />
      ) : null}
    </Dialog>
  );
}
