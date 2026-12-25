// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Folds resolved PR review threads into compact expandable diff-line avatar badges so active diff
// lines stay uncluttered while full resolved conversations remain one click away
// (specs/forge-files-worktree-dx.md).
import { useMemo, useState } from "react";
import { CheckCircle2Icon, ChevronDownIcon, MessageSquarePlusIcon, RotateCcwIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { addPrReviewCommentToChat, formatPrReviewCommentForChat } from "./prReviewCommentChat.js";

export interface PrDiffReviewComment {
  id: string;
  author: string;
  avatarUrl?: string | null;
  body: string;
  createdAt?: string | null;
  diffExcerpt?: string | null;
}

export interface PrDiffReviewThread {
  id: string;
  path: string;
  line?: number | null;
  endLine?: number | null;
  side?: "left" | "right";
  resolved: boolean;
  comments: readonly PrDiffReviewComment[];
  pullRequestNumber?: number | null;
  pullRequestTitle?: string | null;
}

const MAX_VISIBLE_AVATARS = 3;
const SAFE_AVATAR_URL = /^(?:https:\/\/|data:image\/)/iu;

export function authorInitials(author: string): string {
  const clean = author.trim().replace(/^@+/u, "");
  if (!clean) return "?";
  const parts = clean.split(/[\s._-]+/u).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

export function uniqueThreadParticipants(
  threads: readonly PrDiffReviewThread[],
): Array<{ author: string; avatarUrl: string | null }> {
  const seen = new Set<string>();
  const result: Array<{ author: string; avatarUrl: string | null }> = [];
  for (const thread of threads) {
    for (const comment of thread.comments) {
      const key = comment.author.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const avatar = comment.avatarUrl && SAFE_AVATAR_URL.test(comment.avatarUrl) ? comment.avatarUrl : null;
      result.push({ author: comment.author.trim(), avatarUrl: avatar });
    }
  }
  return result;
}

export function ResolvedDiffThreadBadge({
  threads,
  defaultExpanded = false,
  workspacePath,
  workspaceIdentity,
  taskId,
  onReopen,
  onAddToChat,
  className,
}: {
  threads: readonly PrDiffReviewThread[];
  defaultExpanded?: boolean;
  workspacePath?: string;
  workspaceIdentity?: string;
  taskId?: string | null;
  onReopen?: (threadId: string) => void;
  onAddToChat?: (payload: { thread: PrDiffReviewThread; comment: PrDiffReviewComment; markdown: string }) => void;
  className?: string;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const participants = useMemo(() => uniqueThreadParticipants(threads), [threads]);

  if (threads.length === 0) return null;

  const visibleAvatars = participants.slice(0, MAX_VISIBLE_AVATARS);
  const overflowCount = Math.max(0, participants.length - visibleAvatars.length);
  const totalComments = threads.reduce((sum, thread) => sum + thread.comments.length, 0);
  const ariaLabel =
    threads.length === 1
      ? `Resolved conversation (${totalComments} ${totalComments === 1 ? "comment" : "comments"})`
      : `${threads.length} resolved conversations (${totalComments} ${totalComments === 1 ? "comment" : "comments"})`;

  const handleAddToChat = (thread: PrDiffReviewThread, comment: PrDiffReviewComment) => {
    const input = {
      path: thread.path,
      line: thread.line ?? null,
      endLine: thread.endLine ?? null,
      side: thread.side ?? null,
      author: comment.author,
      body: comment.body,
      diffExcerpt: comment.diffExcerpt ?? null,
      pullRequestNumber: thread.pullRequestNumber ?? null,
      pullRequestTitle: thread.pullRequestTitle ?? null,
    };
    if (onAddToChat) {
      onAddToChat({ thread, comment, markdown: formatPrReviewCommentForChat(input) });
      return;
    }
    if (workspacePath) {
      addPrReviewCommentToChat({
        ...input,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        taskId: taskId ?? null,
      });
    }
  };

  return (
    <div className={cn("inline-flex max-w-full flex-col items-start gap-1.5", className)} data-testid="resolved-diff-thread-group">
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={ariaLabel}
        data-testid="resolved-diff-thread-badge"
        onClick={() => setExpanded((current) => !current)}
        className="inline-flex h-6 items-center gap-1.5 rounded-full border border-border bg-surface px-2 text-ui-xs text-foreground-subtle transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex -space-x-1" data-testid="resolved-diff-thread-avatars">
          {visibleAvatars.map((participant) => (
            <span
              key={participant.author}
              title={participant.author}
              data-testid="resolved-diff-thread-avatar"
              className="inline-flex size-4 items-center justify-center overflow-hidden rounded-full border border-background bg-card text-ui-xs font-medium text-foreground"
            >
              {participant.avatarUrl ? (
                <img src={participant.avatarUrl} alt={participant.author} className="size-full object-cover" />
              ) : (
                authorInitials(participant.author)
              )}
            </span>
          ))}
          {overflowCount > 0 ? (
            <span
              data-testid="resolved-diff-thread-avatar-overflow"
              className="inline-flex size-4 items-center justify-center rounded-full border border-background bg-surface-hover text-ui-xs font-medium text-foreground-subtle"
            >
              +{overflowCount}
            </span>
          ) : null}
        </span>
        <CheckCircle2Icon className="size-3 shrink-0 text-success" aria-hidden="true" />
        <span>
          {threads.length === 1 ? "Resolved" : `${threads.length} resolved`}
        </span>
        <ChevronDownIcon
          className={cn("size-3 shrink-0 transition-transform", expanded && "rotate-180")}
          aria-hidden="true"
        />
      </button>

      {expanded ? (
        <div
          data-testid="resolved-diff-thread-panel"
          className="w-full min-w-72 space-y-2 rounded-lg border border-border bg-card p-3"
        >
          {threads.map((thread) => (
            <section
              key={thread.id}
              data-testid="resolved-diff-thread-item"
              data-thread-id={thread.id}
              className="space-y-2 rounded-md border border-border bg-background p-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate font-mono text-ui-xs text-foreground-subtle">
                  {thread.path}
                  {thread.line ? `:${thread.line}` : ""}
                </span>
                {onReopen ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-ui-xs"
                    data-testid="resolved-diff-thread-reopen"
                    onClick={() => onReopen(thread.id)}
                  >
                    <RotateCcwIcon className="size-3" aria-hidden="true" />
                    Reopen
                  </Button>
                ) : null}
              </div>
              <ul className="space-y-2">
                {thread.comments.map((comment) => (
                  <li key={comment.id} data-testid="resolved-diff-thread-comment" className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-ui-xs font-medium text-foreground">@{comment.author}</span>
                      {onAddToChat || workspacePath ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-ui-xs text-foreground-subtle hover:text-foreground"
                          data-testid="pr-comment-add-to-chat"
                          onClick={() => handleAddToChat(thread, comment)}
                        >
                          <MessageSquarePlusIcon className="size-3" aria-hidden="true" />
                          Add to chat
                        </Button>
                      ) : null}
                    </div>
                    <p className="whitespace-pre-wrap break-words text-ui-sm text-foreground">{comment.body}</p>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      ) : null}
    </div>
  );
}
