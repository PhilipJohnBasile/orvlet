import type { IGitService } from "@orvlet/services";
import type { GitUndoJournal } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useGitWorkbenchResource } from "./useGitWorkbenchResource.js";

const loadJournal = (gitService: IGitService, workspacePath: string, workspaceIdentity?: string) => gitService.getUndoJournal({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });

function formatTime(atMs: number | null): string {
  return atMs ? new Date(atMs).toLocaleString() : "";
}

/** Operation undo journal (specs/git-undo-journal.md): the branch's reflog and Orvlet backup refs. */
export function GitUndoPane({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const journal = useGitWorkbenchResource<GitUndoJournal>(workspacePath, loadJournal, workspaceIdentity);
  const confirm = useConfirmDialog();
  const data = journal.data;

  const moveTo = async (targetCommit: string, label: string) => {
    if (!data?.tipCommitId) return;
    const where = data.branch ?? "HEAD";
    const confirmed = await confirm({
      title: `Move ${where} from ${data.tipCommitId.slice(0, 7)} back to ${targetCommit.slice(0, 7)}?`,
      description: `${label} Orvlet saves the current tip as a backup ref first. Uncommitted changes are kept; the undo stops if they would be overwritten.`,
      confirmLabel: "Undo",
      testId: "git-undo-confirm",
    });
    if (!confirmed) return;
    await journal.run(
      (gitService) => gitService.undoToCommit({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), branch: data.branch, expectedTip: data.tipCommitId!, targetCommit, confirmed: true }),
      (result) => `${where} is now at ${result.tipCommitId.slice(0, 7)}. The previous tip is saved as ${result.backupRef}.`,
    );
  };

  const deleteBackup = async (ref: string) => {
    const confirmed = await confirm({
      title: "Delete this backup ref?",
      description: `${ref} will be removed. Commits only it references may later be pruned by Git.`,
      confirmLabel: "Delete backup",
      confirmVariant: "destructive",
      testId: "git-undo-delete-backup-confirm",
    });
    if (!confirmed) return;
    await journal.run((gitService) => gitService.deleteUndoBackup({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), ref, confirmed: true }), () => `Deleted ${ref}.`);
  };

  return (
    <section aria-label="Undo journal" className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-ui-lg font-medium">Undo {data?.branch ? `on ${data.branch}` : data ? "(detached HEAD)" : ""}</h2>
        <Button variant="outline" size="sm" disabled={journal.loading || journal.busy} onClick={() => void journal.refresh()}>
          Refresh
        </Button>
      </div>
      <p className="text-ui-caption text-foreground-subtle">
        Operations read from Git's reflog of this branch. Undo moves the branch back to where it was before the operation with git reset --keep. Nothing is deleted.
      </p>
      {journal.loading ? <p role="status">Reading the journal…</p> : null}
      {journal.error ? <p role="alert" className="break-words text-danger">{journal.error}</p> : null}
      {journal.notice ? <p role="status" className="break-words text-success">{journal.notice}</p> : null}
      {data && !data.workingTreeClean ? (
        <p className="text-warning">You have uncommitted changes. Undo keeps them, and stops if a change would be overwritten.</p>
      ) : null}
      {data?.entries.length === 0 ? <p>No operations are recorded for this branch.</p> : null}
      {data?.entries.length ? (
        <ul aria-label="Operations" className="rounded-lg border border-border">
          {data.entries.map((entry, index) => (
            <li key={entry.selector} className="flex items-center gap-3 border-b border-border px-3 py-2 last:border-b-0" data-undo-kind={entry.kind}>
              <span className="w-20 shrink-0 rounded-md bg-surface px-1.5 text-center text-ui-caption">{entry.kind}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate">{entry.message || "(no message)"}</span>
                <span className="block text-ui-caption text-foreground-subtle">
                  {formatTime(entry.atMs)} · {entry.previousCommitId ? `${entry.previousCommitId.slice(0, 7)} → ` : ""}{entry.commitId.slice(0, 7)}
                </span>
              </span>
              {index === 0 && entry.previousCommitId && entry.commitId === data.tipCommitId ? (
                <Button size="sm" variant="outline" disabled={journal.busy} onClick={() => void moveTo(entry.previousCommitId!, `This undoes: ${entry.message}.`)}>
                  Undo this
                </Button>
              ) : entry.previousCommitId && entry.previousCommitId !== data.tipCommitId ? (
                <Button size="sm" variant="ghost" disabled={journal.busy} onClick={() => void moveTo(entry.previousCommitId!, `This returns to the state before: ${entry.message}.`)}>
                  Go back to before
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {data?.backups.length ? (
        <>
          <h3 className="font-medium">Backup refs</h3>
          <ul aria-label="Backup refs" className="rounded-lg border border-border">
            {data.backups.map((backup) => (
              <li key={backup.ref} className="flex items-center gap-3 border-b border-border px-3 py-2 last:border-b-0">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-mono text-ui-caption">{backup.ref}</span>
                  <span className="block text-ui-caption text-foreground-subtle">{formatTime(backup.atMs)} · {backup.commitId.slice(0, 7)}</span>
                </span>
                <Button size="sm" variant="outline" disabled={journal.busy || backup.commitId === data.tipCommitId} onClick={() => void moveTo(backup.commitId, `This restores ${backup.ref}.`)}>
                  Restore
                </Button>
                <Button size="sm" variant="ghost" disabled={journal.busy} onClick={() => void deleteBackup(backup.ref)}>
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}
