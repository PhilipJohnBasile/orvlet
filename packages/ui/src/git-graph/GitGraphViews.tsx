import { useMemo } from "react";
import { GitCherryPickPane } from "./GitCherryPickPane.js";
import { GitCommitSplitPane } from "./GitCommitSplitPane.js";
import { GitConflictPreviewPane } from "./GitConflictPreviewPane.js";
import { GitDivergencePane } from "./GitDivergencePane.js";
import { GitHunkPickPane } from "./GitHunkPickPane.js";
import { GitLfsPane } from "./GitLfsPane.js";
import { GitPullRequestsPane } from "./GitPullRequestsPane.js";
import { GitRebasePane } from "./GitRebasePane.js";
import { GitReflogPane } from "./GitReflogPane.js";
import { GitStashPane } from "./GitStashPane.js";
import { GitSubmodulesPane } from "./GitSubmodulesPane.js";
import { GitUndoPane } from "./GitUndoPane.js";
import { GitBranchStacksPane } from "./GitBranchStacksPane.js";
import { GitBlamePane, GitConflictsPane, GitRevisionPane } from "./GitWorkbenchPanes.js";

export type GitGraphView =
  | "graph"
  | "revision"
  | "blame"
  | "conflicts"
  | "divergence"
  | "rebase"
  | "cherry-pick"
  | "pick-hunks"
  | "split"
  | "undo"
  | "reflog"
  | "stashes"
  | "conflict-preview"
  | "submodules"
  | "lfs"
  | "pull-requests"
  | "branch-stacks";

export const GIT_GRAPH_VIEWS: ReadonlyArray<{ id: GitGraphView; label: string }> = [
  { id: "graph", label: "Commit graph" },
  { id: "revision", label: "Revision" },
  { id: "blame", label: "Blame" },
  { id: "conflicts", label: "Conflicts" },
  { id: "divergence", label: "Divergence" },
  { id: "rebase", label: "Rebase" },
  { id: "cherry-pick", label: "Cherry-pick" },
  { id: "pick-hunks", label: "Pick hunks" },
  { id: "split", label: "Split changes" },
  { id: "undo", label: "Undo" },
  { id: "reflog", label: "Reflog" },
  { id: "stashes", label: "Stashes" },
  { id: "conflict-preview", label: "Conflict preview" },
  { id: "submodules", label: "Submodules" },
  { id: "lfs", label: "LFS" },
  { id: "pull-requests", label: "Pull requests" },
  { id: "branch-stacks", label: "Branch stacks" },
];

/** The non-graph views of the Git Graph dialog; each owns its Host requests. */
export function GitGraphViews({
  view,
  workspacePath,
  workspaceIdentity,
  actionCommit,
  revisionTarget,
  blamePath,
}: {
  view: Exclude<GitGraphView, "graph">;
  workspacePath: string;
  workspaceIdentity?: string;
  actionCommit: string | null;
  /** The Revision view's commit or `from..to` (specs/git-cli-open.md). */
  revisionTarget?: string;
  /** The Blame view's repository-relative file. */
  blamePath?: string;
}) {
  const cherryPickCommits = useMemo(() => (actionCommit ? [actionCommit] : []), [actionCommit]);
  switch (view) {
    case "revision":
      return <GitRevisionPane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} {...(revisionTarget ? { initialTarget: revisionTarget } : {})} />;
    case "blame":
      return <GitBlamePane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} {...(blamePath ? { initialPath: blamePath } : {})} />;
    case "conflicts":
      return <GitConflictsPane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />;
    case "divergence":
      return <GitDivergencePane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />;
    case "rebase":
      return <GitRebasePane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} baseCommit={actionCommit} />;
    case "cherry-pick":
      return <GitCherryPickPane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} initialCommits={cherryPickCommits} />;
    case "pick-hunks":
      return <GitHunkPickPane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} commitId={actionCommit} />;
    case "split":
      return <GitCommitSplitPane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />;
    case "undo":
      return <GitUndoPane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />;
    case "reflog":
      return <GitReflogPane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />;
    case "stashes":
      return <GitStashPane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />;
    case "conflict-preview":
      return <GitConflictPreviewPane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />;
    case "submodules":
      return <GitSubmodulesPane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />;
    case "lfs":
      return <GitLfsPane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />;
    case "pull-requests":
      return (
        <GitPullRequestsPane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />
      );
    case "branch-stacks":
      return (
        <GitBranchStacksPane workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />
      );
  }
}
