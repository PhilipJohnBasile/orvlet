# Branch picker remote groups with a fetch-failure message (row 2195)

The branch picker lists remote branches grouped under each remote, below the local branches. Remote names may contain a
slash (`team/fork`). The lists come from local refs only: Orvlet makes no network request on its own (no fetch when
the picker opens).

- `IGitService.getRemoteBranches` (`gitRemoteBranches.ts`): `git remote` for the names and
  `git for-each-ref refs/remotes`; each ref goes to the longest matching remote name (`team/fork/dev` belongs to
  `team/fork`, not `team`); `<remote>/HEAD` is skipped.
- **Fetch remotes** (in the picker, explicit): `IGitService.fetchRemoteBranches` runs
  `git fetch --no-tags --quiet --prune -- <remote>` for each remote with `GIT_TERMINAL_PROMPT=0` and a 30 s limit.
  A failure shows "The fetch failed: <Git's message> The list below is from the last successful fetch." and the
  cached remote list stays usable; a success reloads it. Orvlet's hardened Git refuses the local `file` transport,
  which is also what the acceptance run hits.
- Choosing a remote branch switches to the local branch of that name when it exists, otherwise creates it from the
  remote ref (it then tracks it) and switches.

Verification: `packages/services/test/gitRemoteBranches.row2195.test.ts` (grouping, a real repository with a
slash-named remote, failed fetch keeps the list, no remotes) and the real Electron run
`tests/fixtures/branch-picker-remotes-real-app.row2195.mjs`.
