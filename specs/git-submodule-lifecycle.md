# Git submodules and parent pointer review

Git Graph has a **Submodules** view for the workspace's repository. Worktrees keep their existing
manager in the Git pane (`specs/worktrees.md`); this view covers submodules. Every operation is an
`IGitService` Host route (`packages/services/src/git/gitSubmoduleService.ts`), so a remote
workspace's submodules are handled by its own Host.

## Listing

`listSubmodules({ workspacePath })` combines, per submodule in `.gitmodules`
(`git config --file .gitmodules --get-regexp '^submodule\..*\.path$'`):

- name, path and URL (from `.gitmodules`; an entry without a URL shows "No URL in .gitmodules");
- the **recorded pointer**: the commit the parent's index records (`git ls-files --stage`, mode
  160000), and the pointer in `HEAD` (`git ls-tree HEAD`);
- the **checked-out commit** inside the submodule (`git submodule status`), with its describe text;
- status: `uninitialized` (`-` prefix), `conflict` (`U`), `pointer-drift` (`+`: the checked-out
  commit differs from the recorded pointer), `modified` (clean pointer, dirty working tree inside the
  submodule), `staged-pointer` (the index pointer differs from `HEAD`, i.e. a pointer change is
  staged) or `clean`;
- whether the submodule's working tree has uncommitted changes (`git status --porcelain` inside it;
  not read for an uninitialized submodule).

Nothing is fetched while listing.

## Actions

| Action | Git | Notes |
| --- | --- | --- |
| **Init** | `git submodule init -- <path>` | local only |
| **Update** | `git submodule update --init [--recursive] -- <path>` | checks out the recorded pointer; may fetch from the submodule URL. Refused when the submodule has uncommitted changes. |
| **Sync URL** | `git submodule sync -- <path>` | copies the `.gitmodules` URL into the configuration |
| **Review pointer** | `git log --oneline <old>..<new>` inside the submodule (both directions) | old = pointer in `HEAD`, new = checked-out commit (or the staged pointer) |
| **Stage pointer** | `git add -- <path>` | records the checked-out commit as the new pointer; requires `confirmed: true` |

- Paths must be submodule paths listed by `.gitmodules`; anything else is refused.
- URLs using `ext::` are refused before any command runs. Other protocol rules are Git's own
  (`protocol.file.allow` and friends): Orvlet never relaxes them.
- Hooks are disabled (`core.hooksPath` = the null device), no terminal prompt, no pager.
- **Review pointer** lists the commits between the recorded pointer and the checked-out commit
  (at most 200 each way): commits the new pointer adds, and commits it removes (when the checked-out
  commit is behind). When a commit is missing locally the review says "Commit <id> is not in the
  submodule; run Update to fetch it."
- Each action returns the refreshed list; errors are shown with Git's message, bounded.

## Verification

`packages/services/test/gitSubmodules.test.ts` builds a real parent repository with a real
submodule from a local repository (allowing the file protocol only in the test's Git
configuration): list (clean), uninitialized after a fresh clone, init + update, pointer drift after
committing in the submodule, the review listing that commit, staging the pointer, sync after a URL
change, a dirty submodule refusing update, and an unknown path refused.

## Git hardening

Orvlet's own Git here is hardened as described in `specs/git-hardening.md`. Status and log inside a submodule run at `read`; init, sync, update and staging are `user-action`. Each submodule's own configuration is scanned too, so a modified submodule stays visible in the Git pane while its filters and hooks never run on reads.
