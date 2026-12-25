// Fetching a runner task's work (specs/cloud-runner-sessions.md, "Following and fetching"): the
// result comes back as `refs/orvlet/result/<id>` and the branch `orvlet/runner-<id>`; the user's
// branch, index and files are never changed.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loginShellPath,
  readRunnerEnvironments,
  runOnRunner,
  runScriptOnRunner,
  runnerEnvironmentPaths,
  type RunnerEnvironment,
} from "../runner-environments/index.js";
import { RunnerTaskError } from "./errors.js";
import { readRunnerTask } from "./follow.js";
import { BUNDLE_MAX_BYTES, git, replayResult } from "./git-snapshot.js";
import { RUNNER_TRANSFER_TIMEOUT_MS, recordsPath, runnerFailure, sshOptions, type RunnerTaskHost } from "./host.js";
import { currentEnvironment } from "./presentation.js";
import { updateRecords, withRunnerTaskOperationLock, type RunnerTaskRecord } from "./records.js";
import { buildResultBundleScript, buildResultStageScript } from "./scripts.js";
import { secretNameReason } from "./snapshot-secrets.js";

export interface FetchedRunnerTask {
  record: RunnerTaskRecord;
  branch: string;
  /** Files of the runner's work left out because they may contain secrets. */
  leftOut: string[];
  /** `git diff --stat <base commit> <branch>`. */
  stat: string;
}

export function runnerTaskBranch(id: string): string {
  return `orvlet/runner-${id}`;
}

export function runnerTaskResultRef(id: string): string {
  return `refs/orvlet/result/${id}`;
}

export async function fetchRunnerTask(host: RunnerTaskHost, record: RunnerTaskRecord): Promise<FetchedRunnerTask> {
  return withRunnerTaskOperationLock(recordsPath(host), record.id, () => fetchUnlocked(host, record));
}

async function fetchUnlocked(host: RunnerTaskHost, record: RunnerTaskRecord): Promise<FetchedRunnerTask> {
  const environment = currentEnvironment(record, await readRunnerEnvironments(runnerEnvironmentPaths(host.env).file));
  if (typeof environment === "string") throw new RunnerTaskError(`${record.id}: ${environment}; nothing was fetched.`);
  const { detail } = await readRunnerTask(host, record);
  if (detail?.live?.state === "running") throw new RunnerTaskError(`${record.id} is still running. Fetch it when it has finished.`);
  if (detail?.live?.state === "missing") throw new RunnerTaskError(`${record.id} no longer exists on the runner.`);
  const secretPaths = await bundleOnRunner(host, environment, record);
  const downloaded = await runOnRunner(environment, {
    remoteCommand: `cat ${loginShellPath(`${record.remotePath}/result.bundle`)}`,
    binaryStdout: true,
    stdoutLimitBytes: BUNDLE_MAX_BYTES,
    ...sshOptions(host, RUNNER_TRANSFER_TIMEOUT_MS),
  });
  if (downloaded.exceeded) {
    throw new RunnerTaskError(`The result is larger than ${BUNDLE_MAX_BYTES / 1024 / 1024} MiB; nothing was fetched.`);
  }
  if (downloaded.exitCode !== 0 || !downloaded.stdoutBytes) throw runnerFailure(environment, downloaded, "copy the result back");
  const branch = runnerTaskBranch(record.id);
  const resultRef = runnerTaskResultRef(record.id);
  const history = record.snapshotHistory !== false;
  const options = { cwd: record.localRoot, env: host.env };
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-runner-fetch-"));
  try {
    const bundleFile = join(scratch, "result.bundle");
    await writeFile(bundleFile, downloaded.stdoutBytes);
    // With history the result goes on the branch as it is, refused (before anything else changes)
    // when the branch is not an ancestor of it. The result always lands on its own ref too.
    if (history) await git(["fetch", "-q", bundleFile, `${resultRef}:refs/heads/${branch}`], options);
    await git(["fetch", "-q", bundleFile, `+${resultRef}:${resultRef}`], options);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  const resultCommit = (await git(["rev-parse", "--verify", `${resultRef}^{commit}`], options)).trim();
  const fetchedCommit = history ? undefined : await replayOnBranch(host, record, branch, resultRef);
  const saved = await updateRecords(recordsPath(host), (records) => {
    const current = records.find((candidate) => candidate.id === record.id) ?? record;
    const { appliedAt, ...rest } = current;
    const next: RunnerTaskRecord = {
      ...rest,
      // An earlier apply was of an earlier result.
      ...(appliedAt && current.resultCommit === resultCommit ? { appliedAt } : {}),
      fetchedBranch: branch,
      resultCommit,
      ...(fetchedCommit ? { fetchedCommit } : {}),
    };
    return { records: [...records.filter((candidate) => candidate.id !== record.id), next], result: next };
  });
  const stat = (await git(["diff", "--no-ext-diff", "--no-textconv", "--stat", record.baseCommit, branch], options)).trimEnd();
  return { record: saved, branch, leftOut: secretPaths, stat };
}

/** Records `work/` on the runner (secret files left out by name) and bundles it. Returns the left-out paths. */
async function bundleOnRunner(host: RunnerTaskHost, environment: RunnerEnvironment, record: RunnerTaskRecord): Promise<string[]> {
  const staged = await runScriptOnRunner(environment, buildResultStageScript(environment, record.id), sshOptions(host, RUNNER_TRANSFER_TIMEOUT_MS));
  if (staged.exitCode !== 0) throw runnerFailure(environment, staged, "record the runner's work");
  // The runner's files are checked by name here; their content stays on the runner until fetched.
  const secretPaths = staged.stdout.split("\0").filter((path) => path && secretNameReason(path));
  const bundled = await runScriptOnRunner(
    environment,
    buildResultBundleScript(environment, record.id, secretPaths, record.snapshotCommit),
    sshOptions(host, RUNNER_TRANSFER_TIMEOUT_MS),
  );
  if (bundled.exitCode !== 0) throw runnerFailure(environment, bundled, "bundle the runner's work");
  return secretPaths;
}

/**
 * A result of a snapshot without history, replayed as one commit on the base commit or on the
 * previous fetch (specs/cloud-runner-sessions.md, "Following and fetching"). Refused when the branch
 * changed since that fetch.
 */
async function replayOnBranch(host: RunnerTaskHost, record: RunnerTaskRecord, branch: string, resultRef: string): Promise<string> {
  const options = { cwd: record.localRoot, env: host.env };
  let current: string | undefined;
  try {
    current = (await git(["rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`], options)).trim() || undefined;
  } catch {
    current = undefined;
  }
  if (current && current !== record.fetchedCommit) {
    throw new RunnerTaskError(`The branch ${branch} changed since the last fetch; rename or delete it to fetch again.`);
  }
  const commit = await replayResult({
    ...options,
    result: resultRef,
    baseCommit: record.baseCommit,
    parent: current ?? record.baseCommit,
    leftOut: record.leftOut ?? [],
    message: `Orvlet runner task ${record.id} result`,
  });
  // Compare-and-swap: the branch must still be what was checked above.
  await git(["update-ref", `refs/heads/${branch}`, commit, current ?? ""], options);
  return commit;
}
