// Submitting a runner task (specs/cloud-runner-sessions.md, "Starting a runner task"): snapshot the
// project, send it to the runner and start `orvlet exec` there, detached from the SSH session.
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findRunnerEnvironment,
  loginShellPath,
  runOnRunner,
  runScriptOnRunner,
  runnerEnvironmentPaths,
  runnerIdentity,
} from "../runner-environments/index.js";
import { RUNNER_TASK_MODE_VALUES } from "../../runner-tasks.js";
import { RunnerTaskError } from "./errors.js";
import { createBundle, snapshotWorkingTree } from "./git-snapshot.js";
import { RUNNER_SCRIPT_TIMEOUT_MS, RUNNER_TRANSFER_TIMEOUT_MS, runnerFailure, sshOptions, type RunnerTaskHost } from "./host.js";
import { composeRunnerPrompt } from "./presentation.js";
import { saveRecord, type RunnerTaskRecord } from "./records.js";
import { buildPrepareScript, buildStartScript, runnerTaskPath, type RunnerTaskMode } from "./scripts.js";

export const RUNNER_TASK_MODES: readonly RunnerTaskMode[] = RUNNER_TASK_MODE_VALUES;

export interface StartRunnerTaskInput {
  /** Runner environment name (Settings > Environments, `orvlet env add`). */
  environment: string;
  /** The identity the caller showed the user; refused when the profile changed since. */
  expectedIdentity?: string;
  /** A folder inside the project's Git repository. */
  cwd: string;
  instruction: string;
  /** The earlier conversation (`.orvlet-handoff/conversation.md`), already redacted. */
  conversation?: string;
  localSessionId?: string;
  mode: RunnerTaskMode;
  /** Send the repository's history (`--with-history`). */
  history: boolean;
  /** Called once the snapshot is recorded, before anything is sent. */
  onSnapshot?: (snapshot: { history: boolean; leftOut: readonly string[] }) => void;
}

export interface StartedRunnerTask {
  record: RunnerTaskRecord;
  leftOut: string[];
}

export async function startRunnerTask(host: RunnerTaskHost, input: StartRunnerTaskInput): Promise<StartedRunnerTask> {
  if (!RUNNER_TASK_MODES.includes(input.mode)) throw new RunnerTaskError(`Unsupported mode ${String(input.mode)}.`, 2);
  const instruction = input.instruction.trim();
  if (!instruction && input.conversation === undefined) {
    throw new RunnerTaskError("A runner task needs an instruction or a conversation.", 2);
  }
  const paths = runnerEnvironmentPaths(host.env);
  const environment = await findRunnerEnvironment(paths.file, input.environment);
  if (input.expectedIdentity !== undefined && runnerIdentity(environment) !== input.expectedIdentity) {
    throw new RunnerTaskError(
      `Runner environment ${environment.name} changed while this dialog was open. Reload it before continuing.`,
    );
  }

  const id = `r-${randomBytes(6).toString("hex")}`;
  const snapshotRef = `refs/orvlet/runner/${id}`;
  const snapshot = await snapshotWorkingTree({
    cwd: input.cwd,
    env: host.env,
    ref: snapshotRef,
    message: `Orvlet runner task ${id} snapshot`,
    history: input.history,
  });
  input.onSnapshot?.({ history: snapshot.history, leftOut: snapshot.leftOut });
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-runner-task-"));
  try {
    const bundleFile = join(scratch, "snapshot.bundle");
    await createBundle({ cwd: snapshot.root, env: host.env, ref: snapshotRef, file: bundleFile });
    const prompt = composeRunnerPrompt({ id, instruction, hasConversation: input.conversation !== undefined });
    const remotePath = runnerTaskPath(environment, id);
    const prepared = await runScriptOnRunner(
      environment,
      buildPrepareScript(environment, id, prompt, input.conversation),
      sshOptions(host, RUNNER_SCRIPT_TIMEOUT_MS),
    );
    if (prepared.exitCode !== 0) throw runnerFailure(environment, prepared, "prepare the runner task");
    const uploaded = await runOnRunner(environment, {
      remoteCommand: `cat > ${loginShellPath(`${remotePath}/snapshot.bundle`)}`,
      input: await readFile(bundleFile),
      ...sshOptions(host, RUNNER_TRANSFER_TIMEOUT_MS),
    });
    if (uploaded.exitCode !== 0) throw runnerFailure(environment, uploaded, "send the snapshot");
    const started = await runScriptOnRunner(environment, buildStartScript(environment, id, input.mode), sshOptions(host, RUNNER_SCRIPT_TIMEOUT_MS));
    if (started.exitCode !== 0) throw runnerFailure(environment, started, "start the runner task");
    const record: RunnerTaskRecord = {
      id,
      environment: environment.name,
      runnerIdentity: runnerIdentity(environment),
      remotePath,
      localRoot: snapshot.root,
      ...(input.localSessionId ? { localSessionId: input.localSessionId } : {}),
      snapshotRef,
      snapshotCommit: snapshot.commit,
      baseCommit: snapshot.baseCommit,
      snapshotHistory: snapshot.history,
      ...(snapshot.leftOut.length > 0 ? { leftOut: snapshot.leftOut } : {}),
      mode: input.mode,
      startedAt: (host.now?.() ?? new Date()).toISOString(),
    };
    await saveRecord(paths.runnerTasks, record);
    return { record, leftOut: snapshot.leftOut };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
