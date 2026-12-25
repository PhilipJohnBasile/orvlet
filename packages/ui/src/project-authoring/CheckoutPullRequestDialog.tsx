// "Check out PR #N" (specs/github.md, "Checking out a pull request"): the Local Host uses the
// user's own GitHub CLI to check the pull request out in a new managed worktree; the window then
// opens the worktree as its own project with the pull request's description in the new-task draft.
// Nothing is sent and nothing is pushed.
import { useState } from "react";
import { GitPullRequest, LoaderIcon } from "lucide-react";
import type { GitHubPullRequestCheckout, GitLabMergeRequest, GitLabMergeRequestCheckout } from "@orvlet/shared";
import { parseGitHubItemUrl, type GitHubRemoteItem } from "@orvlet/shared/github-remote-item";
import { Button } from "@/components/ui/button.js";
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
import { toast } from "@/components/ui/toast.js";
import { requestOpenWorktreeTask } from "@/git-action-menu/worktreeTaskEvents.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { errorText, type ProjectAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";

function isGitLabMergeRequestUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && /\/-\/merge_requests\/\d+\/?$/u.test(url.pathname);
  } catch {
    return false;
  }
}

function openMergeRequestTask(
  checkout: Pick<GitHubPullRequestCheckout, "worktreePath" | "branch" | "draftText" | "headMatches" | "folderTrust">,
  number: string,
  forge: "GitHub" | "GitLab",
  onClose: () => void,
): void {
  logger.info("[checkout-pr] checked out", { forge, number, branch: checkout.branch });
  toast(
    checkout.headMatches
      ? `Checked out ${number} into ${checkout.branch}. Review the draft, then send.`
      : `Checked out ${number} into ${checkout.branch}, but ${forge} reports another head commit. Refresh before reviewing.`,
    checkout.headMatches ? undefined : { variant: "warning" },
  );
  if (checkout.folderTrust?.status === "error") {
    toast(`The worktree will ask for folder trust: ${checkout.folderTrust.message}`, { variant: "warning" });
  }
  requestOpenWorktreeTask({ worktreePath: checkout.worktreePath, draftText: checkout.draftText });
  onClose();
}

export function CheckoutPullRequestDialog({
  target,
  initialPullRequest,
  onClose,
}: {
  target: ProjectAuthoringTarget;
  initialPullRequest?: string;
  onClose: () => void;
}) {
  const { gitService } = useServices();
  const [reference, setReference] = useState(initialPullRequest ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [item, setItem] = useState<GitHubRemoteItem | null>(null);
  const [gitLabItem, setGitLabItem] = useState<GitLabMergeRequest | null>(null);
  const trimmedReference = reference.trim();
  const isGitLabUrl = isGitLabMergeRequestUrl(trimmedReference);
  const canView = Boolean(parseGitHubItemUrl(reference)) || isGitLabUrl;

  // Read-only: shows the description, discussion and diff of a pull request or issue link (or GitLab MR) without a clone.
  const view = async () => {
    setBusy(true);
    setError(null);
    setItem(null);
    setGitLabItem(null);
    try {
      if (isGitLabUrl) {
        const result = await gitService.viewGitLabMergeRequestByUrl({
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          url: trimmedReference,
        });
        if (!result.ok) {
          setError(result.error.message);
          return;
        }
        setGitLabItem(result.value);
        return;
      }
      const result = await gitService.viewGitHubItem({ url: trimmedReference });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setItem(result.value);
    } catch (viewError) {
      setError(errorText(viewError));
    } finally {
      setBusy(false);
    }
  };

  const checkout = async () => {
    setBusy(true);
    setError(null);
    try {
      if (isGitLabMergeRequestUrl(reference.trim())) {
        const result = await gitService.startGitLabMergeRequestFromUrl({
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          url: reference.trim(),
        });
        if (!result.ok) {
          setError(result.error.message);
          return;
        }
        const mergeRequest: GitLabMergeRequestCheckout = result.value;
        openMergeRequestTask(mergeRequest, `!${mergeRequest.iid}`, "GitLab", onClose);
        return;
      }
      const result = await gitService.checkoutPullRequest({
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
        pullRequest: reference.trim(),
      });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      const checkout: GitHubPullRequestCheckout = result.value;
      openMergeRequestTask(checkout, `#${checkout.number}`, "GitHub", onClose);
    } catch (checkoutError) {
      setError(errorText(checkoutError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-w-lg gap-4" data-testid="checkout-pr-dialog">
        <DialogHeader>
          <DialogTitle>Check out pull or merge request</DialogTitle>
          <DialogDescription>
            Uses your GitHub CLI for pull requests (without it, Git and GitHub&apos;s API; public repositories
            need no sign-in) or your existing GitLab CLI for merge request URLs, then opens a new task in its own
            worktree with a draft. Your current checkout stays put; nothing is sent or pushed.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (reference.trim()) void checkout();
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="checkout-pr-reference">Pull or merge request</Label>
            <Input
              id="checkout-pr-reference"
              data-testid="checkout-pr-reference"
              value={reference}
              placeholder="12, #12, or a GitHub or GitLab request URL"
              autoFocus
              onChange={(event) => {
                setReference(event.target.value);
                setItem(null);
                setGitLabItem(null);
                setError(null);
              }}
            />
          </div>
          {error ? <p className="text-ui-base text-destructive" data-testid="checkout-pr-error">{error}</p> : null}
          {gitLabItem ? (
            <section className="flex max-h-96 flex-col gap-2 overflow-auto rounded-md border p-3" data-testid="checkout-pr-gitlab-item">
              <h3 className="text-ui-base font-medium">
                <a href={gitLabItem.url} target="_blank" rel="noreferrer" className="hover:underline">
                  {gitLabItem.title}
                </a>{" "}
                <span className="text-muted-foreground">
                  !{gitLabItem.iid} · {gitLabItem.state}
                  {gitLabItem.isDraft ? " · draft" : ""}
                  {gitLabItem.author ? ` · ${gitLabItem.author}` : ""}
                </span>
              </h3>
              <p className="text-ui-sm text-muted-foreground">
                {gitLabItem.sourceBranch} → {gitLabItem.targetBranch}
                {gitLabItem.headSha ? ` · ${gitLabItem.headSha.slice(0, 7)}` : ""}
              </p>
              <p className="whitespace-pre-wrap text-ui-base" data-testid="checkout-pr-gitlab-item-body">
                {gitLabItem.description || "No description."}
              </p>
              <p className="text-ui-sm text-muted-foreground">
                Nothing was cloned. Choose Check out to open this merge request in its own worktree.
              </p>
            </section>
          ) : null}
          {item ? (
            <section className="flex max-h-96 flex-col gap-2 overflow-auto rounded-md border p-3" data-testid="checkout-pr-item">
              <h3 className="text-ui-base font-medium">
                {item.title} <span className="text-muted-foreground">#{item.ref.number} · {item.state}{item.author ? ` · ${item.author}` : ""}</span>
              </h3>
              {item.head ? <p className="text-ui-sm text-muted-foreground">{item.head} → {item.base}</p> : null}
              <p className="whitespace-pre-wrap text-ui-base" data-testid="checkout-pr-item-body">{item.body || "No description."}</p>
              {item.comments.length > 0 ? (
                <ul className="flex flex-col gap-1" data-testid="checkout-pr-item-comments">
                  {item.comments.map((comment, index) => (
                    <li key={`${comment.createdAt}-${index}`} className="text-ui-sm">
                      <span className="font-medium">{comment.author ?? "someone"}</span>
                      {comment.path ? <span className="text-muted-foreground"> on {comment.path}{comment.line ? `:${comment.line}` : ""}</span> : null}
                      <span className="whitespace-pre-wrap">: {comment.body}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {item.commentsTruncated ? <p className="text-ui-sm text-muted-foreground">Only the first comments are shown.</p> : null}
              {item.diff ? (
                <pre className="max-h-48 overflow-auto font-mono text-ui-sm" data-testid="checkout-pr-item-diff">{item.diff.text}{item.diff.truncated ? "\n… diff truncated" : ""}</pre>
              ) : null}
              <p className="text-ui-sm text-muted-foreground">
                {item.checkoutOffered
                  ? "Nothing was cloned. Choose Check out to open this pull request in its own worktree."
                  : "Nothing was cloned."}
              </p>
            </section>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button type="button" variant="outline" disabled={busy || !canView} data-testid="checkout-pr-view" onClick={() => void view()}>
              View without cloning
            </Button>
            <Button type="submit" disabled={busy || !reference.trim()} data-testid="checkout-pr-submit">
              {busy ? <LoaderIcon className="animate-spin" /> : <GitPullRequest className="size-4" />}
              Check out
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
