# Git tags: create, delete and push

Ledger row 1641. Git Graph already shows tags as refs on their commits
(`specs/git-graph-history.md`). This adds three explicit user actions.

## Behavior

- **Create tag.** The expanded commit detail in Git Graph has **Create tag…**. It asks for a tag
  name and an optional message. With a message the tag is annotated (`git tag -a -m`), without one
  it is lightweight. The tag points at that commit's full id, never at a moving ref. The command
  palette entry **Git: Create Tag at HEAD** opens Git Graph with the same form for the commit `HEAD`
  points at.
- **Delete tag.** A tag ref shown in a commit's detail has **Delete tag**. After a confirmation that
  names the tag and says the remote is not changed, it runs `git tag -d <name>`. Deleting is local
  only; a tag that was pushed stays on the remote.
- **Push tag.** A tag ref has **Push tag…**, which lists the repository's configured remotes
  (`git remote`) and pushes exactly that one tag to the chosen remote
  (`git push <remote> refs/tags/<name>:refs/tags/<name>`). Tags are never pushed by any other
  action: creating a tag, committing and pushing a branch do not send tags (Orvlet never passes
  `--tags` or `--follow-tags`).

Refusals, each reported in place without running the write:

- an existing tag name: "A tag named <name> already exists." (checked with
  `rev-parse --verify --quiet refs/tags/<name>`, and Git itself refuses again without `-f`, so a
  concurrent creator cannot be overwritten; Orvlet never passes `-f`);
- a name Git rejects (`git check-ref-format refs/tags/<name>`), a leading dash, whitespace or control
  characters, a `refs/` prefix;
- a message over 4,096 characters or containing NUL;
- a commit id that is not a full SHA-1/SHA-256 id of an existing commit;
- deleting or pushing a tag that does not exist;
- pushing to a name that is not one of the repository's configured remotes (a URL is refused).

## Ownership

The workspace's Host owns every tag read and write through `IGitService` (`createGitTagService`
in `packages/services/src/git/tagService.ts`, the existing argument-array Git command provider).
Remote workspaces route to their own Host. Requests are runtime-validated with the schemas in
`@orvlet/shared` (`git-tags.ts`). The renderer keeps only the form drafts and the request state;
after a successful write it reloads the graph page so refs show the new state. There is no cache of
tags and no queue.

`listTagRemotes` (`git remote`) is a `read` command. Create, delete and push are `user-action`
(`userInitiatedTrust`, `specs/git-hardening.md`): they honour the user's configuration (signing via
`tag.gpgSign`, credential helpers and SSH for push) only after the repository is trusted, exactly as
commit and push do. Every command has a 30-second deadline; push has 120 seconds. Output is bounded.
A failed or ambiguous write is not retried.

## Verification

- `packages/services/test/gitTags.row1641.test.ts`: a real temporary repository with a local bare
  remote (global and system Git configuration ignored): annotated tag on an older commit appears in
  `git tag -n` with its message and in the commit graph refs; lightweight tag; duplicate refused
  (and the original target unchanged); invalid names refused; delete removes the local tag only
  (the bare remote keeps a pushed tag); push sends only the chosen tag to the bare remote; a URL or
  unknown remote is refused; creating a tag and pushing a branch never push tags.
- `packages/ui/test/gitTagActions.row1641.test.ts`: the commit detail form calls the service with
  the commit's full id, a message makes it annotated, errors show in place, delete asks first.
- `tests/git-tags.row1641.electron.mjs`: the real desktop app against a test repository and a local
  bare remote in an isolated HOME.
