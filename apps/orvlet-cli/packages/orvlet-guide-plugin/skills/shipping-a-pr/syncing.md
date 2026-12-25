# Syncing a PR that is behind or conflicted

Use when a snapshot (`checks.md`) shows `BEHIND` or `DIRTY`, or the user asks to update the branch.
Pushing needs the user's request or approval, as everywhere in this skill.

    node scripts/pr-sync.mjs --base origin/main [--evidence evidence.json]

1. **Fetch, then match the PR's history.** The script fetches and rebases. If the branch already
   contains merge commits it merges instead (`--mode merge` or `--mode rebase` overrides). It refuses
   to start on a dirty tree or inside an unfinished rebase or merge.
2. **Conflicts: read both sides.** On `status: "conflict"` the operation is left in progress. For each
   listed file read the base, ours and theirs versions (`git show :1:<file>`, `:2:`, `:3:`) and the
   commits that changed each side (`git log --oneline <base-old>..<base> -- <file>`). Decide what each
   side intended before editing; never pick a side wholesale or delete code you did not read. Then
   `git add`, `git rebase --continue` (or commit the merge), and run with `--finish`.
3. **Reassess evidence; do not rerun everything.** Keep a list of the checks you already ran as
   `evidence.json`: `[{"command": "pnpm test foo", "inputs": ["src/foo/", "package.json"]}]`. The
   script compares the tree each check ran on with the new tree and reports each check as
   `still-valid` or `invalidated` with the changed inputs. Rerun only invalidated checks. A check with
   no declared inputs is treated as invalidated. Conflict resolutions count as changes.
4. **Push only from a clean tree.** With `--push` the script pushes only when the tree is clean and no
   rebase or merge is in progress. A rebased branch uses
   `--force-with-lease=refs/heads/<branch>:<sha the branch tracked before the sync>`, never a bare `--force`; a merge is a
   plain push. If the lease is rejected someone else pushed: fetch, read what they added, and
   start again; do not retry with force.
5. **Report**: what was behind or conflicted, how each conflict was resolved, which checks were
   invalidated and rerun, which were kept and why, and the push command and result. Then take a
   snapshot (`checks.md`).
