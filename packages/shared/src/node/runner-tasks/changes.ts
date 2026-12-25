// The runner's changes and applying them (specs/cloud-runner-sessions.md, "Changes and apply"): the
// diff from the snapshot the runner received to the result it sent back, and `git apply` of that
// diff into the working tree of the project the task was started from. Local only; no connection.
import { RunnerTaskError } from "./errors.js";
import { runnerTaskBranch, runnerTaskResultRef } from "./fetch.js";
import { git, gitCall, repoDriverConfig, type GitRunOptions } from "./git-snapshot.js";
import { recordsPath, type RunnerTaskHost } from "./host.js";
import { patchRecord, withRunnerTaskOperationLock, type RunnerTaskRecord } from "./records.js";

/** The largest patch `diff` returns by default and `apply` writes. */
export const RUNNER_PATCH_MAX_BYTES = 64 * 1024 * 1024;

export interface RunnerTaskChangedFile {
  path: string;
  /** Null for a binary file. */
  added: number | null;
  deleted: number | null;
}

export interface RunnerTaskChanges {
  record: RunnerTaskRecord;
  /** The snapshot commit the runner received. */
  from: string;
  /** The result commit it sent back. */
  to: string;
  files: RunnerTaskChangedFile[];
  /** `git diff --stat`. */
  stat: string;
  /** The patch text, at most `maxBytes`. */
  patch: string;
  truncated: boolean;
}

export interface AppliedRunnerTask {
  record: RunnerTaskRecord;
  files: RunnerTaskChangedFile[];
  stat: string;
  /** False when the runner made no changes (nothing was written). */
  changed: boolean;
}

const DIFF_ARGS = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"] as const;

/** The repository root of `cwd` (`git rev-parse --show-toplevel`), or null outside a repository. */
export async function runnerTaskRepositoryRoot(host: RunnerTaskHost, cwd: string): Promise<string | null> {
  const result = await gitCall(["rev-parse", "--show-toplevel"], { cwd, env: host.env });
  if (result.exitCode !== 0 || result.abnormal) return null;
  return result.stdout.trim() || null;
}

async function commitExists(commit: string, options: GitRunOptions): Promise<boolean> {
  const result = await gitCall(["cat-file", "-e", `${commit}^{commit}`], options);
  return result.exitCode === 0 && !result.abnormal;
}

/** The two commits of the runner's changes, refused when the task was not fetched or they are gone. */
async function changeRange(host: RunnerTaskHost, record: RunnerTaskRecord): Promise<{ from: string; to: string; options: GitRunOptions }> {
  if (!record.fetchedBranch && !record.resultCommit) {
    throw new RunnerTaskError(`${record.id} has not been fetched yet. Fetch it first: orvlet env fetch ${record.id}`);
  }
  if ((await runnerTaskRepositoryRoot(host, record.localRoot)) !== record.localRoot) {
    throw new RunnerTaskError(`${record.localRoot} is no longer the Git repository ${record.id} was started from.`);
  }
  const base = { cwd: record.localRoot, env: host.env };
  const options: GitRunOptions = { ...base, config: await repoDriverConfig(base) };
  let to = record.resultCommit;
  if (!to) {
    // Fetched before the result commit was recorded: the result ref of a snapshot without history.
    const legacy = await gitCall(["rev-parse", "--verify", "-q", `${runnerTaskResultRef(record.id)}^{commit}`], options);
    to = legacy.exitCode === 0 ? legacy.stdout.trim() : "";
    if (!to) throw new RunnerTaskError(`Fetch ${record.id} again to record its result: orvlet env fetch ${record.id}`);
  }
  if (!(await commitExists(record.snapshotCommit, options)) || !(await commitExists(to, options))) {
    throw new RunnerTaskError(`The snapshot or the result of ${record.id} is no longer in ${record.localRoot}. Fetch it again.`);
  }
  return { from: record.snapshotCommit, to, options };
}

function parseNumstat(text: string): RunnerTaskChangedFile[] {
  const files: RunnerTaskChangedFile[] = [];
  for (const entry of text.split("\0")) {
    const match = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/u.exec(entry.replace(/^\n/u, ""));
    if (!match) continue;
    files.push({
      path: match[3]!,
      added: match[1] === "-" ? null : Number(match[1]),
      deleted: match[2] === "-" ? null : Number(match[2]),
    });
  }
  return files;
}

async function summary(from: string, to: string, options: GitRunOptions): Promise<{ files: RunnerTaskChangedFile[]; stat: string }> {
  const files = parseNumstat(await git([...DIFF_ARGS, "--numstat", "-z", from, to], options));
  const stat = files.length > 0 ? (await git([...DIFF_ARGS, "--stat", from, to], options)).trimEnd() : "";
  return { files, stat };
}

/** What the runner changed in the snapshot it received; at most `maxBytes` of patch text. */
export async function diffRunnerTask(
  host: RunnerTaskHost,
  record: RunnerTaskRecord,
  options: { maxBytes?: number } = {},
): Promise<RunnerTaskChanges> {
  const { from, to, options: gitOptions } = await changeRange(host, record);
  const { files, stat } = await summary(from, to, gitOptions);
  if (files.length === 0) return { record, from, to, files, stat, patch: "", truncated: false };
  const maxBytes = options.maxBytes ?? RUNNER_PATCH_MAX_BYTES;
  const result = await gitCall([...DIFF_ARGS, from, to], { ...gitOptions, maxOutputBytes: maxBytes });
  if (result.truncated) {
    const cut = result.stdout.lastIndexOf("\n");
    return { record, from, to, files, stat, patch: cut > 0 ? result.stdout.slice(0, cut + 1) : result.stdout, truncated: true };
  }
  if (result.exitCode !== 0 || result.abnormal) throw new RunnerTaskError(`git diff failed: ${result.stderr.trim()}`);
  return { record, from, to, files, stat, patch: result.stdout, truncated: false };
}

function firstLines(text: string, count = 3): string {
  return text.trim().split("\n").slice(0, count).join(" ").trim() || "Git refused the patch";
}

/**
 * Writes the runner's changes into the working tree of `record.localRoot` (`git apply`, no index):
 * checked first, all or nothing, never staged or committed.
 */
export async function applyRunnerTask(host: RunnerTaskHost, record: RunnerTaskRecord): Promise<AppliedRunnerTask> {
  return withRunnerTaskOperationLock(recordsPath(host), record.id, async () => {
    const { from, to, options } = await changeRange(host, record);
    const { files, stat } = await summary(from, to, options);
    if (files.length === 0) return { record, files, stat, changed: false };
    const patch = await gitCall([...DIFF_ARGS, "--binary", "--full-index", from, to], { ...options, maxOutputBytes: RUNNER_PATCH_MAX_BYTES });
    if (patch.truncated) {
      throw new RunnerTaskError(`The runner's changes are larger than ${RUNNER_PATCH_MAX_BYTES / 1024 / 1024} MiB; nothing was changed. Merge the branch ${runnerTaskBranch(record.id)} yourself.`);
    }
    if (patch.exitCode !== 0 || patch.abnormal) throw new RunnerTaskError(`git diff failed: ${patch.stderr.trim()}`);
    // The bytes Git wrote: a text hunk of a file that is not UTF-8 must reach `git apply` unchanged.
    const input = patch.stdoutBytes;
    const apply = (args: readonly string[]) => gitCall(["apply", "--whitespace=nowarn", ...args, "-"], { ...options, input });
    const check = await apply(["--check"]);
    if (check.exitCode !== 0 || check.abnormal) {
      const reverse = await apply(["--check", "--reverse"]);
      if (reverse.exitCode === 0 && !reverse.abnormal) throw new RunnerTaskError("The runner's changes are already in your files.");
      throw new RunnerTaskError(
        `The runner's changes do not apply to your files: ${firstLines(check.stderr)}. Nothing was changed. Review the branch ${runnerTaskBranch(record.id)} and merge what you need.`,
      );
    }
    const applied = await apply([]);
    if (applied.exitCode !== 0 || applied.abnormal) {
      throw new RunnerTaskError(`git apply failed after its check passed: ${firstLines(applied.stderr)}. Review git status in ${record.localRoot} before trying again.`);
    }
    const saved = await patchRecord(recordsPath(host), record.id, { appliedAt: (host.now?.() ?? new Date()).toISOString() });
    return { record: saved, files, stat, changed: true };
  });
}
