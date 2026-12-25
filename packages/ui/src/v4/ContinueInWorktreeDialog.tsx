// The confirmation dialog of `/worktree` (specs/worktrees.md, "Continue a task in a new worktree").
// Mounted once per window; nothing happens before Continue.
import { useEffect, useRef, useState } from "react";
import { resolveWorktreePreferences } from "@orvlet/shared";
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
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { reportWorktreeFolderTrust, reportWorktreeSetup } from "@/git-action-menu/worktreeEnvironmentFeedback.js";
import { useOrvletAgentService } from "@/hooks/useOrvletAgentService.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { requestStartSuggestedTask } from "@/lib/suggestedTaskStart.js";
import { runContinueInWorktree } from "@/v4/continueInWorktree.js";
import { addContinueInWorktreeListener, type ContinueInWorktreeRequest } from "@/v4/continueInWorktreeEvents.js";

function lastSegment(path: string): string {
  return path.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? path;
}

function ContinueInWorktreeForm({
  request,
  onClose,
  onPendingChange,
}: {
  request: ContinueInWorktreeRequest;
  onClose: () => void;
  /** The host keeps the dialog open while the steps run. */
  onPendingChange: (pending: boolean) => void;
}) {
  const { gitService } = useServices();
  const { settings } = useSettings();
  const agent = useOrvletAgentService(request.workspacePath);
  const environmentService = useOptionalBaseWorkspaceServices()?.environmentService ?? null;
  const branchPrefix = resolveWorktreePreferences(settings?.gitWorkflow).branchPrefix;
  const [branchName, setBranchName] = useState("");
  const [baseRef, setBaseRef] = useState("HEAD");
  const [branches, setBranches] = useState<string[]>([]);
  const baseSelectRef = useRef<HTMLButtonElement>(null);
  const [nextStep, setNextStep] = useState(request.nextStep ?? "");
  const [changedFiles, setChangedFiles] = useState<number | null>(null);
  const [carry, setCarry] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      gitService.refresh({ workspacePath: request.workspacePath }),
      gitService.getLocalBranches({ workspacePath: request.workspacePath }),
    ])
      .then(([result, local]) => {
        if (cancelled) return;
        const paths = new Set([...result.unstagedChanges, ...result.stagedChanges].map((change) => change.path));
        setChangedFiles(paths.size);
        setCarry(paths.size > 0);
        setBranches(local.branches.map((branch) => branch.name));
      })
      .catch((nextError: unknown) => {
        if (!cancelled) setError(`This project is not a Git repository or Git could not read it: ${getErrorMessage(nextError)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [gitService, request.workspacePath]);

  // Ctrl+Shift+B opens this dialog for the base branch; put the picker in reach.
  useEffect(() => {
    if (!request.focusBaseBranch) return;
    const timer = window.setTimeout(() => baseSelectRef.current?.focus(), 50);
    return () => window.clearTimeout(timer);
  }, [request.focusBaseBranch]);

  const handleContinue = async () => {
    setPending(true);
    onPendingChange(true);
    const outcome = await runContinueInWorktree(
      {
        readSession: (params) => agent.readSession(params),
        generateWorkspaceText: (params) => agent.generateWorkspaceText(params),
        createWorktree: (params) => gitService.createWorktree(params),
        reportCreated: (result) => {
          reportWorktreeFolderTrust(result);
          reportWorktreeSetup(result, environmentService);
        },
        startTask: requestStartSuggestedTask,
        notify: (message, variant) => toast(message, variant ? { variant } : undefined),
      },
      { workspacePath: request.workspacePath, sessionId: request.sessionId },
      {
        branchName,
        carryUncommittedChanges: carry && (changedFiles ?? 0) > 0,
        ...(nextStep.trim() ? { nextStep: nextStep.trim() } : {}),
        ...(baseRef && baseRef !== "HEAD" ? { baseRef } : {}),
        parentLabel: lastSegment(request.workspacePath),
      },
    );
    setPending(false);
    onPendingChange(false);
    if (outcome === "started") onClose();
  };

  return (
    <DialogContent className="max-w-lg gap-4" data-testid="continue-in-worktree-dialog">
      <DialogHeader>
        <DialogTitle>Continue in a new worktree</DialogTitle>
        <DialogDescription>
          Creates a separate checkout on a new <code>{branchPrefix}…</code> branch from this project&apos;s current
          commit and starts a new task there with a summary of this one. This task and its checkout stay as they are.
        </DialogDescription>
      </DialogHeader>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void handleContinue();
        }}
      >
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="continue-worktree-branch">Branch name</Label>
          <Input
            id="continue-worktree-branch"
            value={branchName}
            placeholder="The task's title"
            autoFocus
            data-testid="continue-in-worktree-branch"
            onChange={(event) => setBranchName(event.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="continue-worktree-base">Base branch</Label>
          <Select
            value={baseRef}
            onValueChange={(value) => {
              setBaseRef(value);
              if (value !== "HEAD") setCarry(false);
            }}
          >
            <SelectTrigger id="continue-worktree-base" ref={baseSelectRef} data-testid="continue-in-worktree-base" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="HEAD">Current HEAD (this checkout)</SelectItem>
              {branches.map((name) => (
                <SelectItem key={name} value={name}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-ui-base text-foreground-subtle">
            {baseRef === "HEAD"
              ? "The new branch starts at this checkout's current commit."
              : `The new branch starts at ${baseRef}; uncommitted changes cannot be brought over.`}
          </p>
        </div>
        <label className="flex items-start gap-2 text-ui-base text-foreground">
          <Checkbox
            className="mt-0.5"
            checked={carry && (changedFiles ?? 0) > 0}
            disabled={!changedFiles || baseRef !== "HEAD"}
            data-testid="continue-in-worktree-carry"
            onCheckedChange={(checked) => setCarry(checked === true)}
          />
          <span>
            Bring uncommitted changes
            <span className="block text-foreground-subtle">
              {changedFiles === null
                ? "Checking…"
                : changedFiles === 0
                  ? "There are no uncommitted changes."
                  : `${changedFiles} changed ${changedFiles === 1 ? "file is" : "files are"} copied to the worktree, staged state included. They also stay here.`}
            </span>
          </span>
        </label>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="continue-worktree-next">Next step (optional)</Label>
          <Textarea
            id="continue-worktree-next"
            rows={3}
            value={nextStep}
            placeholder="With a next step the new task starts right away; without one it waits for you."
            data-testid="continue-in-worktree-next"
            onChange={(event) => setNextStep(event.target.value)}
          />
        </div>
        {error ? <p className="text-ui-base text-destructive">{error}</p> : null}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={pending || changedFiles === null || Boolean(error)} data-testid="continue-in-worktree-confirm">
            {pending ? <LoaderIcon className="animate-spin" /> : null}
            Continue
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

export function ContinueInWorktreeDialogHost() {
  const [request, setRequest] = useState<ContinueInWorktreeRequest | null>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => addContinueInWorktreeListener((next) => setRequest((current) => current ?? next)), []);
  return (
    <Dialog open={request !== null} onOpenChange={(open) => !open && !pending && setRequest(null)}>
      {request ? (
        <ContinueInWorktreeForm
          key={`${request.workspacePath}\u0000${request.sessionId}`}
          request={request}
          onClose={() => setRequest(null)}
          onPendingChange={setPending}
        />
      ) : null}
    </Dialog>
  );
}
