# Repository operation undo journal

Git Graph has an **Undo** view: a journal of the operations that moved the current branch, read from
Git itself, with a safe way to put the branch back where it was before any of them. There is no
Orvlet-side copy of the history: the journal is the branch's reflog plus Orvlet's backup refs.

## Reading

`getUndoJournal({ workspacePath })` returns, for the current branch (a detached HEAD uses the HEAD
reflog):

- **Operations**: the latest 100 entries of `git reflog show refs/heads/<branch>` (or `HEAD`), each
  with the new commit id, the previous commit id (the next older entry; absent for the oldest), the
  reflog selector, time and message, and a kind parsed from the message: `commit`, `amend`,
  `merge`, `rebase`, `reset`, `cherry-pick`, `revert`, `pull`, `branch` (created), `checkout`,
  `recovery` or `other`.
- **Backup refs**: every ref under `refs/orvlet/backups/` (created before interactive rebases,
  squash merges and undo itself) with its commit id and time.
- The branch, its current tip and whether the working tree is clean.

Messages are untrusted text: control characters are removed and length is bounded.

## Undoing

`undoToCommit({ workspacePath, branch, expectedTip, targetCommit, confirmed: true })` moves the
current branch back to an earlier position ("Undo this operation" uses the entry's previous commit;
"Restore" on a backup ref uses the backup's commit):

1. Refuses without `confirmed: true`; the UI asks "Move <branch> from <tip> back to <target>?
   Orvlet saves the current tip as a backup ref first. Uncommitted changes are kept; the undo stops
   if they would be overwritten."
2. The branch must still be checked out and at `expectedTip` (`stale` otherwise), no operation may
   be in progress, and the target must be a commit object.
3. Creates `refs/orvlet/backups/undo-<UTC time>` at the current tip (create-only).
4. Runs `git reset --keep <target>`, which moves the branch and updates the files that differ, and
   refuses (changing nothing) when a local change would be lost.
5. Returns the new tip and the backup ref, so the undo itself can be undone from the same view.

Nothing is deleted: undo never removes a ref, and backup refs stay until the user deletes them with
`deleteUndoBackup({ workspacePath, ref, confirmed: true })` (only refs under
`refs/orvlet/backups/`).

## Verification

`packages/services/test/gitUndoJournal.test.ts`: in a real temporary repository, a `reset --hard`
and an interactive rebase appear as operations with their previous commits; undoing each restores
the prior tip and leaves a backup ref; a stale expected tip and a local change that would be lost are
refused without changes; restoring a backup ref and deleting it work; a detached HEAD uses the HEAD
reflog.

## Git hardening

Orvlet's own Git here is hardened as described in `specs/git-hardening.md`. Journal reads run at `read`; Orvlet's backup refs are `internal-write`; the undo itself (`reset --keep`) is `user-action`.
