/**
 * Requests to open the Git workbench (the Git Graph dialog) at a view: from `orvlet git` through
 * the MCP bridge (specs/git-cli-open.md), from the command palette (specs/git-tags.md,
 * specs/git-cli-open.md "Palette and Changes pane") and from the Changes pane toolbar. The window's
 * GitWorkbenchHost owns the dialog and answers; nothing is stored. A request only opens a view:
 * the tool views below run nothing until the user acts inside the pane.
 */
export type GitWorkbenchView =
  | { kind: "history" }
  | { kind: "commit"; commit: string }
  | { kind: "compare"; from: string; to: string }
  | { kind: "blame"; path: string }
  | { kind: "conflicts" }
  | { kind: "create-tag-at-head" }
  | { kind: GitWorkbenchToolViewKind };

/**
 * Tool panes the palette and the Changes pane can open directly. The MCP bridge (`orvlet git`)
 * never produces these: its accepted views stay the five in `git.open`.
 */
export type GitWorkbenchToolViewKind = "stashes" | "reflog" | "undo" | "rebase" | "pull-requests" | "branch-stacks";

export const GIT_WORKBENCH_TOOL_VIEW_KINDS: readonly GitWorkbenchToolViewKind[] = [
  "stashes",
  "reflog",
  "undo",
  "rebase",
  "pull-requests",
  "branch-stacks",
];

export interface GitWorkbenchRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  view: GitWorkbenchView;
  /** A folder on this Mac (`orvlet git`): served by the Local Host, never a remote tab's Host. */
  localHost?: boolean;
}

const GIT_WORKBENCH_EVENT = "orvlet:git-workbench";

/** Returns false when no host handled the request. */
export function requestGitWorkbench(request: GitWorkbenchRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(GIT_WORKBENCH_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addGitWorkbenchListener(listener: (request: GitWorkbenchRequest) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as Partial<GitWorkbenchRequest> | null;
    if (!detail || typeof detail.workspacePath !== "string" || !detail.view) return;
    if (event.defaultPrevented) return;
    event.preventDefault();
    listener(detail as GitWorkbenchRequest);
  };
  window.addEventListener(GIT_WORKBENCH_EVENT, handler);
  return () => window.removeEventListener(GIT_WORKBENCH_EVENT, handler);
}
