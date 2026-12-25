import { useState } from "react";
import type { IGitService } from "@orvlet/services";
import type { GitSubmoduleInfo, GitSubmoduleList, GitSubmoduleReview } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { useGitWorkbenchResource } from "./useGitWorkbenchResource.js";

const loadSubmodules = (gitService: IGitService, workspacePath: string, workspaceIdentity?: string) => gitService.listSubmodules({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });

const STATUS_LABEL: Record<GitSubmoduleInfo["status"], string> = {
  uninitialized: "Not initialized",
  clean: "Up to date",
  modified: "Local changes",
  "pointer-drift": "Checked-out commit differs from the recorded pointer",
  "staged-pointer": "New pointer staged",
  conflict: "Conflict",
};

/** Submodules with parent pointer review (specs/git-submodule-lifecycle.md). */
export function GitSubmodulesPane({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const list = useGitWorkbenchResource<GitSubmoduleList>(workspacePath, loadSubmodules, workspaceIdentity);
  const confirm = useConfirmDialog();
  const [review, setReview] = useState<GitSubmoduleReview | null>(null);
  const [reviewError, setReviewError] = useState("");

  const act = async (submodule: GitSubmoduleInfo, action: "init" | "update" | "sync" | "stage-pointer") => {
    if (action === "stage-pointer") {
      const confirmed = await confirm({
        title: `Stage the new pointer of ${submodule.path}?`,
        description: `The parent repository will record ${submodule.checkedOutCommit?.slice(0, 7) ?? "the checked-out commit"} for ${submodule.path} (git add). You commit it yourself.`,
        confirmLabel: "Stage pointer",
        testId: "git-submodule-stage-confirm",
      });
      if (!confirmed) return;
    }
    setReview(null);
    await list.run(
      (gitService) => gitService.runSubmoduleAction({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), path: submodule.path, action, ...(action === "stage-pointer" ? { confirmed: true as const } : {}) }),
      () => `${action === "stage-pointer" ? "Staged the pointer of" : action === "init" ? "Initialized" : action === "sync" ? "Synced the URL of" : "Updated"} ${submodule.path}.`,
    );
  };

  const reviewPointer = async (submodule: GitSubmoduleInfo) => {
    setReviewError("");
    setReview(null);
    try {
      setReview(await list.gitService.reviewSubmodulePointer({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), path: submodule.path }));
    } catch (error) {
      setReviewError(getErrorMessage(error));
    }
  };

  return (
    <section aria-label="Submodules" className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-ui-lg font-medium">Submodules</h2>
        <Button variant="outline" size="sm" disabled={list.loading || list.busy} onClick={() => void list.refresh()}>
          Refresh
        </Button>
      </div>
      <p className="text-ui-caption text-foreground-subtle">Listing reads local state only. Update may fetch from the submodule's URL.</p>
      {list.loading ? <p role="status">Reading submodules…</p> : null}
      {list.error ? <p role="alert" className="break-words text-danger">{list.error}</p> : null}
      {list.notice ? <p role="status" className="break-words text-success">{list.notice}</p> : null}
      {list.data?.submodules.length === 0 ? <p>This repository has no submodules.</p> : null}
      {list.data?.submodules.map((submodule) => (
        <div key={submodule.path} className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3" data-submodule-path={submodule.path} data-submodule-status={submodule.status}>
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono">{submodule.path}</span>
            <span className="text-ui-caption text-foreground-subtle">{STATUS_LABEL[submodule.status]}{submodule.hasLocalChanges && submodule.status !== "modified" ? " · local changes" : ""}</span>
          </div>
          <p className="break-all text-ui-caption text-foreground-subtle">{submodule.url ?? "No URL in .gitmodules"}</p>
          <p className="text-ui-caption">
            Recorded pointer {submodule.headPointer?.slice(0, 7) ?? "none"}
            {submodule.indexPointer && submodule.indexPointer !== submodule.headPointer ? ` · staged ${submodule.indexPointer.slice(0, 7)}` : ""}
            {" · checked out "}{submodule.checkedOutCommit?.slice(0, 7) ?? "nothing"}
            {submodule.describe ? ` (${submodule.describe})` : ""}
          </p>
          <div className="flex flex-wrap gap-2">
            {submodule.status === "uninitialized" ? <Button size="sm" variant="outline" disabled={list.busy} onClick={() => void act(submodule, "init")}>Init</Button> : null}
            <Button size="sm" variant="outline" disabled={list.busy || submodule.hasLocalChanges} onClick={() => void act(submodule, "update")}>Update</Button>
            <Button size="sm" variant="outline" disabled={list.busy} onClick={() => void act(submodule, "sync")}>Sync URL</Button>
            <Button size="sm" variant="outline" disabled={list.busy || submodule.status === "uninitialized"} onClick={() => void reviewPointer(submodule)}>Review pointer</Button>
            {submodule.status === "pointer-drift" ? (
              <Button size="sm" disabled={list.busy} onClick={() => void act(submodule, "stage-pointer")}>Stage pointer</Button>
            ) : null}
          </div>
          {review?.path === submodule.path ? (
            <div className="rounded-md border border-border p-2" data-testid="git-submodule-review">
              <p>{review.oldPointer?.slice(0, 7) ?? "none"} → {review.newPointer?.slice(0, 7) ?? "none"}</p>
              {review.problem ? <p className="text-warning">{review.problem}</p> : null}
              {review.added.length ? <p className="font-medium">Adds {review.added.length} commit{review.added.length === 1 ? "" : "s"}</p> : null}
              <ul className="list-disc pl-5">{review.added.map((commit) => <li key={commit.commitId}><span className="font-mono">{commit.commitId.slice(0, 7)}</span> {commit.subject}</li>)}</ul>
              {review.removed.length ? <p className="font-medium">Removes {review.removed.length} commit{review.removed.length === 1 ? "" : "s"}</p> : null}
              <ul className="list-disc pl-5">{review.removed.map((commit) => <li key={commit.commitId}><span className="font-mono">{commit.commitId.slice(0, 7)}</span> {commit.subject}</li>)}</ul>
              {!review.problem && review.added.length === 0 && review.removed.length === 0 ? <p>The pointer is unchanged.</p> : null}
            </div>
          ) : null}
        </div>
      ))}
      {reviewError ? <p role="alert" className="text-danger">{reviewError}</p> : null}
    </section>
  );
}
