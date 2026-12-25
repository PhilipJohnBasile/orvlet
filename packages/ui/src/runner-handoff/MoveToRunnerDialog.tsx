// The "Move to a runner" dialog (specs/cloud-runner-sessions.md, "Desktop: Move to runner"). Mounted
// once per desktop window that can open remote workspaces; nothing happens before Move.
import { useEffect, useMemo, useRef, useState } from "react";
import { LoaderIcon } from "lucide-react";
import {
  buildRemoteWorkspaceIdentity,
  type IPlatformService,
  type RemoteWorkspaceSessionEntry,
} from "@orvlet/shared";
import { runnerParentPathProblem } from "@orvlet/services";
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
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletAgentService } from "@/hooks/useOrvletAgentService.js";
import { useServices } from "@/hooks/useServices.js";
import { createRemoteTargetFromSnapshot } from "@/lib/remoteWorkspaceHistory.js";
import { requestStartSuggestedTask } from "@/lib/suggestedTaskStart.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import {
  DEFAULT_RUNNER_PARENT_PATH,
  describeMovedToRunner,
  listRunnerChoices,
  projectName,
  runMoveTaskToRunner,
  runnerFolderName,
  runnerIdentityTarget,
  type MoveToRunnerStep,
  type OpenedRunnerWorkspace,
  type RunnerChoice,
} from "@/runner-handoff/moveTaskToRunner.js";
import {
  addMoveTaskToRunnerHost,
  type MoveTaskToRunnerRequest,
} from "@/runner-handoff/moveToRunnerRequests.js";
import { copyProjectOverRunnerSession } from "@/runner-handoff/runnerHandoffCopy.js";

type ConnectRemote = (target: Parameters<IPlatformService["connectRemote"]>[0]) => Promise<string>;

export interface MoveToRunnerDialogHostProps {
  /** Saved remote workspaces of this window; the SSH ones are the runners. */
  remoteWorkspaceSessions: readonly RemoteWorkspaceSessionEntry[];
  /** The window's Remote connection connect (host key confirmation included). */
  connectRemote: ConnectRemote;
  /** The window's "choose this folder" step of Remote connection. */
  selectRemoteProject: (sessionId: string, path: string) => Promise<void>;
  /** Closes a remote connection that did not become a workspace. */
  cancelRemoteSession: (sessionId: string) => Promise<void>;
}

const STEP_TEXT: Record<MoveToRunnerStep, (runner: string, project: string) => string> = {
  reading: () => "Reading this task…",
  connecting: (runner) => `Connecting to ${runner}…`,
  copying: (_runner, project) => `Moving ${project} and its Git state to the runner…`,
  opening: () => "Opening the runner folder…",
  starting: () => "Starting the runner task…",
};

function MoveToRunnerForm({
  request,
  props,
  onClose,
  onPendingChange,
}: {
  request: MoveTaskToRunnerRequest;
  props: MoveToRunnerDialogHostProps;
  onClose: () => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const services = useServices();
  const agent = useOrvletAgentService(request.workspacePath);
  const tabStoreApi = useTabStoreApi();
  const runners = useMemo(
    () => listRunnerChoices(props.remoteWorkspaceSessions),
    [props.remoteWorkspaceSessions],
  );
  const [runnerKey, setRunnerKey] = useState(runners[0]?.key ?? "");
  const [parentPath, setParentPath] = useState(DEFAULT_RUNNER_PARENT_PATH);
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [nextStep, setNextStep] = useState("");
  const [step, setStep] = useState<MoveToRunnerStep | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const runner = runners.find((choice) => choice.key === runnerKey) ?? runners[0];
  const trimmedParent = parentPath.trim();
  const pathProblem = runnerParentPathProblem(trimmedParent);
  const folder = runnerFolderName(request.workspacePath, request.taskId);
  const project = projectName(request.workspacePath);

  const connectRunner = async (choice: RunnerChoice): Promise<string> => {
    const snapshot = choice.target;
    const target = createRemoteTargetFromSnapshot(snapshot, {
      password: snapshot.passwordCredentialKey
        ? await services.credentialService.load(snapshot.passwordCredentialKey)
        : null,
      privateKeyPassphrase: snapshot.privateKeyPassphraseCredentialKey
        ? await services.credentialService.load(snapshot.privateKeyPassphraseCredentialKey)
        : null,
    });
    return props.connectRemote(target);
  };

  const openRunnerWorkspace = async (
    sessionId: string,
    remotePath: string,
  ): Promise<OpenedRunnerWorkspace> => {
    await props.selectRemoteProject(sessionId, remotePath);
    const tabs = tabStoreApi.getState().tabs.filter(isWorkspaceTab);
    // An already connected tab of exactly this runner identity may have been reused; a tab of
    // another workspace with the same path never counts.
    const identity = runner
      ? buildRemoteWorkspaceIdentity(remotePath, runnerIdentityTarget(runner.target))
      : null;
    const tab =
      tabs.find((candidate) => candidate.remoteSessionId === sessionId) ??
      tabs.find(
        (candidate) =>
          candidate.remoteSessionId && candidate.workspaceIdentity?.trim() === identity,
      );
    if (!tab?.remoteSessionId || !tab.workspaceIdentity?.trim()) {
      throw new Error("The runner folder did not open in this window.");
    }
    return {
      workspacePath: tab.workspacePath,
      workspaceIdentity: tab.workspaceIdentity,
      remoteSessionId: tab.remoteSessionId,
    };
  };

  const handleMove = async () => {
    if (!runner || pathProblem || busy.current) return;
    busy.current = true;
    setError(null);
    onPendingChange(true);
    const outcome = await runMoveTaskToRunner(
      {
        readSession: (params) => agent.readSession(params),
        connectRunner,
        copyProject: copyProjectOverRunnerSession,
        openRunnerWorkspace,
        closeConnection: (sessionId) => props.cancelRemoteSession(sessionId),
        startTask: requestStartSuggestedTask,
        onStep: setStep,
      },
      { workspacePath: request.workspacePath, sessionId: request.taskId },
      {
        runner,
        runnerParentPath: trimmedParent,
        includeSecretFiles: includeSecrets,
        ...(nextStep.trim() ? { nextStep: nextStep.trim() } : {}),
      },
    );
    busy.current = false;
    setStep(null);
    onPendingChange(false);
    if (outcome.status === "started") {
      toast(describeMovedToRunner(runner, outcome.copy));
      onClose();
      return;
    }
    setError(outcome.message);
  };

  const pending = step !== null;
  return (
    <DialogContent className="max-w-lg gap-4" data-testid="move-to-runner-dialog">
      <DialogHeader>
        <DialogTitle>Move to a runner</DialogTitle>
        <DialogDescription>
          Continues this task on an SSH host you own. Orvlet carries the branch of {project}, its
          commit and its uncommitted changes into a new Git worktree there (a repository without a
          commit is copied instead), opens it as a remote workspace and starts a task with this
          conversation. The runner uses its own model configuration; no credentials are sent. This
          task stays here unchanged, and Move back to this Mac returns the runner's work.
        </DialogDescription>
      </DialogHeader>
      {runners.length === 0 ? (
        <p className="text-ui-base text-foreground-subtle" data-testid="move-to-runner-empty">
          No runner yet. Open a folder on an SSH host you own with Remote connection once; that host
          then appears here.
        </p>
      ) : (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void handleMove();
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="move-to-runner-host">Runner</Label>
            <Select value={runner?.key ?? ""} onValueChange={setRunnerKey} disabled={pending}>
              <SelectTrigger
                id="move-to-runner-host"
                size="lg"
                className="w-full justify-between"
                data-testid="move-to-runner-host"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {runners.map((choice) => (
                  <SelectItem key={choice.key} value={choice.key}>
                    {choice.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="move-to-runner-folder">Folder on the runner</Label>
            <Input
              id="move-to-runner-folder"
              value={parentPath}
              disabled={pending}
              data-testid="move-to-runner-folder"
              onChange={(event) => setParentPath(event.target.value)}
            />
            <span
              className={
                pathProblem
                  ? "text-ui-base text-destructive"
                  : "text-ui-base text-foreground-subtle"
              }
            >
              {pathProblem ??
                `A new folder ${trimmedParent.replace(/\/+$/u, "") || "/"}/${folder} is created there.`}
            </span>
          </div>
          <label className="flex items-start gap-2 text-ui-base text-foreground">
            <Checkbox
              className="mt-0.5"
              checked={includeSecrets}
              disabled={pending}
              data-testid="move-to-runner-secrets"
              onCheckedChange={(checked) => setIncludeSecrets(checked === true)}
            />
            <span>
              Also copy files that may contain secrets
              <span className="block text-foreground-subtle">
                .env files, private keys and credential files are left out unless you check this.
              </span>
            </span>
          </label>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="move-to-runner-next">Next step (optional)</Label>
            <Textarea
              id="move-to-runner-next"
              rows={3}
              value={nextStep}
              disabled={pending}
              placeholder="Without a next step the runner task continues where this task stopped."
              data-testid="move-to-runner-next"
              onChange={(event) => setNextStep(event.target.value)}
            />
          </div>
          {step && runner ? (
            <p className="text-ui-base text-foreground-subtle" data-testid="move-to-runner-step">
              {STEP_TEXT[step](runner.label, project)}
            </p>
          ) : null}
          {error ? (
            <p className="text-ui-base text-destructive" data-testid="move-to-runner-error">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={pending || !runner || Boolean(pathProblem)}
              data-testid="move-to-runner-confirm"
            >
              {pending ? <LoaderIcon className="animate-spin" /> : null}
              Move
            </Button>
          </DialogFooter>
        </form>
      )}
    </DialogContent>
  );
}

/** Listens for "Move to runner…" from the task menus while mounted. */
export function MoveToRunnerDialogHost(props: MoveToRunnerDialogHostProps) {
  const [request, setRequest] = useState<MoveTaskToRunnerRequest | null>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => addMoveTaskToRunnerHost((next) => setRequest((current) => current ?? next)), []);
  return (
    <Dialog open={request !== null} onOpenChange={(open) => !open && !pending && setRequest(null)}>
      {request ? (
        <MoveToRunnerForm
          key={`${request.workspacePath}\u0000${request.taskId}`}
          request={request}
          props={props}
          onClose={() => setRequest(null)}
          onPendingChange={setPending}
        />
      ) : null}
    </Dialog>
  );
}
