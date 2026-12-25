import { useEffect, useMemo, useRef, useState } from "react";
import {
  GITHUB_REVIEW_BODY_MAX_LENGTH,
  GITHUB_REVIEW_INLINE_COMMENT_MAX_COUNT,
  gitHubPullRequestReviewDiffSchema,
  type GitHubPullRequestReviewDiff,
  type GitHubReviewInlineComment,
  type GitHubPullRequestReviewEvent,
  type ReviewComment,
} from "@orvlet/shared";
import { LoaderIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Label } from "@/components/ui/label.js";
import { ForgeReferenceTextarea } from "@/forge-references/ForgeReferenceTextarea.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

import { buildChangeBreakdown, describeChangeBreakdown } from "@orvlet/shared/pull-request-breakdown";
import { planSavedReviewCommentImport } from "./importSavedReviewComments.js";
import { parsePullRequestReviewDiff } from "./pullRequestReviewDiff.js";
import { SavedReviewCommentsImportPanel } from "./SavedReviewCommentsImportPanel.js";

import { useStore } from "zustand";
import { emptyReviewDraft, reviewDraftKey, reviewDraftStore } from "./pullRequestReviewDraftStore.js";
import {
  pullRequestDiffExpansionKey,
  pullRequestDiffExpansionStore,
} from "./pullRequestDiffExpansionStore.js";

const EMPTY_SAVED_COMMENTS: readonly ReviewComment[] = [];

/** Spec: specs/github-review-draft-comments.md. */

const REVIEW_KINDS: ReadonlyArray<{
  value: GitHubPullRequestReviewEvent;
  label: string;
  hint: string;
}> = [
  { value: "COMMENT", label: "Comment", hint: "General feedback without approving." },
  { value: "APPROVE", label: "Approve", hint: "Approve these changes." },
  { value: "REQUEST_CHANGES", label: "Request changes", hint: "Feedback that must be addressed before merging." },
];

export function describeReviewSubmitLabel(event: GitHubPullRequestReviewEvent, number: number): string {
  if (event === "APPROVE") return `Approve pull request #${number}`;
  if (event === "REQUEST_CHANGES") return `Request changes on #${number}`;
  return `Comment on pull request #${number}`;
}

/** Comment and Request changes need a body (GitHub requires one); Approve may be empty. */
export function canSubmitPullRequestReview(event: GitHubPullRequestReviewEvent, body: string): boolean {
  if (body.length > GITHUB_REVIEW_BODY_MAX_LENGTH) return false;
  return event === "APPROVE" || body.trim().length > 0;
}

/** Expansion is persisted per workspace identity and PR (row #3404); inline drafts stay in parent. */
function ReviewDiffFile({ file, disabled, expansionKey, onSelect }: {
  file: GitHubPullRequestReviewDiff["files"][number];
  disabled: boolean;
  expansionKey: string;
  onSelect: (target: Omit<GitHubReviewInlineComment, "body">) => void;
}) {
  const expanded = useStore(pullRequestDiffExpansionStore.state, (state) => (state[expansionKey] ?? []).includes(file.path));
  useEffect(() => { pullRequestDiffExpansionStore.hydrate(expansionKey); }, [expansionKey]);
  const lines = useMemo(() => expanded ? parsePullRequestReviewDiff(file.patch) : [], [expanded, file.patch]);
  return <details className="rounded border p-2" open={expanded} onToggle={(toggleEvent) => pullRequestDiffExpansionStore.setExpanded(expansionKey, file.path, toggleEvent.currentTarget.open)}>
    <summary className="text-ui-base">{file.path} ({file.status})</summary>
    {expanded ? file.patch === null ? <p className="text-ui-sm text-foreground-subtle">No commentable patch is available.</p> :
      <div className="overflow-x-auto">
        {lines.map((line, index) => <div key={index} className="flex items-start gap-2 text-ui-sm">
          <Button type="button" variant="ghost" disabled={disabled}
            aria-label={`Add comment on ${file.path} ${line.side.toLowerCase()} line ${line.line}`}
            data-testid={`git-pr-review-add-line-${line.line}-${line.side.toLowerCase()}`}
            onClick={() => onSelect({ path: file.path, line: line.line, side: line.side })}>
            {line.side === "LEFT" ? "−" : "+"} {line.line}
          </Button>
          <code className="whitespace-pre">{line.content}</code>
        </div>)}
      </div> : null}
  </details>;
}

export function SubmitPullRequestReviewDialog({
  open,
  onOpenChange,
  workspacePath,
  workspaceIdentity,
  pullRequestUrl,
  taskId = null,
  savedReviewComments,
  number,
  headSha,
  onSubmitted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspacePath: string;
  workspaceIdentity?: string;
  pullRequestUrl?: string;
  /** Optional active task id used to load saved review comments when not provided directly. */
  taskId?: string | null;
  /** Optional saved workspace review comments already loaded by the parent pane. */
  savedReviewComments?: readonly ReviewComment[];
  number: number;
  /** The head commit displayed when the dialog opened; the review applies to it. */
  headSha: string;
  onSubmitted: () => void;
}) {
  const { gitService, reviewCommentService } = useServices();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The decision and the body are shown for confirmation before anything is posted (row 1775).
  const [confirming, setConfirming] = useState(false);
  // The head commit is frozen when the dialog opens, so a refresh behind it cannot change what the user confirms.
  const [confirmedHead, setConfirmedHead] = useState(headSha);

  const draftKey = reviewDraftKey(workspacePath, workspaceIdentity, number, pullRequestUrl);
  const expansionKey = pullRequestDiffExpansionKey(workspacePath, workspaceIdentity, number, pullRequestUrl);
  const ownerKey = JSON.stringify([workspacePath, draftKey]);
  const lifetime = useRef(0);
  const currentOwner = useRef({ open, ownerKey, gitService });
  currentOwner.current = { open, ownerKey, gitService };
  const [formOwner, setFormOwner] = useState(ownerKey);
  const [formService, setFormService] = useState(() => gitService);
  const [diff, setDiff] = useState<GitHubPullRequestReviewDiff | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const draft = useStore(reviewDraftStore.state, (state) => state[draftKey] ?? emptyReviewDraft);
  const { event, body, drafts } = draft;
  const staleDraft = Boolean(draft.head && draft.head !== confirmedHead && (body || drafts.length || event !== "COMMENT"));
  const editDraft = (patch: Partial<typeof draft>) =>
    reviewDraftStore.update(draftKey, { head: staleDraft ? draft.head : confirmedHead, ...patch });
  const setDrafts = (change: (current: GitHubReviewInlineComment[]) => GitHubReviewInlineComment[]) =>
    editDraft({ drafts: change(reviewDraftStore.state.getState()[draftKey]?.drafts ?? []) });
  const [target, setTarget] = useState<Omit<GitHubReviewInlineComment, "body"> | null>(null);
  const [inlineBody, setInlineBody] = useState("");
  const [loadedSavedComments, setLoadedSavedComments] = useState<readonly ReviewComment[]>(EMPTY_SAVED_COMMENTS);
  const savedCommentsLifetime = useRef(0);
  const hasExternalSavedComments = savedReviewComments !== undefined;
  const ownerIsCurrent = open && formOwner === ownerKey && formService === gitService;

  useEffect(() => {
    const generation = ++savedCommentsLifetime.current;
    if (!open || hasExternalSavedComments || !taskId || !reviewCommentService) {
      setLoadedSavedComments(EMPTY_SAVED_COMMENTS);
      return;
    }
    void reviewCommentService
      .list({ taskId })
      .then((list) => {
        if (savedCommentsLifetime.current === generation) setLoadedSavedComments(list);
      })
      .catch(() => {
        if (savedCommentsLifetime.current === generation) setLoadedSavedComments(EMPTY_SAVED_COMMENTS);
      });
    return () => {
      savedCommentsLifetime.current += 1;
    };
  }, [hasExternalSavedComments, open, ownerKey, reviewCommentService, taskId]);

  const effectiveSavedComments = savedReviewComments ?? loadedSavedComments;
  const importPlan = useMemo(
    () =>
      planSavedReviewCommentImport({
        savedComments: effectiveSavedComments,
        diff,
        confirmedHeadSha: confirmedHead,
        liveHeadSha: headSha,
        existingDrafts: drafts,
      }),
    [confirmedHead, diff, drafts, effectiveSavedComments, headSha],
  );

  useEffect(() => {
    const generation = ++lifetime.current;
    const isCurrent = () => lifetime.current === generation && currentOwner.current.open &&
      currentOwner.current.ownerKey === ownerKey && currentOwner.current.gitService === gitService;
    setTarget(null); setInlineBody(""); setDiff(null); setDiffError(null); setPending(false); setConfirming(false);
    if (!open) return;
    reviewDraftStore.hydrate(draftKey);
    const refreshDraft = (event: StorageEvent) => {
      if (event.key === draftKey || event.key === null) reviewDraftStore.hydrate(draftKey);
    };
    window.addEventListener("storage", refreshDraft);
    setError(null);
    setConfirmedHead(headSha);
    setFormOwner(ownerKey); setFormService(() => gitService); setLoadingDiff(true);
    void (async () => {
      try {
        const result = await gitService.getPullRequestReviewDiff({ workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}), number, headSha });
        if (!isCurrent()) return;
        if (!result.ok) setDiffError(result.error.message);
        else if (result.value.headSha !== headSha.trim().toLowerCase()) setDiffError("The returned diff has a different head commit.");
        else {
          const parsed = gitHubPullRequestReviewDiffSchema.safeParse(result.value);
          if (parsed.success) setDiff(parsed.data);
          else setDiffError("The returned review diff is not valid.");
        }
      } catch (loadError) {
        if (isCurrent()) setDiffError(getErrorMessage(loadError));
      } finally { if (isCurrent()) setLoadingDiff(false); }
    })();
    return () => {
      lifetime.current += 1;
      window.removeEventListener("storage", refreshDraft);
    };
    // A background head refresh must not discard drafts or replace the confirmed commit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, ownerKey, gitService]);

  const canReview = !pending && !staleDraft && ownerIsCurrent && inlineBody.length === 0 && canSubmitPullRequestReview(event, body);
  const submit = async () => {
    if (!confirming || !canReview) return;
    const generation = lifetime.current;
    const isCurrent = () => lifetime.current === generation && currentOwner.current.open &&
      currentOwner.current.ownerKey === ownerKey && currentOwner.current.gitService === gitService;
    setPending(true);
    setError(null);
    try {
      const result = await gitService.submitPullRequestReview({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        number,
        event,
        body,
        headSha: confirmedHead,
        ...(drafts.length > 0 ? { comments: drafts } : {}),
      });
      if (result.ok) reviewDraftStore.submitted(draftKey, draft);
      if (!isCurrent()) return;
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      toast(
        event === "APPROVE"
          ? `Approved pull request #${number}.`
          : event === "REQUEST_CHANGES"
            ? `Requested changes on pull request #${number}.`
            : `Commented on pull request #${number}.`,
      );
      onOpenChange(false);
      onSubmitted();
    } catch (submitError) {
      if (isCurrent()) setError(getErrorMessage(submitError));
    } finally {
      if (isCurrent()) setPending(false);
    }
  };

  const tooLong = body.length > GITHUB_REVIEW_BODY_MAX_LENGTH;
  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="max-w-3xl gap-4 max-h-[85vh] overflow-y-auto" data-testid="git-pr-review-dialog">
        <DialogHeader>
          <DialogTitle>Review pull request #{number}</DialogTitle>
          <DialogDescription>
            The review is posted to GitHub for commit <code>{confirmedHead.slice(0, 7)}</code>. If
            new commits were pushed since, Orvlet refuses and asks you to refresh.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(formEvent) => {
            formEvent.preventDefault();
            // First press shows the decision and body; the second press posts exactly one review.
            if (!confirming) {
              if (canReview) setConfirming(true);
              return;
            }
            void submit();
          }}
        >
          {staleDraft ? <div role="status" className="space-y-2 text-ui-sm">
            <p>This draft was written for commit {draft.head.slice(0, 7)}. Check the decision and line comments against the current diff.</p>
            <Button type="button" variant="outline" disabled={pending || !diff} onClick={() => editDraft({ head: confirmedHead })}>
              Use draft for {confirmedHead.slice(0, 7)}
            </Button>
          </div> : null}
          {confirming ? (
            <section aria-label="Confirm the review" data-testid="git-pr-review-confirm" className="flex flex-col gap-2 rounded border p-3 text-ui-base">
              <p className="font-medium">Post this review on pull request #{number}?</p>
              <p data-testid="git-pr-review-confirm-decision">
                Decision: <strong>{REVIEW_KINDS.find((kind) => kind.value === event)?.label}</strong>
                <span className="text-foreground-subtle"> · {REVIEW_KINDS.find((kind) => kind.value === event)?.hint}</span>
              </p>
              <div>
                <p className="text-foreground-subtle">Comment</p>
                <p className="whitespace-pre-wrap" data-testid="git-pr-review-confirm-body">{body.trim() ? body : "(no comment)"}</p>
              </div>
              <p data-testid="git-pr-review-confirm-inline" className="text-foreground-subtle">
                {drafts.length === 0 ? "No line comments." : `${drafts.length} line ${drafts.length === 1 ? "comment" : "comments"}: ${drafts.map((draft) => `${draft.path}:${draft.line}`).join(", ")}`}
              </p>
              <p className="text-foreground-subtle">Posted from your GitHub access as one review on commit <code>{confirmedHead.slice(0, 7)}</code>.</p>
            </section>
          ) : null}
          <div className={confirming ? "hidden" : "flex flex-col gap-3"}>
          <div className="flex flex-col gap-2 text-ui-base" role="radiogroup" aria-label="Review kind">
            {REVIEW_KINDS.map((kind) => (
              <label key={kind.value} className="flex items-start gap-2">
                <input
                  type="radio"
                  name="git-pr-review-kind"
                  className="mt-1"
                  checked={event === kind.value}
                  disabled={pending}
                  onChange={() => editDraft({ event: kind.value })}
                />
                <span>
                  {kind.label}
                  <span className="block text-foreground-subtle">{kind.hint}</span>
                </span>
              </label>
            ))}
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="git-pr-review-body">
              {event === "APPROVE" ? "Comment (optional)" : "Comment"}
            </Label>
            <ForgeReferenceTextarea draftKey={number} workspacePath={workspacePath} workspaceIdentity={workspaceIdentity}
              id="git-pr-review-body"
              rows={6}
              value={body}
              disabled={pending}
              aria-invalid={tooLong || undefined}
              onChange={(changeEvent) => editDraft({ body: changeEvent.target.value })}
            />
            {tooLong ? (
              <p className="text-ui-sm text-destructive">The review is too long.</p>
            ) : null}
          </div>
          <section className="flex flex-col gap-2" aria-label="Inline review comments">
            <p className="text-ui-base font-medium">File changes and private comments</p>
            {loadingDiff ? <p className="text-ui-sm text-foreground-subtle">Loading changed files…</p> : null}
            {ownerIsCurrent && diff ? <p className="text-ui-sm text-foreground-subtle" data-testid="git-pr-change-breakdown">{describeChangeBreakdown(buildChangeBreakdown(diff.files))}</p> : null}
            {diffError ? <p role="alert" className="text-ui-sm text-destructive">{diffError}</p> : null}
            {ownerIsCurrent ? (
              <SavedReviewCommentsImportPanel
                plan={importPlan}
                loadingDiff={loadingDiff}
                hasDiff={Boolean(diff)}
                pending={pending}
                onImport={() => {
                  if (importPlan.staleHead || importPlan.importable.length === 0) return;
                  setDrafts((previous) => [
                    ...previous,
                    ...importPlan.importable.map((item) => item.draft),
                  ]);
                }}
              />
            ) : null}
            {ownerIsCurrent ? diff?.files.map((file) => <ReviewDiffFile key={file.path} file={file} expansionKey={expansionKey}
              disabled={pending || drafts.length >= GITHUB_REVIEW_INLINE_COMMENT_MAX_COUNT}
              onSelect={(nextTarget) => { setTarget(nextTarget); setInlineBody(""); }} />) : null}
            {target && ownerIsCurrent ? <div className="flex flex-col gap-2">
              <Label htmlFor="git-pr-inline-comment-draft">Comment on {target.path}, {target.side.toLowerCase()} line {target.line}</Label>
              <ForgeReferenceTextarea draftKey={number} workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} id="git-pr-inline-comment-draft" value={inlineBody} disabled={pending}
                onChange={(changeEvent) => setInlineBody(changeEvent.target.value)} />
              {inlineBody.length > GITHUB_REVIEW_BODY_MAX_LENGTH ? <p className="text-ui-sm text-destructive">The inline comment is too long.</p> : null}
              <div className="flex gap-2">
                <Button type="button" data-testid="git-pr-review-stage-comment" disabled={pending || !inlineBody.trim() || inlineBody.length > GITHUB_REVIEW_BODY_MAX_LENGTH || drafts.length >= GITHUB_REVIEW_INLINE_COMMENT_MAX_COUNT}
                  onClick={() => { setDrafts((previous) => [...previous, { ...target, body: inlineBody }]); setTarget(null); setInlineBody(""); }}>Stage comment</Button>
                <Button type="button" variant="ghost" disabled={pending} onClick={() => { setTarget(null); setInlineBody(""); }}>Discard inline draft</Button>
              </div>
            </div> : null}
            <ul data-testid="git-pr-review-drafts" className="flex flex-col gap-2">
              {drafts.map((draft, index) => <li key={index} className="text-ui-sm">
                <p>{draft.path}, {draft.side.toLowerCase()} line {draft.line}</p>
                <p className="whitespace-pre-wrap">{draft.body}</p>
                <Button type="button" variant="ghost" disabled={pending || !ownerIsCurrent} aria-label={`Remove comment ${index + 1}`}
                  onClick={() => setDrafts((previous) => previous.filter((_, position) => position !== index))}>Remove</Button>
              </li>)}
            </ul>
          </section>
          </div>
          {error ? (
            <p role="alert" className="text-ui-base text-destructive" data-testid="git-pr-review-error">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            {confirming ? (
              <Button type="button" variant="outline" disabled={pending} data-testid="git-pr-review-back" onClick={() => setConfirming(false)}>
                Back
              </Button>
            ) : null}
            <Button
              type="submit"
              variant={event === "REQUEST_CHANGES" ? "destructive" : "default"}
              disabled={!canReview}
              data-testid={confirming ? "git-pr-review-submit" : "git-pr-review-continue"}
            >
              {pending ? <LoaderIcon className="animate-spin" /> : null}
              {confirming ? describeReviewSubmitLabel(event, number) : "Review before posting"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
