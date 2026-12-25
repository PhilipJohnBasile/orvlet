import type { GitHubReviewComment } from "@orvlet/shared";
import { dispatchCodeCommentAddToChat } from "@/lib/codeCommentContext.js";
import { joinFilePath } from "@/lib/path.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";

const MAX_HUNK_LINES = 12;

function trimHunk(diffHunk: string): string {
  const lines = diffHunk.split("\n");
  return lines.length <= MAX_HUNK_LINES ? diffHunk : lines.slice(-MAX_HUNK_LINES).join("\n");
}

export function formatReviewCommentsAsText(comments: readonly GitHubReviewComment[]): string {
  const blocks = comments.map((comment) => {
    const where = comment.line ? `${comment.path}:${comment.line}` : comment.path;
    const author = comment.author ? ` (${comment.author})` : "";
    return `- ${where}${author}: ${comment.body.trim()}`;
  });
  return `Address these pull request review comments:\n\n${blocks.join("\n")}\n`;
}

/**
 * Puts review comments into the composer for the user to review and send; never submits.
 * Each comment becomes a code-comment attachment in the composer that claims the event. When no
 * composer is listening (for example, the task pane is closed), the text goes to the workspace's
 * new-task draft instead. Returns where the comments went.
 */
export function sendReviewCommentsToComposer(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  comments: readonly GitHubReviewComment[];
}): "composer" | "draft" | "none" {
  const { workspacePath, workspaceIdentity, comments } = params;
  if (comments.length === 0) return "none";
  const dispatch = (comment: GitHubReviewComment): boolean => {
    const line = comment.line ?? comment.startLine ?? 1;
    return dispatchCodeCommentAddToChat({
      id: `github-review-${comment.id}`,
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      sourcePath: joinFilePath(workspacePath, comment.path),
      sourceTitle: comment.path,
      selectedText: trimHunk(comment.diffHunk),
      comment: comment.author ? `${comment.author}: ${comment.body.trim()}` : comment.body.trim(),
      startLine: comment.startLine ?? line,
      endLine: line,
      contextLabel: "Review comment",
    });
  };
  // The first comment tells whether a composer is listening; the rest follow the same path.
  const [first, ...rest] = comments;
  if (first && dispatch(first)) {
    for (const comment of rest) dispatch(comment);
    return "composer";
  }
  useOrvletSessionStore
    .getState()
    .requestComposerTextInsert(workspacePath, formatReviewCommentsAsText(comments), workspaceIdentity);
  return "draft";
}
