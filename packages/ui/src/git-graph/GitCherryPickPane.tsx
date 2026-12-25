import { useEffect, useRef, useState } from "react";
import type { IGitService } from "@orvlet/services";
import type { GitCherryPickPreviewResult, GitConflictPreviewTargets } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { GitOperationControls } from "./GitOperationControls.js";
import { useGitWorkbenchResource } from "./useGitWorkbenchResource.js";

const loadHead = (gitService: IGitService, workspacePath: string, workspaceIdentity?: string) => gitService.getConflictPreviewTargets({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

/** Cherry-pick dry run for selected commits, then an optional real cherry-pick (specs/git-conflict-preview.md). */
export function GitCherryPickPane({ workspacePath, workspaceIdentity, initialCommits }: { workspacePath: string; workspaceIdentity?: string; initialCommits: string[] }) {
  const head = useGitWorkbenchResource<GitConflictPreviewTargets>(workspacePath, loadHead, workspaceIdentity);
  const confirm = useConfirmDialog();
  const [commitsText, setCommitsText] = useState(initialCommits.join(" "));
  const [preview, setPreview] = useState<GitCherryPickPreviewResult | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  // The preview and cherry-pick handlers set state after awaits; once the pane is gone they stop.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    setCommitsText(initialCommits.join(" "));
    setPreview(null);
  }, [initialCommits]);
  const commits = commitsText.split(/[\s,]+/u).filter(Boolean);
  const invalid = commits.find((commit) => !COMMIT.test(commit));
  const headCommitId = head.data?.headCommitId ?? null;

  const runPreview = async () => {
    if (!headCommitId || invalid || commits.length === 0 || previewing) return;
    setPreviewing(true);
    setError("");
    setPreview(null);
    try {
      const result = await head.gitService.previewCherryPick({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), headCommitId, commits });
      if (mounted.current) setPreview(result);
    } catch (failure) {
      if (mounted.current) setError(getErrorMessage(failure));
    } finally {
      if (mounted.current) setPreviewing(false);
    }
  };

  const cherryPick = async () => {
    if (!preview || preview.status !== "clean" || !headCommitId) return;
    const confirmed = await confirm({
      title: `Cherry-pick ${commits.length} commit${commits.length === 1 ? "" : "s"} onto HEAD?`,
      description: "The preview was clean. Orvlet saves the current tip as a backup ref first and runs git cherry-pick -x. Nothing is pushed.",
      confirmLabel: "Cherry-pick",
      testId: "git-cherry-pick-confirm",
    });
    if (!confirmed) return;
    const result = await head.run(
      (gitService) => gitService.cherryPickCommits({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), expectedHead: headCommitId, commits, confirmed: true }),
      (picked) => picked.message,
    );
    if (!mounted.current) return;
    if (result) setPreview(null);
    setRevision((current) => current + 1);
  };

  return (
    <section aria-label="Cherry-pick preview" className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground">
      <h2 className="text-ui-lg font-medium">Cherry-pick dry run</h2>
      <p className="text-ui-caption text-foreground-subtle">
        Git merges each commit onto HEAD in disposable storage, in order. Your checkout, index and refs are not touched. Uncommitted changes are excluded.
      </p>
      <label className="flex flex-col gap-1">
        <span>Commits to cherry-pick (full ids, in order)</span>
        <Input aria-label="Commits to cherry-pick" value={commitsText} onChange={(event) => { setCommitsText(event.target.value); setPreview(null); }} />
      </label>
      {invalid ? <p role="alert" className="text-warning">“{invalid.slice(0, 20)}” is not a full commit id.</p> : null}
      <div className="flex gap-2">
        <Button disabled={!headCommitId || Boolean(invalid) || commits.length === 0 || previewing || head.busy} onClick={() => void runPreview()}>
          {previewing ? "Previewing…" : "Preview cherry-pick"}
        </Button>
        <Button variant="outline" disabled={preview?.status !== "clean" || head.busy} onClick={() => void cherryPick()}>
          Cherry-pick
        </Button>
      </div>
      {head.error || error ? <p role="alert" className="break-words text-danger">{error || head.error}</p> : null}
      {head.notice ? <p role="status" className="break-words text-success">{head.notice}</p> : null}
      <GitOperationControls workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} operation="cherry-pick" revision={revision} />
      {preview ? (
        <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3" data-testid="git-cherry-pick-result" data-status={preview.status}>
          <p className="font-medium">{preview.reason}</p>
          <ol className="flex flex-col gap-1">
            {preview.steps.map((step) => (
              <li key={step.commitId} className="flex flex-col">
                <span>
                  <span className="font-mono">{step.commitId.slice(0, 7)}</span> ·{" "}
                  {step.status === "clean" ? "applies cleanly" : step.status === "conflicts" ? "conflicts" : "not computed (an earlier step conflicts)"}
                </span>
                {step.conflicts.length > 0 ? (
                  <ul aria-label={`Conflicts of ${step.commitId.slice(0, 7)}`} className="list-disc pl-5 font-mono text-ui-caption">
                    {step.conflicts.map((path) => <li key={path}>{path}</li>)}
                  </ul>
                ) : null}
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </section>
  );
}
