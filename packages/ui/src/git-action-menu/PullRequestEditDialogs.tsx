import { useEffect, useState } from "react";
import {
  GITHUB_PULL_REQUEST_BODY_MAX_LENGTH,
  GITHUB_PULL_REQUEST_REVIEWERS_MAX_COUNT,
  GITHUB_PULL_REQUEST_TITLE_MAX_LENGTH,
  isGitHubReviewerEntry,
} from "@orvlet/shared";
import { LoaderIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge.js";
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
import { ForgeReferenceTextarea } from "@/forge-references/ForgeReferenceTextarea.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

/** Spec: specs/github.md ("Edit title and description", "Request reviewers"). */

export function canSavePullRequestEdit(title: string, body: string): boolean {
  const trimmed = title.trim();
  return trimmed.length > 0 && trimmed.length <= GITHUB_PULL_REQUEST_TITLE_MAX_LENGTH && body.length <= GITHUB_PULL_REQUEST_BODY_MAX_LENGTH;
}

/** Splits picker text (commas, spaces or lines) into the entries that would be sent. */
export function parseReviewerEntries(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/u).map((entry) => entry.trim()).filter(Boolean))];
}

export function reviewerEntriesIssue(entries: readonly string[], author?: string | null): string | null {
  if (entries.length === 0) return "Enter at least one GitHub username or team.";
  if (author && entries.some((entry) => entry.toLowerCase() === author.toLowerCase())) {
    return "You cannot request a review from the pull request's author.";
  }
  if (entries.length > GITHUB_PULL_REQUEST_REVIEWERS_MAX_COUNT) {
    return `Request at most ${GITHUB_PULL_REQUEST_REVIEWERS_MAX_COUNT} reviewers at a time.`;
  }
  const invalid = entries.find((entry) => !isGitHubReviewerEntry(entry));
  return invalid ? `"${invalid}" is not a GitHub username or team (use a login, or org/team).` : null;
}

export function EditPullRequestDialog({
  open,
  onOpenChange,
  workspacePath,
  workspaceIdentity,
  number,
  currentTitle,
  currentBody,
  headRefName,
  headSha,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspacePath: string;
  workspaceIdentity?: string;
  number: number;
  currentTitle: string;
  currentBody: string;
  headRefName?: string;
  headSha?: string | null;
  onSaved: () => void;
}) {
  const { gitService } = useServices();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const headLabel = [headRefName, headSha ? headSha.slice(0, 7) : ""].filter(Boolean).join(" @ ");

  useEffect(() => {
    if (!open) return;
    setTitle(currentTitle);
    setBody(currentBody);
    setError(null);
    setConfirming(false);
  }, [currentBody, currentTitle, open]);

  const save = async () => {
    setPending(true);
    setError(null);
    try {
      const result = await gitService.updatePullRequest({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        number,
        title,
        body,
      });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      toast(`Updated pull request #${number}.`);
      onOpenChange(false);
      onSaved();
    } catch (nextError) {
      setError(getErrorMessage(nextError));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="max-w-lg gap-4" data-testid="git-pr-edit-dialog">
        <DialogHeader>
          <DialogTitle>Edit pull request #{number}</DialogTitle>
          <DialogDescription>
            Changes the title and description on GitHub. Nothing else about the pull request changes.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (confirming) void save();
            else setConfirming(true);
          }}
        >
          {headLabel ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="git-pr-edit-head">
              Head: {headLabel}
            </p>
          ) : null}
          {confirming ? (
            <div className="flex flex-col gap-2" data-testid="git-pr-edit-confirm">
              <p className="text-ui-base">This replaces the title and description on GitHub for pull request #{number}.</p>
              <p className="text-ui-sm text-foreground-subtle">Title</p>
              <p className="text-ui-base" data-testid="git-pr-edit-confirm-title">{title.trim()}</p>
              <p className="text-ui-sm text-foreground-subtle">Description</p>
              <p className="whitespace-pre-wrap text-ui-base" data-testid="git-pr-edit-confirm-body">{body || "(empty)"}</p>
            </div>
          ) : null}
          <div className={confirming ? "hidden" : "flex flex-col gap-1.5"}>
            <Label htmlFor="git-pr-edit-title">Title</Label>
            <Input id="git-pr-edit-title" value={title} onChange={(event) => setTitle(event.target.value)} data-testid="git-pr-edit-title" />
          </div>
          <div className={confirming ? "hidden" : "flex flex-col gap-1.5"}>
            <Label htmlFor="git-pr-edit-body">Description</Label>
            <ForgeReferenceTextarea draftKey={number} workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} id="git-pr-edit-body" rows={6} value={body} onChange={(event) => setBody(event.target.value)} data-testid="git-pr-edit-body" />
          </div>
          {error ? <p className="text-ui-base text-destructive">{error}</p> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={() => (confirming ? setConfirming(false) : onOpenChange(false))}>
              {confirming ? "Back" : "Cancel"}
            </Button>
            <Button type="submit" disabled={pending || !canSavePullRequestEdit(title, body)} data-testid="git-pr-edit-save">
              {pending ? <LoaderIcon className="animate-spin" /> : null}
              {confirming ? `Update #${number} on GitHub` : "Review changes"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function RequestPullRequestReviewersDialog({
  open,
  onOpenChange,
  workspacePath,
  workspaceIdentity,
  number,
  currentReviewers,
  author,
  onRequested,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspacePath: string;
  workspaceIdentity?: string;
  number: number;
  currentReviewers: readonly string[];
  author?: string | null;
  onRequested: () => void;
}) {
  const { gitService } = useServices();
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const entries = parseReviewerEntries(text);
  const issue = text.trim() ? reviewerEntriesIssue(entries, author) : null;

  useEffect(() => {
    if (!open) return;
    setText("");
    setError(null);
  }, [open]);

  const submit = async () => {
    setPending(true);
    setError(null);
    try {
      const result = await gitService.requestPullRequestReviewers({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        number,
        reviewers: entries,
        ...(author ? { author } : {}),
      });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      toast(`Requested ${entries.length === 1 ? "a review" : `${entries.length} reviews`} on pull request #${number}.`);
      onOpenChange(false);
      onRequested();
    } catch (nextError) {
      setError(getErrorMessage(nextError));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="max-w-lg gap-4" data-testid="git-pr-reviewers-dialog">
        <DialogHeader>
          <DialogTitle>Request reviewers for #{number}</DialogTitle>
          <DialogDescription>
            Asks GitHub users or teams to review this pull request. Reviewers already requested stay requested.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          {currentReviewers.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <p className="text-ui-sm text-foreground-subtle">Already requested</p>
              <div className="flex flex-wrap gap-1.5" data-testid="git-pr-reviewers-current">
                {currentReviewers.map((reviewer) => (
                  <Badge key={reviewer} variant="outline">
                    {reviewer}
                  </Badge>
                ))}
              </div>
            </div>
          ) : (
            <p className="text-ui-sm text-foreground-subtle">No reviewers requested yet.</p>
          )}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="git-pr-reviewers-input">Reviewers</Label>
            <Input
              id="git-pr-reviewers-input"
              value={text}
              placeholder="octocat, acme/reviewers"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setText(event.target.value)}
              data-testid="git-pr-reviewers-input"
            />
            <p className="text-ui-sm text-foreground-subtle">
              GitHub usernames or teams as org/team, separated by commas or spaces. At most {GITHUB_PULL_REQUEST_REVIEWERS_MAX_COUNT} at a time.
            </p>
          </div>
          {entries.length > 0 && !issue ? (
            <div className="flex flex-wrap gap-1.5" data-testid="git-pr-reviewers-picked">
              {entries.map((entry) => (
                <Badge key={entry} variant="secondary">
                  {entry}
                </Badge>
              ))}
            </div>
          ) : null}
          {issue ? <p className="text-ui-base text-destructive">{issue}</p> : null}
          {error ? <p className="text-ui-base text-destructive">{error}</p> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || entries.length === 0 || Boolean(issue)} data-testid="git-pr-reviewers-request">
              {pending ? <LoaderIcon className="animate-spin" /> : null}
              Request review
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
