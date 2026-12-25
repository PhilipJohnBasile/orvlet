import { useEffect, useRef, useState } from "react";
import type { RevisionReviewDiff } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { formatCommitTime, getRefIcon, getShortHash } from "./GitGraphDisplay.js";
import type { GitGraphCommit } from "./layout.js";
import { GitCreateTagForm, GitTagRefActions, type GitGraphTagOperations } from "./GitTagActions.js";

export type GitGraphCommitAction = "rebase" | "cherry-pick" | "pick-hunks";

const COMMIT_ACTIONS: ReadonlyArray<{ id: GitGraphCommitAction; label: string }> = [
  { id: "rebase", label: "Rebase onto this commit" },
  { id: "cherry-pick", label: "Preview cherry-pick" },
  { id: "pick-hunks", label: "Pick hunks" },
];

/** Reads one commit's diff against its first parent on the workspace's Host (specs/git-graph-history.md). */
export type GitGraphCommitChangesLoader = (commitHash: string) => Promise<RevisionReviewDiff>;

interface GitGraphCommitDetailProps {
  commit: GitGraphCommit;
  loadChanges?: GitGraphCommitChangesLoader;
  /** Starts a history action (rebase onto, cherry-pick, pick hunks) from this commit. */
  onAction?: (action: GitGraphCommitAction, hash: string) => void;
  /** Create, delete and push tags (specs/git-tags.md). */
  tagOperations?: GitGraphTagOperations;
  /** Opens the Create tag form at once (the "Create Tag at HEAD" command). */
  createTagOpen?: boolean;
}

type ChangesState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "loaded"; diff: RevisionReviewDiff }
  | { status: "failed"; message: string };

export function GitGraphCommitDetail({ commit, loadChanges, onAction, tagOperations, createTagOpen }: GitGraphCommitDetailProps) {
  const { intl, locale } = useOrvletIntl();
  const [changes, setChanges] = useState<ChangesState>({ status: "idle" });
  // The commit the latest request belongs to; a late answer for another commit is dropped.
  const requestedHashRef = useRef<string | null>(null);

  useEffect(() => {
    requestedHashRef.current = null;
    setChanges({ status: "idle" });
  }, [commit.hash]);

  const showChanges = () => {
    if (!loadChanges) return;
    const hash = commit.hash;
    requestedHashRef.current = hash;
    setChanges({ status: "loading" });
    loadChanges(hash).then(
      (diff) => {
        if (requestedHashRef.current === hash) setChanges({ status: "loaded", diff });
      },
      (error: unknown) => {
        if (requestedHashRef.current === hash) setChanges({ status: "failed", message: getErrorMessage(error) });
      },
    );
  };

  return (
    <div className="border-t border-border bg-surface/45 px-3 py-3">
      <div className="grid gap-3 text-ui-base text-foreground-subtle md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <div className="min-w-0">
          <div className="mb-1 text-ui-base font-medium text-foreground-subtle">
            {intl.formatMessage({ id: "gitGraph.detail.subject" })}
          </div>
          <div className="break-words text-ui-base text-foreground">
            {commit.subject || getShortHash(commit.hash)}
          </div>
          {commit.refs.length > 0 ? (
            <div className="mt-2 flex min-w-0 flex-wrap gap-1">
              {commit.refs.map((ref) => (
                <span
                  key={`${commit.hash}:${ref.name}`}
                  className={cn(
                    "inline-flex h-5 min-w-0 items-center gap-1 rounded-md border border-border bg-card px-1.5 text-ui-base text-foreground-subtle",
                    ref.kind === "head" && "border-git-descendant bg-selected text-foreground",
                    ref.kind === "tag" && "border-git-added",
                  )}
                >
                  {getRefIcon(ref, "size-2.5")}
                  <span className="max-w-48 truncate">{ref.name}</span>
                </span>
              ))}
            </div>
          ) : null}
        </div>
        <div className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-2">
          <div className="min-w-0">
            <div className="text-foreground-subtlest">
              {intl.formatMessage({ id: "gitGraph.detail.commit" })}
            </div>
            <div className="truncate font-mono text-foreground">{commit.hash}</div>
          </div>
          <div className="min-w-0">
            <div className="text-foreground-subtlest">
              {intl.formatMessage({ id: "gitGraph.detail.author" })}
            </div>
            <div className="truncate text-foreground">{commit.authorName || "-"}</div>
          </div>
          <div className="min-w-0">
            <div className="text-foreground-subtlest">
              {intl.formatMessage({ id: "gitGraph.detail.date" })}
            </div>
            <div className="truncate text-foreground">
              {formatCommitTime(commit.authoredAtMs, locale) || "-"}
            </div>
          </div>
          <div className="min-w-0">
            <div className="text-foreground-subtlest">
              {intl.formatMessage({ id: "gitGraph.detail.parents" })}
            </div>
            <div className="truncate font-mono text-foreground">
              {commit.parents.length > 0 ? commit.parents.map(getShortHash).join(", ") : "-"}
            </div>
          </div>
        </div>
      </div>
      {onAction ? (
        <div className="mt-3 flex flex-wrap gap-2" aria-label="Commit actions">
          {COMMIT_ACTIONS.map((action) => (
            <Button key={action.id} type="button" size="sm" variant="outline" onClick={() => onAction(action.id, commit.hash)}>
              {action.label}
            </Button>
          ))}
        </div>
      ) : null}
      {tagOperations ? (
        <div className="mt-3 flex min-w-0 flex-col gap-2" data-git-graph-commit-tags="">
          <GitTagRefActions
            tags={commit.refs.filter((ref) => ref.kind === "tag").map((ref) => ref.name)}
            operations={tagOperations}
          />
          <GitCreateTagForm commitId={commit.hash} operations={tagOperations} initiallyOpen={Boolean(createTagOpen)} />
        </div>
      ) : null}
      {loadChanges ? (
        <div className="mt-3 min-w-0" data-git-graph-commit-changes="">
          {changes.status === "idle" ? (
            <Button type="button" variant="outline" size="sm" className="h-7 text-ui-base" onClick={showChanges}>
              {intl.formatMessage({ id: "gitGraph.detail.showChanges" })}
            </Button>
          ) : changes.status === "loading" ? (
            <div className="text-ui-base text-foreground-subtle" role="status">
              {intl.formatMessage({ id: "gitGraph.detail.changesLoading" })}
            </div>
          ) : changes.status === "failed" ? (
            <div className="break-words text-ui-base text-warning" role="alert">
              {intl.formatMessage({ id: "gitGraph.detail.changesFailed" }, { message: changes.message })}
            </div>
          ) : (
            <GitGraphCommitChanges diff={changes.diff} />
          )}
        </div>
      ) : null}
    </div>
  );
}

export function GitGraphCommitChanges({ diff }: { diff: RevisionReviewDiff }) {
  const { intl } = useOrvletIntl();
  if (diff.files.length === 0) {
    return (
      <div className="text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: "gitGraph.detail.changesEmpty" })}
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ul className="flex min-w-0 flex-col gap-2" aria-label={intl.formatMessage({ id: "gitGraph.detail.changes" })}>
        {diff.files.map((file) => (
          <li key={file.path} className="min-w-0 rounded-md border border-border bg-card">
            <div className="flex min-w-0 items-center gap-2 border-b border-border px-2 py-1 text-ui-base">
              <span className="truncate font-mono text-foreground">{file.path}</span>
              <span className="shrink-0 text-foreground-subtlest">{file.kind}</span>
              <span className="ml-auto shrink-0 font-mono text-git-added">+{file.added}</span>
              <span className="shrink-0 font-mono text-git-deleted">-{file.removed}</span>
            </div>
            {file.patch ? (
              <pre className="max-h-64 overflow-auto px-2 py-1 font-mono text-ui-base text-foreground">
                {file.patch.split("\n").map((line, index) => (
                  <div
                    key={index}
                    className={cn(
                      line.startsWith("+") && !line.startsWith("+++") && "text-git-added",
                      line.startsWith("-") && !line.startsWith("---") && "text-git-deleted",
                    )}
                  >
                    {line || " "}
                  </div>
                ))}
              </pre>
            ) : (
              <div className="px-2 py-1 text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "gitGraph.detail.binaryFile" })}
              </div>
            )}
          </li>
        ))}
      </ul>
      {diff.truncated ? (
        <div className="text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "gitGraph.detail.changesTruncated" })}
        </div>
      ) : null}
    </div>
  );
}
