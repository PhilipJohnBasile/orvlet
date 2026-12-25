# `orvlet git`: open Git workbench views from the terminal

Ledger row 1640. `orvlet git` opens the repository of the current folder in the running app's Git
workbench (the Git Graph dialog, `specs/git-graph-history.md`) at a chosen view. It only opens
views: it never changes the repository, and any Git change still happens in the app with its usual
confirmations.

## Command

```
orvlet git [history]                  Commit graph (history)
orvlet git show <commit>              One commit's changes
orvlet git diff <from> <to>           Changes between two refs (from..to)
orvlet git blame <file>               Blame for a file of the repository
orvlet git conflicts                  Files with merge conflicts
options: --bridge-file <path>, -h/--help
```

The command runs Git itself, read-only, in the current folder (`rev-parse --show-toplevel`,
`rev-parse --verify --end-of-options <ref>^{commit}`, `ls-files --error-unmatch` for blame), with
the user's global and system Git configuration read as Git normally does but no write. It sends
only resolved full commit ids, the repository root and a repository-relative path. Errors that are
reported without contacting the app (exit code 1, nothing opens):

- not inside a Git repository;
- a ref that does not resolve to a commit: "Unknown revision: <ref>";
- a blame path outside the repository or not tracked by Git;
- wrong arguments.

## Handoff

The request goes to the running app over the existing local MCP bridge used by `orvlet send`
(`specs/mcp-server-mode.md`): the token-authenticated Unix socket that exists only while
**Settings → MCP → Use Orvlet from other apps** is on. When it is off or the app is not running the
command says so and exits 1; it never starts the app, never queues and never retries.

Bridge method `git.open` (runtime-validated in `@orvlet/shared/mcp-bridge`):
`{ workspace, cwd, view: "history" | "commit" | "compare" | "blame" | "conflicts", commit?, from?,
to?, path? }`. `workspace` and `cwd` are absolute folders, ids are full SHA-1/SHA-256 ids and `path`
is a repository-relative path without `..` segments. The CLI sends canonical folders; Main reads
the windows' local projects, compares canonical folders (a project opened as `/var/…` matches the
CLI's `/private/var/…`) and sends the request to the first window with a matching project under that
project's own path. That window focuses itself and opens the Git workbench there, reusing it. No window: "Open this
repository in Orvlet first. Orvlet does not open folders for other apps." Remote projects never
match (a path on this Mac is not a remote workspace identity).

In the window, the Git workbench host (`GitWorkbenchHost`, mounted once per main window) owns the
dialog it opens from these requests and from the command palette. The request selects:

- `history`: the Commit graph view;
- `commit`: the **Revision** view showing that commit's changes (`getRevisionReviewDiff` with the id);
- `compare`: the **Revision** view for `from..to`;
- `blame`: the **Blame** view for the file (`getBlame`, first 400 lines);
- `conflicts`: the **Conflicts** view listing conflicted files (`getConflictState`), each opening the
  conflict editor of the Review pane is left to the app's existing controls.

A second request for the same window replaces the open view; the request is not stored.

## Palette and Changes pane

The same host also answers requests from inside the app, which may name tool panes the bridge never
sends: `stashes` (**Stashes**), `reflog` (**Reflog**), `undo` (**Undo**), `rebase` (**Rebase**, with no
base commit chosen), `pull-requests` (**Pull requests**) and `branch-stacks` (**Branch stacks**). Each
opens the dialog on that pane exactly as its view-bar button would; opening runs nothing, and every
Git change still needs the user's action, and its confirmation, inside the pane. `git.open` keeps its
five views: the bridge maps only those and never produces a tool-pane request.

With a local repository project, the command palette lists **Git: History**, **Git: Stashes**,
**Git: Undo last operation…**, **Git: Recover lost commits** (the Reflog pane), **Git: Pull
requests** and **Git: Branch stacks**, beside **Git: Create Tag at HEAD**. They address the Local
Host like that command. **Git: Undo last operation…** only opens the undo journal; the palette never
runs an undo.

The Review toolbar of the Changes pane has **History and tools**. `GitPane` passes the pane's
repository folder and its workspace identity (when set) as the target, so the workbench is keyed by
`workspaceIdentity?.trim() || workspacePath` like the pane. It opens the workbench on the Commit
graph through the window's active services, so a remote pane stays on its own Host.

## Verification

- `packages/ui/test/gitWorkbenchDiscovery.discoverability.test.tsx`: each tool-pane request opens the
  dialog on the matching view, the palette lists the six Git commands and each dispatches its view,
  the bridge still maps an unknown view to history, and the toolbar button dispatches `history`.
- `packages/ui/test/reviewGuideRail.pane.row2029.test.tsx`: the real `GitPane` renders the button and
  its request carries the pane's path, plus the workspace identity when the pane has one.

- `apps/orvlet-cli/packages/cli/test/git-command.row1640.test.ts`: argument parsing, ref and path
  resolution against a real temporary repository, an invalid ref exits 1 without calling the
  bridge, and a fake bridge on a real Unix socket receives the validated `git.open` request.
- `tests/mcp-bridge-git-open.row1640.test.ts`: the controller routes `git.open` to the window that
  has the project and fails `not_found` otherwise.
- `tests/git-cli-open.row1640.electron.mjs`: the real desktop app in an isolated HOME with the bridge
  on; the built CLI opens history, a commit, a two-ref diff and blame in the existing window, and an
  invalid ref opens nothing.
