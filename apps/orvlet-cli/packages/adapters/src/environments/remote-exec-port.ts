// RemoteExecPort over the system ssh (specs/remote-exec-environments.md).

import { randomBytes } from "node:crypto";
import {
  REMOTE_EXEC_MAX_STREAM_BYTES,
  type RemoteExecEnvironmentSummary,
  type RemoteExecPort,
  type RemoteExecRunResult,
} from "@orvlet/contracts";
import {
  REMOTE_TIMEOUT_EXIT_CODE,
  REMOTE_TIMEOUT_MARKER,
  buildExecScript,
  buildStopScript,
  findRunnerEnvironment,
  readRunnerEnvironments,
  runScriptOnRunner,
  runnerEnvironmentPaths,
  shFolder,
  sshArguments,
  type RemoteRunResult,
  type RunnerEnvironment,
} from "@orvlet/shared/node/runner-environments";

/** Extra time the local ssh gets after the runner's own watchdog, before it is stopped locally. */
const LOCAL_TIMEOUT_GRACE_MS = 10_000;

export interface RemoteCommandResult extends RemoteRunResult {
  /** The runner's watchdog or the local fallback stopped the command. */
  commandTimedOut: boolean;
}

/**
 * Runs `command` in the environment's folder. The runner stops it after `timeoutMs`; cancelling
 * stops it on the runner through a second connection, then ends the local ssh.
 */
export async function runRemoteCommand(
  environment: RunnerEnvironment,
  command: string,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    maxBytes?: number;
    env?: NodeJS.ProcessEnv;
    sshProgram?: string;
    /** The runner-side token of this run (tests); random by default. */
    token?: string;
    onStdout?: (chunk: Buffer) => void;
    onStderr?: (chunk: Buffer) => void;
  } = {},
): Promise<RemoteCommandResult> {
  // Cancelled before it started: nothing is launched, not even a connection.
  if (options.signal?.aborted) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      cancelled: true,
      durationMs: 0,
      droppedStdoutBytes: 0,
      droppedStderrBytes: 0,
      commandTimedOut: false,
    };
  }
  const token = options.token ?? randomBytes(8).toString("hex");
  const local = new AbortController();
  const stopOnRunner = async () => {
    await runScriptOnRunner(environment, buildStopScript(token), {
      timeoutMs: 15_000,
      ...(options.env ? { env: options.env } : {}),
      ...(options.sshProgram ? { sshProgram: options.sshProgram } : {}),
    }).catch(() => undefined);
    local.abort();
  };
  // The runner may end the command (exit 130) before the local ssh is stopped.
  let cancelRequested = false;
  const onAbort = () => {
    cancelRequested = true;
    void stopOnRunner();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await runScriptOnRunner(
      environment,
      buildExecScript(environment, command, {
        token,
        ...(options.timeoutMs ? { timeoutSeconds: options.timeoutMs / 1000 } : {}),
      }),
      {
        signal: local.signal,
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs + LOCAL_TIMEOUT_GRACE_MS } : {}),
        ...(options.maxBytes ? { maxBytes: options.maxBytes } : {}),
        ...(options.env ? { env: options.env } : {}),
        ...(options.sshProgram ? { sshProgram: options.sshProgram } : {}),
        ...(options.onStdout ? { onStdout: options.onStdout } : {}),
        ...(options.onStderr ? { onStderr: options.onStderr } : {}),
      },
    );
    if (result.timedOut) await stopOnRunner();
    const commandTimedOut =
      result.timedOut || (result.exitCode === REMOTE_TIMEOUT_EXIT_CODE && result.stderr.includes(REMOTE_TIMEOUT_MARKER));
    return { ...result, cancelled: result.cancelled || cancelRequested, commandTimedOut };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }
}

function summarize(environment: RunnerEnvironment): RemoteExecEnvironmentSummary {
  return {
    name: environment.name,
    host: environment.host,
    directory: environment.directory,
    ...(environment.description ? { description: environment.description } : {}),
  };
}

function withDroppedNote(text: string, dropped: number, stream: string): string {
  return dropped > 0 ? `[${dropped} earlier bytes of ${stream} not kept]\n${text}` : text;
}

/**
 * The port for one agent process: the environment list is read once when the agent starts (the
 * tool description names them); every run reads the file again, so a changed host is used and a
 * removed environment is refused.
 */
export async function createNodeRemoteExecPort(options: {
  env?: NodeJS.ProcessEnv;
  sshProgram?: string;
} = {}): Promise<RemoteExecPort | undefined> {
  const env = options.env ?? process.env;
  const paths = runnerEnvironmentPaths(env);
  let environments: RunnerEnvironment[];
  try {
    environments = await readRunnerEnvironments(paths.file);
  } catch {
    // An invalid file registers no tool; `orvlet env list` reports why.
    return undefined;
  }
  if (environments.length === 0) return undefined;
  const summaries = environments.map(summarize);
  // Remote code mode (specs/remote-code-mode.md): only runners the user opted in with codeMode.
  const codeMode = environments.filter((environment) => environment.codeMode === true);
  const codeModeSummaries = codeMode.map(summarize);
  return {
    environments: () => summaries,
    codeModeEnvironments: () => codeModeSummaries,
    codeModeLaunch: (name) => {
      const environment = codeMode.find((candidate) => candidate.name === name);
      if (!environment) throw new Error(`${name} is not a code-mode runner.`);
      return {
        command: options.sshProgram ?? "ssh",
        args: sshArguments(environment),
        // ssh needs the user's own PATH, HOME and agent socket; nothing else is passed.
        env: Object.fromEntries(
          ["PATH", "HOME", "USER", "LOGNAME", "SSH_AUTH_SOCK", "TMPDIR", "LANG"].flatMap((key) => (env[key] ? [[key, env[key]!]] : [])),
        ),
        remotePrefix: `cd ${shFolder(environment.directory)} && exec ${environment.nodeCommand ?? "node"}`,
        host: environment.host,
      };
    },
    run: async (input): Promise<RemoteExecRunResult> => {
      const environment = await findRunnerEnvironment(paths.file, input.environment);
      const result = await runRemoteCommand(environment, input.command, {
        timeoutMs: input.timeoutMs,
        maxBytes: REMOTE_EXEC_MAX_STREAM_BYTES,
        env,
        ...(input.signal ? { signal: input.signal } : {}),
        ...(options.sshProgram ? { sshProgram: options.sshProgram } : {}),
      });
      return {
        exitCode: result.commandTimedOut || result.cancelled ? null : result.exitCode,
        stdout: withDroppedNote(result.stdout, result.droppedStdoutBytes, "stdout"),
        stderr: withDroppedNote(result.stderr, result.droppedStderrBytes, "stderr"),
        timedOut: result.commandTimedOut,
        durationMs: result.durationMs,
      };
    },
  };
}
