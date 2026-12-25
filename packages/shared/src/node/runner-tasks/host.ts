// What every runner-task operation runs with (specs/cloud-runner-sessions.md): the caller's
// environment (`HOME` locates ~/.orvlet/cli; ssh and Git run with it) and the ssh program.
import {
  describeConnectionFailure,
  runnerEnvironmentPaths,
  SSH_CONNECTION_FAILED_EXIT_CODE,
  type RemoteRunResult,
  type RunnerEnvironment,
} from "../runner-environments/index.js";
import { RunnerTaskError } from "./errors.js";

export interface RunnerTaskHost {
  env: NodeJS.ProcessEnv;
  sshProgram?: string;
  now?: () => Date;
}

/** Every runner-task connection has a timeout; transfers get longer than scripts. */
export const RUNNER_SCRIPT_TIMEOUT_MS = 120_000;
export const RUNNER_TRANSFER_TIMEOUT_MS = 30 * 60_000;

const ERROR_OUTPUT_LIMIT_CHARS = 8 * 1024;

export function recordsPath(host: RunnerTaskHost): string {
  return runnerEnvironmentPaths(host.env).runnerTasks;
}

export function sshOptions(host: RunnerTaskHost, timeoutMs: number): { env: NodeJS.ProcessEnv; timeoutMs: number; sshProgram?: string } {
  return { env: host.env, timeoutMs, ...(host.sshProgram ? { sshProgram: host.sshProgram } : {}) };
}

/** A failed runner connection or script: the runner's own words, then what could not be done. */
export function runnerFailure(
  environment: Pick<RunnerEnvironment, "name">,
  result: RemoteRunResult,
  action: string,
): RunnerTaskError {
  const detail =
    result.exitCode === SSH_CONNECTION_FAILED_EXIT_CODE
      ? describeConnectionFailure(result)
      : result.stderr.trim().slice(-ERROR_OUTPUT_LIMIT_CHARS);
  const exitCode = result.exitCode !== null && result.exitCode !== 0 ? result.exitCode : 1;
  return new RunnerTaskError(`${detail ? `${detail}\n` : ""}Could not ${action} on ${environment.name}.`, exitCode);
}
