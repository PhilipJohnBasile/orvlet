// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Review thread list for PullRequestEngagementPanel with optimistic resolve/reply states.
import {
  GITHUB_REACTION_CONTENTS,
  type GitHubReactionContent,
  type GitHubReviewThread,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";

export const REACTION_GLYPHS: Record<GitHubReactionContent, string> = {
  "+1": "👍",
  "-1": "👎",
  laugh: "😄",
  confused: "😕",
  heart: "❤️",
  hooray: "🎉",
  rocket: "🚀",
  eyes: "👀",
};

export function PullRequestReviewThreadsList({
  threads,
  busy,
  replyFor,
  replyText,
  optimisticReplies,
  onLoadThreads,
  onResolve,
  onReact,
  onToggleReply,
  onReplyTextChange,
  onSendReply,
}: {
  threads: readonly GitHubReviewThread[] | null;
  busy: string | null;
  replyFor: string | null;
  replyText: string;
  optimisticReplies: Record<string, string[]>;
  onLoadThreads: () => void;
  onResolve: (thread: GitHubReviewThread, resolved: boolean) => void;
  onReact: (commentId: string, content: GitHubReactionContent) => void;
  onToggleReply: (commentId: string | null) => void;
  onReplyTextChange: (text: string) => void;
  onSendReply: (commentId: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1.5">
        <p className="text-ui-sm text-foreground-subtle">Review threads</p>
        <Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={onLoadThreads} data-testid="git-pr-threads-load">
          {threads ? "Reload" : "Show threads"}
        </Button>
      </div>
      {threads?.length === 0 ? <p className="text-ui-sm text-foreground-subtle">No review threads.</p> : null}
      {threads ? (
        <ul className="flex max-h-72 flex-col gap-1 overflow-auto" data-testid="git-pr-threads">
          {threads.map((thread, index) => (
            <li
              key={thread.id ?? index}
              className="rounded-md border border-border px-2 py-1"
              data-thread-resolved={thread.isResolved}
              data-optimistic-pending={thread.id && busy === `resolve:${thread.id}` ? "true" : undefined}
            >
              <div className="flex items-center gap-1.5 text-ui-sm text-foreground-subtle">
                <span className="truncate">
                  {thread.comment?.author ?? "unknown"} · {thread.path}
                  {thread.originalLine ? `:${thread.originalLine}` : ""}
                </span>
                <Badge variant={thread.isResolved ? "secondary" : "outline"}>{thread.isResolved ? "Resolved" : "Open"}</Badge>
                {thread.id ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="ml-auto"
                    disabled={busy !== null}
                    data-testid={`git-pr-thread-resolve-${index}`}
                    onClick={() => onResolve(thread, !thread.isResolved)}
                  >
                    {thread.isResolved ? "Reopen" : "Resolve"}
                  </Button>
                ) : null}
              </div>
              {thread.comment ? (
                <>
                  <p className="whitespace-pre-wrap text-ui-base text-foreground">{thread.comment.body}</p>
                  <div className="flex flex-wrap items-center gap-1">
                    {GITHUB_REACTION_CONTENTS.map((content) => (
                      <button
                        key={content}
                        type="button"
                        aria-label={`React ${content}`}
                        disabled={busy !== null}
                        data-testid={`git-pr-react-${index}-${content}`}
                        className="rounded px-1 hover:bg-muted"
                        onClick={() => onReact(thread.comment!.id, content)}
                      >
                        {REACTION_GLYPHS[content]}
                      </button>
                    ))}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="ml-auto"
                      data-testid={`git-pr-thread-reply-${index}`}
                      onClick={() => onToggleReply(replyFor === thread.comment!.id ? null : thread.comment!.id)}
                    >
                      Reply
                    </Button>
                  </div>
                  {(optimisticReplies[thread.comment.id] ?? []).map((posted, replyIndex) => (
                    <p
                      key={`${thread.comment!.id}-reply-${replyIndex}`}
                      className="mt-1 rounded bg-surface px-2 py-1 text-ui-sm text-foreground-subtle"
                      data-testid={`git-pr-thread-optimistic-reply-${index}`}
                      data-optimistic-pending={busy === `reply:${thread.comment!.id}` ? "true" : undefined}
                    >
                      {posted}
                    </p>
                  ))}
                  {replyFor === thread.comment.id ? (
                    <form
                      className="mt-1 flex items-center gap-1.5"
                      onSubmit={(event) => {
                        event.preventDefault();
                        onSendReply(thread.comment!.id);
                      }}
                    >
                      <Input value={replyText} aria-label="Reply" data-testid="git-pr-thread-reply-input" onChange={(event) => onReplyTextChange(event.target.value)} />
                      <Button type="submit" size="sm" disabled={busy !== null || replyText.trim() === ""} data-testid="git-pr-thread-reply-send">
                        Post reply
                      </Button>
                    </form>
                  ) : null}
                </>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
