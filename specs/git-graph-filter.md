# Git Graph filters, branch solo and upstream divergence

## Filters

The commit graph has a filter bar: **Author**, **Message**, **Path**, **Since** and **Until**
(dates), and **Branches** (solo). Filters are sent with the graph request and applied by Git on the
Host; the renderer never filters a page it already has, so "Load more" stays correct.

`getCommitGraph({ workspacePath, maxCount, skip, filter? })` where `filter` is:

| Field | Git option | Validation |
| --- | --- | --- |
| `author` | `--author=<text>` with `--regexp-ignore-case --fixed-strings` | at most 200 characters |
| `message` | `--grep=<text>` with `--regexp-ignore-case --fixed-strings` | at most 200 characters |
| `since`, `until` | `--since=<YYYY-MM-DD>`, `--until=<YYYY-MM-DDT23:59:59>` | ISO dates `YYYY-MM-DD` |
| `path` | `-- <path>` with `--full-history` | relative to the repository, no `..`, at most 400 characters |
| `refs` | the listed refs instead of `HEAD --branches --tags --remotes` | at most 20 names from `getGraphRefs` |

- Text is always passed as literal strings (`--fixed-strings`), never as a pattern the user did not
  type, and every value is one argument; nothing runs through a shell.
- **Branch solo.** `refs` limits the graph to commits reachable from the chosen branches (local or
  remote-tracking), so the lanes of other branches disappear. `getGraphRefs({ workspacePath })`
  lists the local branches, remote-tracking branches and tags (at most 500) for the chooser. A name
  that is not in the current ref list is refused ("Refresh the branch list; <name> no longer
  exists.").
- With any filter active the graph shows "Filtered" and a **Clear filters** button; an empty result
  says "No commits match these filters."

## Upstream divergence

Git Graph has a **Divergence** view. `getBranchDivergence({ workspacePath })` returns, for the
current branch and its upstream (`@{upstream}`):

- the branch, the upstream name, the merge base, `aheadCount` and `behindCount` (`git rev-list
  --left-right --count HEAD...@{upstream}`);
- the commits only on the branch (ahead) and only on the upstream (behind), newest first, at most 100
  each with `truncated` flags (`git log --left-right --cherry-mark HEAD...@{upstream}`); a commit whose
  change is already on the other side (equivalent patch, `=`) is marked `equivalent`.
- A branch without an upstream returns `status: "no-upstream"`; a detached HEAD `status:
  "detached"`. Nothing is fetched: the view says "Counts use the last fetched state of <upstream>."

The view draws two columns (ahead on the left, behind on the right) joined at the merge base, so the
divergence reads at a glance.

## Verification

- `packages/services/test/gitGraphFilter.test.ts`: a real repository with two authors, dated
  commits, two branches and a path; each filter, their combination, solo on one branch, paging with a
  filter, refusal of `..` paths and unknown refs; divergence against a real local bare remote (ahead
  only, behind only, both, equivalent patch, no upstream, detached).
- `packages/ui/test/gitGraphFilterBar.test.ts`: the filter bar sends the filter, solo selection and
  clearing; the divergence view renders both sides.

## Git hardening

Orvlet's own Git here is hardened as described in `specs/git-hardening.md`. Filtered graph queries run at `read`.
