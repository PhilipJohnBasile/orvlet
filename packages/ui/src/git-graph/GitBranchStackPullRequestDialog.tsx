// Open stack pull requests (specs/git-branch-stacks.md, "Pull requests"): the chain preview and the
// draft choice before the Host opens one pull request per branch with `base = parent`, then the
// result with each pull request's number, base and whether it was created, moved or already correct.
import type { GitBranchStackPullRequestsResult } from "@orvlet/shared";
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

export function GitBranchStackPullRequestDialog({
  open,
  rootBranch,
  chain,
  draft,
  busy,
  error,
  onDraftChange,
  onOpenChange,
  onOpen,
}: {
  open: boolean;
  rootBranch: string;
  chain: ReadonlyArray<{ branch: string; parentBranch: string }>;
  draft: boolean;
  busy: boolean;
  error: string;
  onDraftChange: (draft: boolean) => void;
  onOpenChange: (open: boolean) => void;
  onOpen: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent
        className="max-h-[85vh] gap-4 overflow-y-auto sm:max-w-xl"
        data-testid="git-branch-stack-pr-dialog"
      >
        <DialogHeader>
          <DialogTitle>Open stack pull requests</DialogTitle>
          <DialogDescription>
            Opens one pull request for each branch below {rootBranch}, with the parent branch as its
            base. Branches must already be pushed; Orvlet does not push. An existing open pull
            request moves to its stack base instead of a second one being opened.
          </DialogDescription>
        </DialogHeader>
        <ul className="flex flex-col gap-1" aria-label="Pull requests to open">
          {chain.map((link) => (
            <li
              key={link.branch}
              className="flex min-w-0 items-center gap-2 rounded-md border border-border p-2 text-ui-sm"
              data-stack-pr-preview={link.branch}
            >
              <span className="min-w-0 truncate font-mono text-foreground">
                {link.branch} → {link.parentBranch}
              </span>
            </li>
          ))}
        </ul>
        <label className="flex items-center gap-2 text-ui-base text-foreground">
          <Checkbox
            checked={draft}
            onCheckedChange={(checked) => onDraftChange(checked === true)}
            data-testid="git-branch-stack-pr-draft"
          />
          Create as drafts
        </label>
        {error ? (
          <p role="alert" className="break-words text-danger">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy || chain.length === 0}
            onClick={onOpen}
            data-testid="git-branch-stack-pr-open"
          >
            {busy
              ? "Opening…"
              : `Open ${chain.length} pull request${chain.length === 1 ? "" : "s"}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function GitBranchStackPullRequestResult({
  result,
}: {
  result: GitBranchStackPullRequestsResult;
}) {
  return (
    <section
      className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3"
      aria-label="Stack pull requests"
      data-testid="git-branch-stack-pr-result"
    >
      <h3 className="font-medium">Pull requests from {result.rootBranch}</h3>
      <p role="status" className="text-ui-caption text-foreground-subtle">
        {result.message}
      </p>
      <ul className="flex flex-col gap-1">
        {result.pullRequests.map((pull) => (
          <li
            key={pull.branch}
            className="flex min-w-0 flex-wrap items-center gap-2 text-ui-sm"
            data-branch-stack-pr={pull.branch}
            data-stack-pr-action={pull.action}
          >
            <a
              href={pull.url}
              target="_blank"
              rel="noreferrer"
              className="font-medium text-foreground underline-offset-2 hover:underline"
            >
              #{pull.number}
            </a>
            <span className="min-w-0 truncate font-mono text-foreground">
              {pull.branch} → {pull.parentBranch}
            </span>
            <span className="text-foreground-subtle">{pull.action}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
