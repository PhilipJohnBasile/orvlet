// Repository operation undo journal (specs/git-undo-journal.md): the current branch's reflog plus
// Orvlet's backup refs, and a guarded `git reset --keep` back to an earlier position.
import {
  GIT_BACKUP_REF_PREFIX,
  GIT_UNDO_JOURNAL_MAX_ENTRIES,
  classifyReflogMessage,
  gitDeleteUndoBackupRequestSchema,
  gitUndoJournalRequestSchema,
  gitUndoJournalSchema,
  gitUndoToCommitRequestSchema,
  gitUndoToCommitResultSchema,
  type GitDeleteUndoBackupRequest,
  type GitUndoBackup,
  type GitUndoJournal,
  type GitUndoJournalEntry,
  type GitUndoJournalRequest,
  type GitUndoToCommitRequest,
  type GitUndoToCommitResult,
} from "@orvlet/shared";
import { gitLocalSuccess, gitLocalText, type GitLocalRepository } from "./gitLocalRepository.js";
import {
  createBackupRef,
  deleteRefIfAt,
  describeGitFailure,
  isTrackedTreeClean,
  readCurrentBranch,
  readHeadCommit,
  requireNoOperation,
} from "./gitOperationState.js";

type ResolveRepository = (workspacePath: string) => Promise<GitLocalRepository>;

/** `-z` reflog records of `%H %gd %gs` with `--date=unix`, newest first. */
export function parseUndoReflog(stdout: string, ref: string): GitUndoJournalEntry[] {
  const fields = stdout.split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length % 3 !== 0) throw new Error("Git returned an incomplete reflog. Refresh and try again.");
  const records: Array<{ commitId: string; atMs: number | null; message: string }> = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const at = /@\{(\d+)\}$/u.exec(fields[index + 1]!);
    records.push({
      commitId: fields[index]!,
      atMs: at ? Number(at[1]) * 1000 : null,
      message: gitLocalText(fields[index + 2]!),
    });
  }
  return records.map((record, index) => ({
    selector: `${ref}@{${index}}`,
    kind: classifyReflogMessage(record.message),
    message: record.message,
    commitId: record.commitId,
    previousCommitId: records[index + 1]?.commitId ?? null,
    atMs: record.atMs,
  }));
}

function backupTime(ref: string): number | null {
  const match = /-(\d{8})T(\d{6})(\d{3})Z(?:-\d+)?$/u.exec(ref);
  if (!match) return null;
  const [date, time, ms] = [match[1]!, match[2]!, match[3]!];
  const iso = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4, 6)}.${ms}Z`;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
}

async function readBackups(repository: GitLocalRepository): Promise<GitUndoBackup[]> {
  const result = await repository.run(
    ["for-each-ref", "--sort=-refname", "--count=500", "--format=%(refname)%00%(objectname)", GIT_BACKUP_REF_PREFIX],
    1024 * 1024,
  );
  gitLocalSuccess(result, "listing backup refs");
  return result.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [ref = "", commitId = ""] = line.split("\0");
      return { ref, commitId, atMs: backupTime(ref) };
    });
}

export function createUndoJournalService(options: { resolve: ResolveRepository }) {
  return {
    async getUndoJournal(input: GitUndoJournalRequest): Promise<GitUndoJournal> {
      const { workspacePath } = gitUndoJournalRequestSchema.parse(input);
      const repository = await options.resolve(workspacePath);
      const branch = await readCurrentBranch(repository.run);
      const ref = branch ? `refs/heads/${branch}` : "HEAD";
      const head = await repository.run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
      const reflog = await repository.run(
        ["reflog", "show", "--date=unix", "--no-abbrev", "--no-color", "-z",
          "--format=%H%x00%gd%x00%gs", `--max-count=${GIT_UNDO_JOURNAL_MAX_ENTRIES + 1}`, ref, "--"],
        1024 * 1024,
      );
      // A branch without a reflog (core.logAllRefUpdates=false) shows no operations, not an error.
      const entries = reflog.exitCode === 0 ? parseUndoReflog(reflog.stdout, ref) : [];
      if (reflog.timedOut || reflog.outputTruncated) gitLocalSuccess(reflog, "reading the reflog");
      return gitUndoJournalSchema.parse({
        branch,
        tipCommitId: head.exitCode === 0 ? head.stdout.trim() : null,
        workingTreeClean: await isTrackedTreeClean(repository.run),
        entries: entries.slice(0, GIT_UNDO_JOURNAL_MAX_ENTRIES),
        backups: await readBackups(repository),
        truncated: entries.length > GIT_UNDO_JOURNAL_MAX_ENTRIES,
      });
    },

    async undoToCommit(input: GitUndoToCommitRequest): Promise<GitUndoToCommitResult> {
      const request = gitUndoToCommitRequestSchema.parse(input);
      const repository = await options.resolve(request.workspacePath);
      await requireNoOperation(repository.gitDirectory);
      const branch = await readCurrentBranch(repository.run);
      const tip = await readHeadCommit(repository.run);
      if (branch !== request.branch || tip !== request.expectedTip) {
        throw new Error("The branch moved since the journal was read. Refresh and try again.");
      }
      const type = await repository.run(["cat-file", "-t", request.targetCommit]);
      if (type.exitCode !== 0 || type.stdout.trim() !== "commit") {
        throw new Error("The target commit is no longer in this repository; it may have been pruned.");
      }
      if (request.targetCommit === tip) throw new Error("The branch is already at that commit.");
      const backupRef = await createBackupRef(repository.run, "undo", tip);
      const reset = await repository.run(["reset", "--keep", request.targetCommit], 1024 * 1024);
      if (reset.exitCode !== 0) {
        await deleteRefIfAt(repository.run, backupRef, tip);
        if (reset.timedOut || reset.outputTruncated) gitLocalSuccess(reset, "moving the branch");
        throw new Error(
          `Nothing was changed: moving the branch would overwrite uncommitted changes. ${describeGitFailure(reset.stderr)}`,
        );
      }
      return gitUndoToCommitResultSchema.parse({ tipCommitId: await readHeadCommit(repository.run), backupRef });
    },

    async deleteUndoBackup(input: GitDeleteUndoBackupRequest): Promise<{ deleted: string }> {
      const request = gitDeleteUndoBackupRequestSchema.parse(input);
      const repository = await options.resolve(request.workspacePath);
      const current = await repository.run(["rev-parse", "--verify", "--quiet", request.ref]);
      if (current.exitCode !== 0) throw new Error("This backup ref no longer exists.");
      const deleted = await repository.run(["update-ref", "-d", request.ref, current.stdout.trim()], undefined, undefined, "internal-write");
      gitLocalSuccess(deleted, "deleting the backup ref");
      return { deleted: request.ref };
    },
  };
}
export type UndoJournalService = ReturnType<typeof createUndoJournalService>;
