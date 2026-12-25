/* oxlint-disable eslint(max-lines) -- The PR section keeps status, checks, comments, token setup and the create confirmation on one refresh owner. */
import { ReviewVerdictPanel } from "@/git-action-menu/ReviewVerdictPanel.js";
import { probeProblem, useGitAuthProblemStore } from "@/git-action-menu/gitAuthProblem.js";
import { useEffect, useState } from "react";
import type { GitHubCheck, GitHubCheckState, GitHubError, ReviewComment, ReviewGuideRunState } from "@orvlet/shared";
import {
  ExternalLinkIcon,
  GitPullRequestIcon,
  LoaderIcon,
  MessageSquareIcon,
  RefreshCw,
  SquarePenIcon,
} from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Badge } from "@/components/ui/badge.js";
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
import { ForgeReferenceTextarea } from "@/forge-references/ForgeReferenceTextarea.js";
import { toast } from "@/components/ui/toast.js";
import { sendTextToTaskComposer } from "@/git-action-menu/fixChecksToComposer.js";
import { sendReviewCommentsToComposer } from "@/git-action-menu/reviewCommentsToComposer.js";
import { SubmitPullRequestReviewDialog } from "@/git-action-menu/SubmitPullRequestReviewDialog.js";
import { PullRequestChecksList } from "@/git-action-menu/PullRequestChecksList.js";
import { PullRequestEngagementPanel } from "@/git-action-menu/PullRequestEngagementPanel.js";
import { EditPullRequestDialog, RequestPullRequestReviewersDialog } from "@/git-action-menu/PullRequestEditDialogs.js";
import {
  DraftPullRequestDescriptionDialog,
  generatePullRequestDraft,
  type PullRequestDraft,
} from "@/git-action-menu/DraftPullRequestDescriptionDialog.js";
import { useGitHubPullRequest } from "@/git-action-menu/useGitHubPullRequest.js";
import { PullRequestFollowUps, type BranchSyncFacts } from "@/git-action-menu/PullRequestFollowUpBar.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { planSummaryTitle } from "@orvlet/shared/plan-summary";
import { useTaskPlanSummary } from "@/GitPane/useTaskPlanSummary.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { PullRequestWatchControls } from "@/pull-request-watch/PullRequestWatchControls.js";
import { isLocalAuthoringTarget, requestProjectAuthoring } from "@/project-authoring/projectAuthoringRequests.js";

function describeError(error: GitHubError): string {
  if (error.code === "rate-limited" && error.resetAt) {
    return `${error.message} The limit resets at ${new Date(error.resetAt).toLocaleTimeString()}.`;
  }
  return error.message;
}

function needsSetup(error: GitHubError | null): boolean {
  return error?.code === "not-configured" || error?.code === "gh-not-installed" || error?.code === "auth";
}

function summarizeChecks(checks: readonly GitHubCheck[]): string {
  if (checks.length === 0) return "No checks reported.";
  const count = (state: GitHubCheckState) => checks.filter((check) => check.state === state).length;
  const parts = [
    count("fail") ? `${count("fail")} failing` : null,
    count("pending") ? `${count("pending")} pending` : null,
    count("pass") ? `${count("pass")} passing` : null,
  ].filter(Boolean);
  return parts.join(", ") || `${checks.length} skipped`;
}

function TokenForm({
  workspacePath,
  host,
  hasToken,
  onSaved,
}: {
  workspacePath: string;
  host: string | null;
  hasToken: boolean;
  onSaved: () => void;
}) {
  const { gitService } = useServices();
  const [token, setToken] = useState("");
  const [pending, setPending] = useState(false);
  const save = async () => {
    setPending(true);
    try {
      const result = await gitService.saveGitHubToken({ workspacePath, token, ...(host ? { host } : {}) });
      setToken("");
      if (result.ok) {
        toast(`Saved a token for ${result.value.host}.`);
        onSaved();
      } else {
        toast(result.error.message);
      }
    } catch (error) {
      toast(getErrorMessage(error));
    } finally {
      setPending(false);
    }
  };
  const clear = async () => {
    setPending(true);
    try {
      const result = await gitService.clearGitHubToken({ workspacePath, ...(host ? { host } : {}) });
      toast(result.ok ? `Removed the token for ${result.value.host}.` : result.error.message);
      onSaved();
    } finally {
      setPending(false);
    }
  };
  return (
    <form
      className="flex flex-col gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (token.trim()) void save();
      }}
    >
      <Label htmlFor="git-github-token">GitHub token{host ? ` for ${host}` : ""}</Label>
      <div className="flex items-center gap-1.5">
        <Input
          id="git-github-token"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          placeholder={hasToken ? "A token is saved" : "github_pat_…"}
          onChange={(event) => setToken(event.target.value)}
        />
        <Button type="submit" size="sm" disabled={pending || !token.trim()}>
          Save
        </Button>
        {hasToken ? (
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => void clear()}>
            Remove
          </Button>
        ) : null}
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        Stored in this computer's secure credential storage and used only for this host's API.
      </p>
    </form>
  );
}

export function CreatePullRequestDialog({
  open,
  onOpenChange,
  workspacePath,
  workspaceIdentity,
  branchName,
  initialDraft,
  bodyNote,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspacePath: string;
  workspaceIdentity?: string;
  branchName: string | null;
  /** Text from Draft description, edited by the user; nothing is posted until they confirm here. */
  initialDraft?: PullRequestDraft | null;
  /** Where the prefilled description came from (the finished plan's summary), shown under it. */
  bodyNote?: string | null;
  onCreated: () => void;
}) {
  const { gitService } = useServices();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [base, setBase] = useState("main");
  const [draft, setDraft] = useState(true);
  const [pending, setPending] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [compare, setCompare] = useState<{ url: string | null; reason: string | null } | null>(null);
  const platform = useOptionalPlatform();

  useEffect(() => {
    if (!open) return;
    setCompare(null);
    setTitle(initialDraft?.title ?? (branchName ? branchName.replace(/^[^/]+\//, "").replace(/[-_/]+/g, " ") : ""));
    setBody(initialDraft?.body ?? "");
    setBase(initialDraft?.base || "main");
    setDraft(true);
    setError(null);
  }, [branchName, initialDraft, open]);

  const generate = async () => {
    setGenerating(true);
    setError(null);
    const result = await generatePullRequestDraft(gitService, {
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      base,
    });
    setGenerating(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setTitle(result.draft.title);
    setBody(result.draft.body);
    setBase(result.draft.base);
  };

  const submit = async () => {
    setPending(true);
    setError(null);
    try {
      const result = await gitService.createPullRequest({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        title,
        body,
        base,
        draft,
      });
      if (!result.ok) {
        setError(describeError(result.error));
        if (needsSetup(result.error)) {
          // gh missing or signed out: offer the prefilled compare page and say why.
          setCompare(
            await gitService
              .getPullRequestCompareUrl({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), base, title, body })
              .catch(() => null),
          );
        }
        return;
      }
      toast(`Created pull request #${result.value.number}.`);
      onOpenChange(false);
      onCreated();
    } catch (nextError) {
      setError(getErrorMessage(nextError));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="max-w-lg gap-4" data-testid="git-create-pr-dialog">
        <DialogHeader>
          <DialogTitle>Create pull request</DialogTitle>
          <DialogDescription>
            Opens a pull request from <code>{branchName}</code> on GitHub. The branch must already be
            pushed; Orvlet does not push for you.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="git-pr-title">Title</Label>
            <Input id="git-pr-title" value={title} onChange={(event) => setTitle(event.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="git-pr-body">Description</Label>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={pending || generating}
                onClick={() => void generate()}
                data-testid="git-pr-generate"
              >
                {generating ? <LoaderIcon className="animate-spin" /> : null}
                Generate
              </Button>
            </div>
            <ForgeReferenceTextarea draftKey={branchName ?? "create"} workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} id="git-pr-body" rows={5} value={body} onChange={(event) => setBody(event.target.value)} />
            {bodyNote ? (
              <p className="text-ui-sm text-foreground-subtle" data-testid="git-pr-body-note">
                {bodyNote}
              </p>
            ) : null}
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="git-pr-base">Base branch</Label>
            <Input id="git-pr-base" value={base} onChange={(event) => setBase(event.target.value)} />
          </div>
          <label className="flex items-center gap-2 text-ui-base text-foreground">
            <Checkbox checked={draft} onCheckedChange={(checked) => setDraft(checked === true)} />
            Create as draft
          </label>
          {error ? <p className="text-ui-base text-destructive">{error}</p> : null}
          {compare?.url ? (
            <Button type="button" variant="outline" size="sm" onClick={() => void platform?.openExternal(compare.url as string)} data-testid="git-pr-open-compare">
              Open the prefilled GitHub compare page
            </Button>
          ) : compare?.reason ? (
            <p className="text-ui-sm text-foreground-subtle">{compare.reason}</p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || generating || !title.trim() || !base.trim()}>
              {pending ? <LoaderIcon className="animate-spin" /> : null}
              Create pull request
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Mounted only while the PR section is open; unmounting stops its refresh interval. */
export function GitPanePullRequest({
  workspacePath,
  workspaceIdentity,
  taskId = null,
  savedReviewComments,
  branchSync,
  onRepositoryChanged,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  /** The task this pane belongs to; the one a watch sends follow-ups to (specs/pull-request-watch.md). */
  taskId?: string | null;
  /** Open task's saved review comments available for one-click import into a PR review (specs/diff-review.md). */
  savedReviewComments?: readonly ReviewComment[];
  /** The checkout's branch and its position against origin (from the Git pane's summary). */
  branchSync?: BranchSyncFacts;
  /** Called after an action that changes the checkout's position against origin (push), so the Git summary refreshes. */
  onRepositoryChanged?: () => void;
}) {
  const state = useGitHubPullRequest({ workspacePath, workspaceIdentity, open: true });
  const { gitService } = useServices();
  const [createOpen, setCreateOpen] = useState(false);
  const [createDraft, setCreateDraft] = useState<PullRequestDraft | null>(null);
  const [draftOpen, setDraftOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [reviewersOpen, setReviewersOpen] = useState(false);
  const [guideRun, setGuideRun] = useState<ReviewGuideRunState | null>(null);
  const { status, pullRequest, checks, comments, error, loading } = state;
  const branchName = status?.branchName ?? null;
  const localAuthoring = isLocalAuthoringTarget({ workspaceIdentity });
  useEffect(() => {
    setGuideRun(null);
    if (!pullRequest || !localAuthoring || typeof gitService.getReviewGuideRun !== "function") return;
    let cancelled = false;
    void gitService
      .getReviewGuideRun({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        number: pullRequest.number,
      })
      .then((run) => {
        if (!cancelled) setGuideRun(run);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [gitService, localAuthoring, pullRequest, workspaceIdentity, workspacePath]);
  // The finished plan's summary becomes the description of a new pull request (specs/plan-pr-summary.md).
  const planSummary = useTaskPlanSummary({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), sessionId: taskId });

  const failingCount = checks.filter((check) => check.state === "fail").length;
  const [fixingChecks, setFixingChecks] = useState(false);
  // "Fix in Checks" (specs/pull-request-watch.md): an unsent draft the user edits before sending.
  const fixChecks = async () => {
    if (!pullRequest) return;
    setFixingChecks(true);
    try {
      const draft = await gitService.getFailingChecksDraft({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        number: pullRequest.number,
      });
      if (!draft.ok) {
        toast(draft.error.message, { variant: "warning" });
        return;
      }
      const target = sendTextToTaskComposer({ workspacePath, workspaceIdentity, taskId, text: draft.value.text });
      const count = draft.value.failingChecks.length;
      const what = `${count} failing ${count === 1 ? "check" : "checks"}${draft.value.logRuns > 0 ? " with their logs" : ""}`;
      toast(target === "composer" ? `Added ${what} to the task. Edit it, then send.` : `Put ${what} in the new-task draft. Edit it, then send.`);
    } catch (nextError) {
      toast(getErrorMessage(nextError), { variant: "warning" });
    } finally {
      setFixingChecks(false);
    }
  };

  const sendComments = () => {
    const target = sendReviewCommentsToComposer({ workspacePath, workspaceIdentity, comments });
    if (target === "composer") toast(`Added ${comments.length} review ${comments.length === 1 ? "comment" : "comments"} to the task. Review them, then send.`);
    else if (target === "draft") toast("Put the review comments in the new-task draft. Review them, then send.");
  };

  return (
    <div className="flex flex-col gap-2" data-testid="git-pr-section">
      <div className="flex items-center gap-1.5">
        {!pullRequest && !needsSetup(error) && error?.code !== "no-remote" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!branchName || !status?.method}
            onClick={() => {
              setCreateDraft(planSummary ? { title: planSummaryTitle(planSummary.summary), body: planSummary.text, base: "main" } : null);
              setCreateOpen(true);
            }}
            data-testid="git-create-pr"
          >
            <GitPullRequestIcon />
            Create pull request…
          </Button>
        ) : null}
        {error?.code === "no-remote" && isLocalAuthoringTarget({ workspaceIdentity }) ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => requestProjectAuthoring({ kind: "publish-repository", target: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) } })}
            data-testid="git-publish-repository"
          >
            Publish repository…
          </Button>
        ) : null}
        {pullRequest && localAuthoring ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => requestProjectAuthoring({ kind: "review-guide", number: pullRequest.number, target: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) } })}
              data-testid="git-pr-guide"
            >
              Guide…
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => requestProjectAuthoring({ kind: "review-guide", number: pullRequest.number, initialTab: "batch", target: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) } })}
              data-testid="git-pr-guide-batch"
            >
              Batch guides…
            </Button>
            {guideRun?.status === "running" ? (
              <Badge variant="outline" data-testid="git-pr-guide-run-status">Guide writing…</Badge>
            ) : guideRun?.status === "failed" ? (
              <Badge variant="outline" className="text-destructive" title={guideRun.error} data-testid="git-pr-guide-run-status">Guide run failed</Badge>
            ) : null}
          </>
        ) : status?.repository && localAuthoring ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => requestProjectAuthoring({ kind: "review-guide", initialTab: "batch", target: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) } })}
            data-testid="git-pr-guide-batch"
          >
            Batch guides…
          </Button>
        ) : null}
        {branchName ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => setDraftOpen(true)} data-testid="git-pr-draft">
            Draft description…
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="ghost" disabled={loading} onClick={() => void state.refresh()}>
          <RefreshCw className={cn(loading && "animate-spin")} />
          Refresh
        </Button>
        {/* Without GitHub CLI the checkout takes the Git route (specs/github.md, "Without GitHub CLI"). */}
        {status?.repository && isLocalAuthoringTarget({ workspaceIdentity }) ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() =>
              requestProjectAuthoring({
                kind: "checkout-pr",
                target: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
              })
            }
            data-testid="git-checkout-pr"
          >
            Check out PR…
          </Button>
        ) : null}
        {status?.method ? (
          <span className="ml-auto text-ui-sm text-foreground-subtle">
            via {status.method === "gh" ? "GitHub CLI" : "saved token"}
          </span>
        ) : null}
      </div>

      {error ? (
        <div className="flex flex-col gap-2" data-testid="git-pr-error">
          <p className={cn("text-ui-base", needsSetup(error) ? "text-foreground" : "text-destructive")}>
            {describeError(error)}
          </p>
          {needsSetup(error) ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="self-start"
                data-testid="git-pr-auth-help"
                onClick={() =>
                  void gitService
                    .probeGitHubAuth({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })
                    .then((probe) => {
                      if (!probe.ok) return toast(probe.error.message, { variant: "warning" });
                      const problem = probeProblem(probe.value);
                      if (problem) useGitAuthProblemStore.getState().report(problem);
                      else toast("GitHub CLI is signed in.");
                    })
                    .catch((nextError) => toast(getErrorMessage(nextError), { variant: "warning" }))
                }
              >
                Sign-in help…
              </Button>
              <p className="text-ui-sm text-foreground-subtle">
                With GitHub CLI installed and signed in (<code>gh auth login</code>), Orvlet uses it
                directly. Otherwise, add a fine-grained token with pull request read and write access.
              </p>
              <TokenForm
                workspacePath={workspacePath}
                host={status?.repository?.host ?? null}
                hasToken={status?.hasToken ?? false}
                onSaved={() => void state.refresh()}
              />
            </>
          ) : null}
        </div>
      ) : null}

      {!error && status && !pullRequest && !loading ? (
        <p className="text-ui-base text-foreground-subtle" data-testid="git-pr-empty">
          {branchName ? `No pull request for ${branchName}.` : "Check out a branch to open a pull request."}
        </p>
      ) : null}

      {pullRequest ? (
        <div className="flex flex-col gap-2" data-testid="git-pr-details">
          <a
            href={pullRequest.url}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1.5 text-ui-base text-foreground hover:underline"
          >
            <GitPullRequestIcon className="size-4 shrink-0" />
            <span className="truncate">
              #{pullRequest.number} {pullRequest.title}
            </span>
            <ExternalLinkIcon className="size-3.5 shrink-0 text-foreground-subtle" />
          </a>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={pullRequest.state === "open" ? "secondary" : "outline"}>
              {pullRequest.isDraft && pullRequest.state === "open" ? "Draft" : pullRequest.state}
            </Badge>
            {pullRequest.reviewDecision ? (
              <Badge variant="outline">{pullRequest.reviewDecision.toLowerCase().replace(/_/g, " ")}</Badge>
            ) : null}
            <span className="text-ui-sm text-foreground-subtle">
              {pullRequest.headRefName} → {pullRequest.baseRefName}
            </span>
            {pullRequest.state === "open" ? (
              <span className="ml-auto flex items-center gap-1.5">
                <Button type="button" size="sm" variant="outline" onClick={() => setEditOpen(true)} data-testid="git-pr-edit">
                  Edit…
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={() => setReviewersOpen(true)} data-testid="git-pr-request-reviewers">
                  Request reviewers…
                </Button>
                {pullRequest.headSha ? (
                  <Button type="button" size="sm" variant="outline" onClick={() => setReviewOpen(true)} data-testid="git-pr-review">
                    <SquarePenIcon />
                    Review…
                  </Button>
                ) : null}
              </span>
            ) : null}
          </div>

          {pullRequest.state === "open" ? (
            <PullRequestEngagementPanel
              workspacePath={workspacePath}
              workspaceIdentity={workspaceIdentity}
              number={pullRequest.number}
              labels={pullRequest.labels ?? []}
              body={pullRequest.body ?? ""}
              onChanged={() => void state.refresh({ force: true })}
            />
          ) : null}

          {branchSync ? (
            <PullRequestFollowUps
              workspacePath={workspacePath}
              workspaceIdentity={workspaceIdentity}
              taskId={taskId}
              pullRequest={pullRequest}
              sync={branchSync}
              onOptimisticPullRequest={state.applyOptimisticPullRequest}
              onRestorePullRequest={state.restorePullRequest}
              onChanged={() => {
                void state.refresh({ force: true });
                onRepositoryChanged?.();
              }}
            />
          ) : null}

          <PullRequestWatchControls
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            taskId={taskId}
            number={pullRequest.number}
            prOpen={pullRequest.state === "open"}
          />

          <PullRequestChecksList
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            checks={checks}
            summaryText={summarizeChecks(checks)}
            pullRequestOpen={pullRequest.state === "open"}
            failingCount={failingCount}
            fixingChecks={fixingChecks}
            onFixChecks={() => void fixChecks()}
            onChanged={() => void state.refresh({ force: true })}
          />

          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5">
              <p className="text-ui-sm text-foreground-subtle">
                {comments.length === 0 ? "No review comments." : `${comments.length} review ${comments.length === 1 ? "comment" : "comments"}`}
              </p>
              {comments.length > 0 ? (
                <Button type="button" size="sm" variant="outline" className="ml-auto" onClick={sendComments} data-testid="git-pr-send-comments">
                  <MessageSquareIcon />
                  Send to task
                </Button>
              ) : null}
            </div>
            {comments.length > 0 && pullRequest.state === "open" ? (
              <ReviewVerdictPanel workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} number={pullRequest.number} comments={comments} />
            ) : null}
            <ul className="flex max-h-64 flex-col gap-1 overflow-auto">
              {comments.map((comment) => (
                <li key={comment.id} className="rounded-md border border-border px-2 py-1">
                  <div className="truncate text-ui-sm text-foreground-subtle">
                    {comment.author ?? "unknown"} · {comment.path}
                    {comment.line ? `:${comment.line}` : ""}
                  </div>
                  <p className="whitespace-pre-wrap text-ui-base text-foreground">{comment.body}</p>
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

      {pullRequest ? (
        <>
          <EditPullRequestDialog
            open={editOpen}
            onOpenChange={setEditOpen}
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            number={pullRequest.number}
            currentTitle={pullRequest.title}
            currentBody={pullRequest.body ?? ""}
            headRefName={pullRequest.headRefName}
            headSha={pullRequest.headSha ?? null}
            onSaved={() => void state.refresh()}
          />
          <RequestPullRequestReviewersDialog
            open={reviewersOpen}
            onOpenChange={setReviewersOpen}
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            number={pullRequest.number}
            currentReviewers={pullRequest.reviewRequests ?? []}
            author={pullRequest.author}
            onRequested={() => void state.refresh()}
          />
        </>
      ) : null}

      {pullRequest?.headSha ? (
        <SubmitPullRequestReviewDialog
          open={reviewOpen}
          pullRequestUrl={pullRequest.url}
          onOpenChange={setReviewOpen}
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          taskId={taskId}
          savedReviewComments={savedReviewComments}
          number={pullRequest.number}
          headSha={pullRequest.headSha}
          onSubmitted={() => void state.refresh()}
        />
      ) : null}

      <CreatePullRequestDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        branchName={branchName}
        initialDraft={createDraft}
        bodyNote={planSummary && createDraft?.body === planSummary.text ? "Description from the plan summary the agent wrote when the plan was done. Edit it before creating." : null}
        onCreated={() => void state.refresh()}
      />
      <DraftPullRequestDescriptionDialog
        open={draftOpen}
        onOpenChange={setDraftOpen}
        gitService={gitService}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        branchName={branchName}
        {...(!pullRequest && !status?.method && needsSetup(error) && branchName
          ? { compareReason: `${describeError(error as GitHubError)} You can open GitHub's compare page with the text prefilled instead.` }
          : {})}
        {...(!pullRequest && status?.method
          ? {
              onContinueToCreate: (next: PullRequestDraft) => {
                setDraftOpen(false);
                setCreateDraft(next);
                setCreateOpen(true);
              },
            }
          : {})}
      />
    </div>
  );
}
