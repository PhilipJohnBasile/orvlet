// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Verdicts and replies for the pull request's review comments (specs/review-verdicts.md): the agent's answer fills a
// verdict (apply, push back, clarify) and a reply per comment; the user reads every reply in one dialog before
// anything is posted, and each reply is posted into its own thread.
import { useEffect, useMemo, useState } from "react";
import type { GitHubReviewComment } from "@orvlet/shared";
import { LoaderIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { ForgeReferenceTextarea } from "@/forge-references/ForgeReferenceTextarea.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import {
  REVIEW_VERDICTS,
  REVIEW_VERDICT_LABELS,
  loadVerdictRecord,
  parseAgentVerdicts,
  repliesReadyToPost,
  saveVerdictRecord,
  verdictRequestPrompt,
  type ReviewVerdict,
  type ReviewVerdictRecord,
} from "@/git-action-menu/reviewVerdicts.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

function browserStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function ReviewVerdictPanel({
  workspacePath,
  workspaceIdentity,
  number,
  comments,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  number: number;
  comments: readonly GitHubReviewComment[];
}) {
  const { gitService } = useServices();
  const project = workspaceIdentity?.trim() || workspacePath;
  const [record, setRecord] = useState<ReviewVerdictRecord>(() => loadVerdictRecord(browserStorage(), project, number));
  const [answer, setAnswer] = useState("");
  const [reviewOpen, setReviewOpen] = useState(false);
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setRecord(loadVerdictRecord(browserStorage(), project, number)), [project, number]);
  const update = (next: ReviewVerdictRecord) => {
    setRecord(next);
    saveVerdictRecord(browserStorage(), project, number, next);
  };
  const ready = useMemo(() => repliesReadyToPost(comments, record), [comments, record]);
  const entryOf = (id: number) => record[String(id)] ?? { verdict: null, reply: "" };

  const post = async () => {
    if (!ready.ok) return;
    setPosting(true);
    setError(null);
    let next = record;
    for (const comment of ready.pending) {
      const entry = entryOf(comment.id);
      try {
        const result = await gitService.replyToReviewComment({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), number, commentId: comment.id, body: entry.reply });
        if (!result.ok) {
          setError(`Comment ${comment.path}${comment.line ? `:${comment.line}` : ""}: ${result.error.message}`);
          break;
        }
        next = { ...next, [String(comment.id)]: { ...entry, postedAt: new Date().toISOString() } };
        update(next);
      } catch (nextError) {
        setError(getErrorMessage(nextError));
        break;
      }
    }
    setPosting(false);
    if (repliesReadyToPost(comments, next).ok === false && !error && ready.pending.every((comment) => next[String(comment.id)]?.postedAt)) {
      toast(`Posted ${ready.pending.length} ${ready.pending.length === 1 ? "reply" : "replies"}.`);
      setReviewOpen(false);
    }
  };

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border px-2 py-2" data-testid="review-verdict-panel">
      <div className="flex items-center gap-1.5">
        <span className="text-ui-sm font-medium text-foreground">Verdicts and replies</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="ml-auto"
          data-testid="review-verdict-ask"
          onClick={() => {
            useOrvletSessionStore.getState().requestComposerTextInsert(workspacePath, verdictRequestPrompt(comments), workspaceIdentity);
            toast("Added the request to the task. Edit it, then send.");
          }}
        >
          Ask agent for verdicts
        </Button>
      </div>
      <Textarea rows={3} value={answer} placeholder="Paste the agent's answer (lines like “#123 apply: reply”)" data-testid="review-verdict-answer" onChange={(event) => setAnswer(event.target.value)} />
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="self-start"
        disabled={!answer.trim()}
        data-testid="review-verdict-read"
        onClick={() => {
          const parsed = parseAgentVerdicts(answer, comments);
          const count = Object.keys(parsed).length;
          if (count === 0) return toast("No verdict lines found. Each line starts with the comment number.", { variant: "warning" });
          update({ ...record, ...parsed });
          toast(`Read ${count} ${count === 1 ? "verdict" : "verdicts"}.`);
        }}
      >
        Read verdicts
      </Button>
      <ul className="flex flex-col gap-2">
        {comments.map((comment) => {
          const entry = entryOf(comment.id);
          return (
            <li key={comment.id} className="flex flex-col gap-1 rounded-md border border-border px-2 py-1.5" data-testid="review-verdict-row" data-comment-id={comment.id}>
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle">
                  {comment.path}
                  {comment.line ? `:${comment.line}` : ""}
                </span>
                {entry.postedAt ? <span className="shrink-0 text-ui-sm text-primary" data-testid="review-verdict-posted">Posted</span> : null}
                <Select value={toSelectValue(entry.verdict ?? "")} disabled={Boolean(entry.postedAt)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return update({ ...record, [String(comment.id)]: { ...entry, verdict: (nextValue || null) as ReviewVerdict | null } }); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label={`Verdict for ${comment.path}`} data-testid={`review-verdict-select-${comment.id}`}>
<SelectValue />
</SelectTrigger>
<SelectContent>
                  <SelectItem value={SELECT_EMPTY_VALUE}>Verdict…</SelectItem>
                  {REVIEW_VERDICTS.map((verdict) => (
                    <SelectItem value={verdict} key={verdict}>
                      {REVIEW_VERDICT_LABELS[verdict]}
                    </SelectItem>
                  ))}
                </SelectContent>
</Select>
              </div>
              <ForgeReferenceTextarea workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} draftKey={`${number}:${comment.id}`}
                rows={2}
                value={entry.reply}
                disabled={Boolean(entry.postedAt)}
                placeholder="Reply for this thread"
                aria-label={`Reply for ${comment.path}`}
                data-testid={`review-verdict-reply-${comment.id}`}
                onChange={(event) => update({ ...record, [String(comment.id)]: { ...entry, reply: event.target.value } })}
              />
            </li>
          );
        })}
      </ul>
      <Button type="button" size="sm" disabled={!ready.ok} onClick={() => setReviewOpen(true)} data-testid="review-verdict-review">
        {ready.ok ? `Review ${ready.pending.length} ${ready.pending.length === 1 ? "reply" : "replies"}…` : ready.missing.length > 0 ? `${ready.missing.length} without a verdict or reply` : "All replies posted"}
      </Button>
      <Dialog open={reviewOpen} onOpenChange={(next) => !posting && setReviewOpen(next)}>
        <DialogContent className="max-w-lg gap-3" data-testid="review-replies-dialog">
          <DialogHeader>
            <DialogTitle>Post these replies?</DialogTitle>
            <DialogDescription>Each reply is posted in its own review thread on GitHub exactly as written here.</DialogDescription>
          </DialogHeader>
          <ul className="flex max-h-72 flex-col gap-2 overflow-auto">
            {(ready.ok ? ready.pending : []).map((comment) => (
              <li key={comment.id} className="rounded-md border border-border px-2 py-1.5" data-testid="review-reply-preview">
                <div className="text-ui-sm text-foreground-subtle">
                  {comment.path}
                  {comment.line ? `:${comment.line}` : ""} · {REVIEW_VERDICT_LABELS[entryOf(comment.id).verdict as ReviewVerdict]}
                </div>
                <p className="whitespace-pre-wrap text-ui-base text-foreground">{entryOf(comment.id).reply}</p>
              </li>
            ))}
          </ul>
          {error ? <p className="text-ui-base text-destructive">{error}</p> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={posting} onClick={() => setReviewOpen(false)}>
              Cancel
            </Button>
            <Button type="button" disabled={posting || !ready.ok} onClick={() => void post()} data-testid="review-replies-post">
              {posting ? <LoaderIcon className="animate-spin" /> : null}
              Post replies
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
