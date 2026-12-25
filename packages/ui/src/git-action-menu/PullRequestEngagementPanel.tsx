// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Labels, description checkboxes, review-thread reactions/replies/resolve and waiting fork workflows
// for one open pull request (row 3184, specs/github.md). Every control is one explicit click; a refusal shows GitHub's message.
import { useCallback, useEffect, useState } from "react";
import {
  findDescriptionCheckboxes,
  type GitHubLabelCandidate,
  type GitHubReactionContent,
  type GitHubReviewThread,
  type GitHubWaitingWorkflowRun,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { runOptimisticPullRequestAction } from "@/git-action-menu/optimisticPullRequestAction.js";
import { PullRequestConversationPanel } from "@/git-action-menu/PullRequestConversationPanel.js";
import { PullRequestReviewThreadsList, REACTION_GLYPHS } from "@/git-action-menu/PullRequestReviewThreadsList.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

export function PullRequestEngagementPanel({
  workspacePath,
  workspaceIdentity,
  number,
  labels,
  body,
  onChanged,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  number: number;
  labels: readonly string[];
  body: string;
  onChanged: () => void;
}) {
  const { gitService } = useServices();
  const owner = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [optimisticLabels, setOptimisticLabels] = useState<readonly string[] | null>(null);
  const [optimisticCheckboxes, setOptimisticCheckboxes] = useState<Record<number, boolean>>({});
  const [optimisticReplies, setOptimisticReplies] = useState<Record<string, string[]>>({});
  const [labelQuery, setLabelQuery] = useState("");
  const [candidates, setCandidates] = useState<GitHubLabelCandidate[]>([]);
  const [threads, setThreads] = useState<GitHubReviewThread[] | null>(null);
  const [replyFor, setReplyFor] = useState<string | null>(null);
  const [replyText, setReplyText] = useState("");
  const [runs, setRuns] = useState<GitHubWaitingWorkflowRun[]>([]);

  useEffect(() => {
    setOptimisticLabels(null);
  }, [labels, number]);

  useEffect(() => {
    setOptimisticCheckboxes({});
  }, [body, number]);

  const effectiveLabels = optimisticLabels ?? labels;

  const guarded = async (key: string, work: () => Promise<string | null>) => {
    setBusy(key);
    setError(null);
    try {
      const failure = await work();
      if (failure) setError(failure);
    } catch (nextError) {
      setError(getErrorMessage(nextError));
    } finally {
      setBusy(null);
    }
  };

  const searchLabels = async () => {
    await guarded("label-search", async () => {
      const result = await gitService.searchLabels({ ...owner, query: labelQuery });
      if (!result.ok) return result.error.message;
      setCandidates(result.value.filter((candidate) => !effectiveLabels.includes(candidate.name)));
      return null;
    });
  };

  const setLabel = async (label: string, present: boolean) => {
    const nextLabels = present
      ? effectiveLabels.includes(label)
        ? effectiveLabels
        : [...effectiveLabels, label]
      : effectiveLabels.filter((item) => item !== label);
    await runOptimisticPullRequestAction({
      captureSnapshot: () => ({ labels: optimisticLabels, candidates }),
      applyOptimistic: () => {
        setOptimisticLabels(nextLabels);
        if (present) {
          setCandidates((current) => current.filter((candidate) => candidate.name !== label));
        }
      },
      execute: async () => {
        const result = await gitService.setPullRequestLabel({ ...owner, number, label, present });
        if (!result.ok) throw new Error(result.error.message);
        return result.value;
      },
      commit: (value) => {
        setOptimisticLabels(value.labels);
        toast(`${present ? "Added" : "Removed"} label ${label} on #${number}.`);
        onChanged();
      },
      rollback: (snapshot) => {
        setOptimisticLabels(snapshot.labels);
        setCandidates(snapshot.candidates);
      },
      onPendingChange: (pending) => setBusy(pending ? `label:${label}` : null),
      onError: setError,
      fallbackErrorMessage: `Could not ${present ? "add" : "remove"} label ${label}.`,
    });
  };

  const toggleBox = async (index: number, checked: boolean) => {
    await runOptimisticPullRequestAction({
      captureSnapshot: () => ({ ...optimisticCheckboxes }),
      applyOptimistic: () => {
        setOptimisticCheckboxes((current) => ({ ...current, [index]: checked }));
      },
      execute: async () => {
        const result = await gitService.toggleDescriptionCheckbox({ ...owner, number, index, checked, expectedBody: body });
        if (!result.ok) throw new Error(result.error.message);
        return result.value;
      },
      commit: () => {
        onChanged();
      },
      rollback: (snapshot) => {
        setOptimisticCheckboxes(snapshot);
      },
      onPendingChange: (pending) => setBusy(pending ? `box:${index}` : null),
      onError: setError,
      fallbackErrorMessage: "Could not update checklist item.",
    });
  };

  const loadThreads = useCallback(async () => {
    const result = await gitService.getReviewThreads({ ...owner, number });
    if (!result.ok) {
      setError(result.error.message);
      return;
    }
    setThreads(result.value.threads);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- owner is rebuilt from the two stable props below.
  }, [gitService, workspacePath, workspaceIdentity, number]);

  const loadRuns = useCallback(async () => {
    if (typeof gitService.listWaitingWorkflowRuns !== "function") return;
    const result = await gitService.listWaitingWorkflowRuns({ ...owner, number });
    setRuns(result.ok ? result.value : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- owner is rebuilt from the two stable props below.
  }, [gitService, workspacePath, workspaceIdentity, number]);

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  const react = async (commentId: string, content: GitHubReactionContent) => {
    await guarded(`react:${commentId}:${content}`, async () => {
      const result = await gitService.reactToReviewComment({ ...owner, number, commentId: Number(commentId), content });
      if (!result.ok) return result.error.message;
      toast(`Reacted ${REACTION_GLYPHS[content]} on a review comment.`);
      return null;
    });
  };

  const resolve = async (thread: GitHubReviewThread, resolved: boolean) => {
    if (!thread.id) return;
    const threadId = thread.id;
    await runOptimisticPullRequestAction({
      captureSnapshot: () => threads,
      applyOptimistic: () => {
        setThreads((current) =>
          current
            ? current.map((item) => (item.id === threadId ? { ...item, isResolved: resolved } : item))
            : current,
        );
      },
      execute: async () => {
        const result = await gitService.setReviewThreadResolved({ ...owner, number, threadId, resolved });
        if (!result.ok) throw new Error(result.error.message);
        return result.value;
      },
      commit: () => {
        void loadThreads();
      },
      rollback: (snapshot) => {
        setThreads(snapshot);
      },
      onPendingChange: (pending) => setBusy(pending ? `resolve:${threadId}` : null),
      onError: setError,
      fallbackErrorMessage: resolved ? "Could not resolve review thread." : "Could not reopen review thread.",
    });
  };

  const sendReply = async (commentId: string) => {
    const draft = replyText.trim();
    if (!draft) return;
    await runOptimisticPullRequestAction({
      captureSnapshot: () => ({ replies: optimisticReplies, replyFor, replyText }),
      applyOptimistic: () => {
        setOptimisticReplies((current) => ({
          ...current,
          [commentId]: [...(current[commentId] ?? []), draft],
        }));
        setReplyFor(null);
        setReplyText("");
      },
      execute: async () => {
        const result = await gitService.replyToReviewComment({ ...owner, number, commentId: Number(commentId), body: draft });
        if (!result.ok) throw new Error(result.error.message);
        return result.value;
      },
      commit: () => {
        toast("Reply posted.");
      },
      rollback: (snapshot) => {
        setOptimisticReplies(snapshot.replies);
        setReplyFor(snapshot.replyFor);
        setReplyText(snapshot.replyText);
      },
      onPendingChange: (pending) => setBusy(pending ? `reply:${commentId}` : null),
      onError: setError,
      fallbackErrorMessage: "Could not post reply.",
    });
  };

  const approveRun = async (run: GitHubWaitingWorkflowRun) => {
    await guarded(`run:${run.id}`, async () => {
      const result = await gitService.approveWorkflowRun({ ...owner, runId: run.id });
      if (!result.ok) return result.error.message;
      toast(`Approved workflow run ${run.name}.`);
      await loadRuns();
      return null;
    });
  };

  const boxes = findDescriptionCheckboxes(body).map((box) =>
    Object.prototype.hasOwnProperty.call(optimisticCheckboxes, box.index)
      ? { ...box, checked: optimisticCheckboxes[box.index]! }
      : box,
  );

  return (
    <div className="flex flex-col gap-2" data-testid="git-pr-engagement" data-optimistic-pending={busy !== null ? "true" : undefined}>
      <div className="flex flex-col gap-1">
        <p className="text-ui-sm text-foreground-subtle">Labels</p>
        <div className="flex flex-wrap items-center gap-1.5" data-testid="git-pr-labels">
          {effectiveLabels.length === 0 ? <span className="text-ui-sm text-foreground-subtle">No labels.</span> : null}
          {effectiveLabels.map((label) => (
            <Badge key={label} variant="outline" className="gap-1" data-optimistic-pending={busy === `label:${label}` ? "true" : undefined}>
              {label}
              <button
                type="button"
                aria-label={`Remove label ${label}`}
                data-testid={`git-pr-label-remove-${label}`}
                disabled={busy !== null}
                onClick={() => void setLabel(label, false)}
              >
                ×
              </button>
            </Badge>
          ))}
        </div>
        <form
          className="flex items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            void searchLabels();
          }}
        >
          <Input
            value={labelQuery}
            placeholder="Find a label to add"
            aria-label="Search labels"
            data-testid="git-pr-label-search"
            onChange={(event) => setLabelQuery(event.target.value)}
          />
          <Button type="submit" size="sm" variant="outline" disabled={busy !== null} data-testid="git-pr-label-search-go">
            Search
          </Button>
        </form>
        {candidates.length > 0 ? (
          <ul className="flex flex-wrap gap-1.5" data-testid="git-pr-label-candidates">
            {candidates.map((candidate) => (
              <li key={candidate.name}>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  title={candidate.description || undefined}
                  disabled={busy !== null}
                  data-testid={`git-pr-label-add-${candidate.name}`}
                  onClick={() => void setLabel(candidate.name, true)}
                >
                  + {candidate.name}
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {boxes.length > 0 ? (
        <div className="flex flex-col gap-1" data-testid="git-pr-checkboxes">
          <p className="text-ui-sm text-foreground-subtle">
            Description checklist · {boxes.filter((box) => box.checked).length} of {boxes.length} done
          </p>
          <ul className="flex flex-col gap-0.5">
            {boxes.map((box) => (
              <li key={box.index}>
                <label className="flex items-start gap-2 text-ui-base">
                  <input
                    type="checkbox"
                    checked={box.checked}
                    disabled={busy !== null}
                    data-testid={`git-pr-checkbox-${box.index}`}
                    onChange={(event) => void toggleBox(box.index, event.target.checked)}
                  />
                  <span>{box.text}</span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {runs.length > 0 ? (
        <div className="flex flex-col gap-1" data-testid="git-pr-waiting-runs">
          <p className="text-ui-sm text-foreground-subtle">Workflows waiting for approval</p>
          {runs.map((run) => (
            <div key={run.id} className="flex items-center gap-2 text-ui-base">
              <span className="truncate">
                {run.name}
                {run.actor ? ` · from ${run.actor}` : ""}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="ml-auto"
                disabled={busy !== null}
                data-testid={`git-pr-approve-run-${run.id}`}
                onClick={() => void approveRun(run)}
              >
                Approve and run
              </Button>
            </div>
          ))}
        </div>
      ) : null}

      <PullRequestConversationPanel
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        number={number}
        parentBusy={busy !== null}
        onChanged={onChanged}
        onError={setError}
      />

      <PullRequestReviewThreadsList
        threads={threads}
        busy={busy}
        replyFor={replyFor}
        replyText={replyText}
        optimisticReplies={optimisticReplies}
        onLoadThreads={() => void loadThreads()}
        onResolve={(thread, resolved) => void resolve(thread, resolved)}
        onReact={(commentId, content) => void react(commentId, content)}
        onToggleReply={setReplyFor}
        onReplyTextChange={setReplyText}
        onSendReply={(commentId) => void sendReply(commentId)}
      />
      {error ? (
        <p role="alert" className="text-ui-base text-destructive" data-testid="git-pr-engagement-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}
