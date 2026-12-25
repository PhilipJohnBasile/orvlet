// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Top-level GitHub pull request Conversation list and comment composer (specs/github.md).
import { useCallback, useEffect, useRef, useState } from "react";
import type { GitHubConversationComment } from "@orvlet/shared";
import { LoaderIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

export function PullRequestConversationPanel({
  workspacePath,
  workspaceIdentity,
  number,
  parentBusy,
  onChanged,
  onError,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  number: number;
  parentBusy: boolean;
  onChanged: () => void;
  onError: (message: string | null) => void;
}) {
  const { gitService } = useServices();
  const [comments, setComments] = useState<GitHubConversationComment[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [posting, setPosting] = useState(false);
  const [draft, setDraft] = useState("");
  const generationRef = useRef(0);
  const ownerKey = `${workspaceIdentity?.trim() || workspacePath}::${number}`;
  const ownerKeyRef = useRef(ownerKey);
  ownerKeyRef.current = ownerKey;

  const loadComments = useCallback(async () => {
    if (typeof gitService.getPullRequestConversationComments !== "function") return;
    const expectedKey = `${workspaceIdentity?.trim() || workspacePath}::${number}`;
    const generation = ++generationRef.current;
    setLoading(true);
    try {
      const result = await gitService.getPullRequestConversationComments({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        number,
      });
      if (generation !== generationRef.current || ownerKeyRef.current !== expectedKey) return;
      if (!result.ok) {
        onError(result.error.message);
        return;
      }
      setComments(result.value);
    } catch (error) {
      if (generation !== generationRef.current || ownerKeyRef.current !== expectedKey) return;
      onError(getErrorMessage(error));
    } finally {
      if (generation === generationRef.current && ownerKeyRef.current === expectedKey) setLoading(false);
    }
  }, [gitService, number, onError, workspaceIdentity, workspacePath]);

  useEffect(() => {
    generationRef.current += 1;
    setComments(null);
    setDraft("");
    setPosting(false);
    setLoading(false);
    void loadComments();
  }, [loadComments]);

  const submit = async () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (typeof gitService.commentOnPullRequest !== "function") {
      onError("Commenting on pull requests is unavailable in this host.");
      return;
    }
    const expectedKey = `${workspaceIdentity?.trim() || workspacePath}::${number}`;
    setPosting(true);
    onError(null);
    try {
      const result = await gitService.commentOnPullRequest({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        number,
        body: trimmed,
      });
      if (ownerKeyRef.current !== expectedKey) return;
      if (!result.ok) {
        onError(result.error.message);
        return;
      }
      setDraft("");
      toast(`Posted comment on #${number}.`);
      await loadComments();
      onChanged();
    } catch (error) {
      if (ownerKeyRef.current === expectedKey) onError(getErrorMessage(error));
    } finally {
      if (ownerKeyRef.current === expectedKey) setPosting(false);
    }
  };

  const controlsDisabled = parentBusy || posting;

  return (
    <div className="flex flex-col gap-1.5" data-testid="git-pr-conversation">
      <div className="flex items-center gap-1.5">
        <p className="text-ui-sm text-foreground-subtle">
          Conversation{comments ? ` · ${comments.length}` : ""}
        </p>
        {typeof gitService.getPullRequestConversationComments === "function" ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="ml-auto"
            disabled={loading || controlsDisabled}
            data-testid="git-pr-conversation-load"
            onClick={() => void loadComments()}
          >
            {loading ? <LoaderIcon className="animate-spin" /> : null}
            {comments ? "Reload" : "Show conversation"}
          </Button>
        ) : null}
      </div>
      {comments && comments.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="git-pr-conversation-empty">
          No conversation comments yet.
        </p>
      ) : null}
      {comments && comments.length > 0 ? (
        <ul className="flex max-h-60 flex-col gap-1 overflow-auto" data-testid="git-pr-conversation-list">
          {comments.map((comment) => (
            <li key={comment.id} className="rounded-md border border-border px-2 py-1.5">
              <div className="flex items-center gap-1.5 text-ui-xs text-foreground-subtle">
                <span className="truncate font-medium text-foreground">{comment.author ?? "unknown"}</span>
                {comment.createdAt ? (
                  <span className="truncate">· {new Date(comment.createdAt).toLocaleString()}</span>
                ) : null}
                {comment.url ? (
                  <a href={comment.url} target="_blank" rel="noreferrer" className="ml-auto shrink-0 hover:underline">
                    View
                  </a>
                ) : null}
              </div>
              <p className="mt-0.5 whitespace-pre-wrap break-words text-ui-base text-foreground">{comment.body}</p>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        className="flex flex-col gap-1.5"
        data-testid="git-pr-conversation-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <textarea
          aria-label="Conversation comment"
          placeholder={`Comment on pull request #${number}…`}
          rows={2}
          value={draft}
          disabled={controlsDisabled}
          data-testid="git-pr-conversation-input"
          className="min-h-14 w-full resize-y rounded-md border border-border bg-background px-2.5 py-1.5 text-ui-base text-foreground placeholder:text-foreground-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onChange={(event) => setDraft(event.target.value)}
        />
        <div className="flex justify-end">
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={controlsDisabled || draft.trim() === ""}
            data-testid="git-pr-conversation-submit"
          >
            {posting ? <LoaderIcon className="animate-spin" /> : null}
            Comment on #{number}
          </Button>
        </div>
      </form>
    </div>
  );
}
