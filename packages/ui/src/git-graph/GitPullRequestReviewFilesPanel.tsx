// The expanded part of a review inbox row (specs/github-review-inbox.md): the stack summary with the related
// pull requests' diffs and checks, and the changed files with their viewed marks you can change (row 1780).
import type { GitHubPullRequestReviewFile } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import type { PullRequestListItem, RelatedPullRequest } from "./githubReviewInboxProjection.js";

export type ReviewFileState = {
  loading: boolean;
  files: GitHubPullRequestReviewFile[] | null;
  error: string;
};

export function ReviewFilesPanel({
  pr,
  fileState,
  related,
  viewedError,
  pendingViewed,
  onSetViewed,
}: {
  pr: Pick<PullRequestListItem, "number">;
  fileState: ReviewFileState | undefined;
  related: readonly RelatedPullRequest[];
  viewedError: string;
  pendingViewed: Readonly<Record<string, boolean>>;
  onSetViewed?: (path: string, viewed: boolean) => void;
}) {
  const files = fileState?.files ?? null;
  return (
    <div className="border-t border-border px-3 py-2">
      {related.length > 0 ? (
        <section aria-label={`Summary of pull request #${pr.number}`} data-pr-summary={pr.number} className="mb-2">
          <p className="text-ui-sm font-medium">
            Part of a stack with {related.length} other pull {related.length === 1 ? "request" : "requests"}
          </p>
          <ul aria-label={`Related pull requests of #${pr.number}`} className="space-y-0.5 text-ui-sm">
            {related.map((entry) => (
              <li key={entry.number} data-related-pull-request={entry.number} className="flex items-center gap-2">
                <span className="font-mono text-foreground-subtle">#{entry.number}</span>
                <span className="min-w-0 flex-1 truncate">{entry.title}</span>
                <a href={entry.diffUrl} target="_blank" rel="noreferrer" className="hover:underline" aria-label={`Diff of pull request #${entry.number}`}>
                  Diff
                </a>
                <a href={entry.checksUrl} target="_blank" rel="noreferrer" className="hover:underline" aria-label={`Checks of pull request #${entry.number}`}>
                  Checks
                </a>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {viewedError ? (
        <p role="alert" className="break-words text-danger">
          {viewedError}
        </p>
      ) : null}
      {fileState?.loading ? <p role="status">Reading file review state…</p> : null}
      {fileState?.error ? (
        <p role="alert" className="break-words text-danger">
          {fileState.error}
        </p>
      ) : null}
      {files ? (
        <ul aria-label={`Changed files for pull request #${pr.number}`} className="space-y-1">
          {files.map((file) => (
            <li key={file.path} data-review-file={file.path} className="flex items-center justify-between gap-3 text-ui-sm">
              <span className="min-w-0 truncate font-mono">{file.path}</span>
              <span className="flex shrink-0 items-center gap-2 text-foreground-subtle">
                {file.viewedState === "VIEWED" ? "Viewed" : file.viewedState === "UNVIEWED" ? "Unviewed" : "Changed since viewed"}
                {onSetViewed ? <Button
                  size="sm"
                  variant="ghost"
                  disabled={pendingViewed[`${pr.number}:${file.path}`] === true}
                  data-review-file-viewed-toggle={file.path}
                  aria-label={`${file.viewedState === "VIEWED" ? "Mark as unviewed" : "Mark as viewed"}: ${file.path}`}
                  onClick={() => onSetViewed(file.path, file.viewedState !== "VIEWED")}
                >
                  {file.viewedState === "VIEWED" ? "Mark as unviewed" : "Mark as viewed"}
                </Button> : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
