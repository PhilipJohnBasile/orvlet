import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import {
  describeConnectionFailure,
  exportLines,
  findRunnerEnvironment,
  hereDocument,
  joinRunnerPath,
  loginShellPath,
  runOnRunner,
  runScriptOnRunner,
  runnerEnvironmentPaths,
  runnerIdentity,
  shFolder,
  shQuote,
  sshArguments,
  SSH_CONNECTION_FAILED_EXIT_CODE,
  type RemoteRunResult,
  type RunnerEnvironment,
} from "@orvlet/shared/node/runner-environments";
import { runnerTrainingRemoteStatusSchema, type RunnerTrainingRemoteStatus } from "@orvlet/shared/train-and-export";

/**
 * The SSH side of runner training jobs (row 1562, specs/runner-training-jobs-row-1562.md): one ssh
 * process per operation through the runner environment the user configured (`orvlet env add`), with
 * OpenSSH's own host-key pinning (`StrictHostKeyChecking=yes`). Every remote path is under
 * `<environment folder>/.orvlet/training-jobs/<id>/`, every value is single-quoted, and nothing here
 * retries.
 */
export const RUNNER_TRAINING_FOLDER = ".orvlet/training-jobs";
export const RUNNER_TRAINING_REMOTE_ID = /^t-[0-9a-f]{12}$/u;
/** Names of files inside a job folder: relative, safe characters only, no `..`. */
export const RUNNER_TRAINING_FILE_NAME = /^[A-Za-z0-9._+@-]+(?:\/[A-Za-z0-9._+@-]+)*$/u;
export const SUPERVISOR_FILE = "program/orvlet_runner_job.py";

const SCRIPT_TIMEOUT_MS = 120_000;
const TRANSFER_TIMEOUT_MS = 60 * 60_000;

export interface RunnerTrainingHost {
  /** The environment ssh runs with (`HOME` locates ~/.ssh and ~/.orvlet/cli). */
  readonly env: NodeJS.ProcessEnv;
  readonly sshProgram?: string;
}

export class RunnerTrainingError extends Error {
  constructor(message: string, readonly kind: "refused" | "connection" | "ambiguous" | "remote" = "remote") {
    super(message);
    this.name = "RunnerTrainingError";
  }
}

function options(host: RunnerTrainingHost, timeoutMs: number) {
  return { env: host.env, timeoutMs, ...(host.sshProgram ? { sshProgram: host.sshProgram } : {}) };
}

function failure(environment: RunnerEnvironment, result: RemoteRunResult, action: string): RunnerTrainingError {
  if (result.exitCode === SSH_CONNECTION_FAILED_EXIT_CODE) {
    return new RunnerTrainingError(`${describeConnectionFailure(result)} Could not ${action} on ${environment.name}.`, "connection");
  }
  if (result.timedOut) return new RunnerTrainingError(`The runner did not answer in time; could not ${action} on ${environment.name}.`, "ambiguous");
  const detail = result.stderr.trim().split("\n").slice(-4).join(" ").slice(0, 400);
  return new RunnerTrainingError(`${detail ? `${detail} ` : ""}Could not ${action} on ${environment.name}.`, "remote");
}

/** The configured environment, refused when its identity differs from the one the user approved. */
export async function resolveRunnerEnvironment(host: RunnerTrainingHost, name: string, expectedIdentity?: string): Promise<RunnerEnvironment> {
  let environment: RunnerEnvironment;
  try {
    environment = await findRunnerEnvironment(runnerEnvironmentPaths(host.env).file, name);
  } catch (error) {
    throw new RunnerTrainingError(error instanceof Error ? error.message : String(error), "refused");
  }
  const identity = runnerIdentity(environment);
  if (expectedIdentity !== undefined && identity !== expectedIdentity) {
    throw new RunnerTrainingError(`Runner environment ${environment.name} now names ${identity}, not ${expectedIdentity}; nothing was sent.`, "refused");
  }
  return environment;
}

export function runnerPython(environment: RunnerEnvironment): string {
  return environment.env?.ORVLET_TRAIN_PYTHON?.trim() || "python3";
}

export function remoteJobPath(environment: RunnerEnvironment, remoteId: string): string {
  if (!RUNNER_TRAINING_REMOTE_ID.test(remoteId)) throw new RunnerTrainingError(`Invalid runner job id ${remoteId}.`, "refused");
  return joinRunnerPath(environment.directory, RUNNER_TRAINING_FOLDER, remoteId);
}

function supervisorCommand(environment: RunnerEnvironment, remoteId: string, command: string): string {
  const folder = shFolder(remoteJobPath(environment, remoteId));
  return [
    ...exportLines(environment.env),
    `${shQuote(runnerPython(environment))} ${folder}/${SUPERVISOR_FILE} ${command} ${folder}`,
    "",
  ].join("\n");
}

/** Creates the job folder with `job.json` and `inputs.json`. Refuses a folder that already exists. */
export async function prepareRemoteJob(
  host: RunnerTrainingHost,
  environment: RunnerEnvironment,
  remoteId: string,
  jobFile: unknown,
  inputsFile: unknown,
): Promise<void> {
  const folder = shFolder(remoteJobPath(environment, remoteId));
  const job = hereDocument(`${JSON.stringify(jobFile, null, 2)}\n`);
  const inputs = hereDocument(`${JSON.stringify(inputsFile, null, 2)}\n`);
  const script = [
    "set -e",
    `F=${folder}`,
    'if [ -e "$F" ]; then echo exists; exit 3; fi',
    'mkdir -p "$F/inputs" "$F/program" "$F/outputs"',
    'chmod 700 "$F"',
    `cat > "$F/job.json" ${job.start}`,
    job.body.trimEnd(),
    `cat > "$F/inputs.json" ${inputs.start}`,
    inputs.body.trimEnd(),
    "echo prepared",
    "",
  ].join("\n");
  const result = await runScriptOnRunner(environment, script, options(host, SCRIPT_TIMEOUT_MS));
  if (result.exitCode === 3) throw new RunnerTrainingError(`The runner already has a job folder ${remoteId}; nothing was sent.`, "refused");
  if (result.exitCode !== 0 || !result.stdout.includes("prepared")) throw failure(environment, result, "prepare the training job");
}

/**
 * Streams one approved local file into the job folder while hashing the bytes sent. The file is
 * written under a `.partial` name and renamed only when the bytes sent carry the approved digest.
 */
export async function uploadRemoteFile(
  host: RunnerTrainingHost,
  environment: RunnerEnvironment,
  remoteId: string,
  localPath: string,
  remoteName: string,
  expected: { readonly sha256: string; readonly bytes: number },
  signal?: AbortSignal,
): Promise<void> {
  if (!RUNNER_TRAINING_FILE_NAME.test(remoteName) || remoteName.split("/").includes("..")) {
    throw new RunnerTrainingError(`Unsafe runner file name ${remoteName}.`, "refused");
  }
  const target = `${remoteJobPath(environment, remoteId)}/${remoteName}`;
  const partial = loginShellPath(`${target}.partial`);
  const final = loginShellPath(target);
  const parent = loginShellPath(dirname(target));
  if (!constants.O_NOFOLLOW) throw new RunnerTrainingError("The filesystem cannot safely reject symbolic links.", "refused");
  const handle = await open(localPath, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
    throw new RunnerTrainingError(`The approved file ${remoteName} could not be opened; nothing more was sent.`, "refused");
  });
  const before = await handle.stat();
  if (!before.isFile() || before.size !== expected.bytes) {
    await handle.close();
    throw new RunnerTrainingError(`The approved file ${remoteName} changed after it was reviewed; nothing more was sent.`, "refused");
  }
  const remoteCommand = `mkdir -p ${parent} && cat > ${partial}`;
  const child = spawn(host.sshProgram ?? "ssh", [...sshArguments(environment), remoteCommand], { stdio: ["pipe", "ignore", "pipe"], env: host.env });
  const hash = createHash("sha256");
  let sent = 0;
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString("utf8")}`.slice(-4000);
  });
  const stream = handle.createReadStream({ autoClose: false });
  const abort = () => {
    stream.destroy();
    child.kill("SIGTERM");
  };
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, TRANSFER_TIMEOUT_MS);
  stream.on("data", (chunk) => {
    const buffer = chunk as Buffer;
    hash.update(buffer);
    sent += buffer.length;
  });
  stream.pipe(child.stdin);
  child.stdin.on("error", () => undefined);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", (error) => reject(new RunnerTrainingError(`Could not start ssh: ${error.message}`, "connection")));
    child.on("close", (exit) => resolve(exit));
  }).finally(async () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    await handle.close();
  });
  if (signal?.aborted) throw new RunnerTrainingError(`The upload of ${remoteName} was stopped.`, "refused");
  if (code !== 0) {
    const kind = code === SSH_CONNECTION_FAILED_EXIT_CODE ? "connection" : "remote";
    throw new RunnerTrainingError(`${stderr.trim().split("\n").slice(-2).join(" ")} Could not send ${remoteName} to ${environment.name}.`.trim(), kind);
  }
  if (sent !== expected.bytes || hash.digest("hex") !== expected.sha256) {
    await runOnRunner(environment, { remoteCommand: `rm -f ${partial}`, ...options(host, SCRIPT_TIMEOUT_MS) });
    throw new RunnerTrainingError(`The bytes sent for ${remoteName} do not match the approved digest; the partial copy was removed.`, "refused");
  }
  const renamed = await runOnRunner(environment, { remoteCommand: `mv ${partial} ${final}`, ...options(host, SCRIPT_TIMEOUT_MS) });
  if (renamed.exitCode !== 0) throw failure(environment, renamed, `finish sending ${remoteName}`);
}

/** Asks the runner's supervisor to hash every uploaded input against `inputs.json`. */
export async function verifyRemoteInputs(host: RunnerTrainingHost, environment: RunnerEnvironment, remoteId: string): Promise<{ ok: boolean; problems: Array<{ name: string; problem: string }> }> {
  const result = await runScriptOnRunner(environment, supervisorCommand(environment, remoteId, "verify"), options(host, TRANSFER_TIMEOUT_MS));
  if (result.exitCode !== 0) throw failure(environment, result, "verify the uploaded files");
  try {
    const parsed = JSON.parse(result.stdout.trim().split("\n").pop() ?? "") as { ok?: unknown; problems?: unknown };
    return { ok: parsed.ok === true, problems: Array.isArray(parsed.problems) ? (parsed.problems as Array<{ name: string; problem: string }>) : [] };
  } catch {
    throw new RunnerTrainingError("The runner's verification answer was not understood.", "remote");
  }
}

/**
 * Starts the supervisor once. `already-started` means the job folder was started before (a duplicate
 * request): nothing new runs. A lost answer is `ambiguous`; the caller reconciles from the status.
 */
export async function startRemoteJob(host: RunnerTrainingHost, environment: RunnerEnvironment, remoteId: string): Promise<"started" | "already-started"> {
  const result = await runScriptOnRunner(environment, supervisorCommand(environment, remoteId, "start"), options(host, SCRIPT_TIMEOUT_MS));
  const out = result.stdout.trim();
  if (result.exitCode === 0 && out.startsWith("started")) return "started";
  if (result.exitCode === 3 && out.includes("already-started")) return "already-started";
  if (result.exitCode === 4) throw new RunnerTrainingError("The runner started the job but did not confirm it in time.", "ambiguous");
  if (result.exitCode === SSH_CONNECTION_FAILED_EXIT_CODE || result.timedOut || result.exitCode === null) {
    throw new RunnerTrainingError(`The start request's answer was lost (${result.timedOut ? "timeout" : "connection"}); the job will be reconciled from the runner.`, "ambiguous");
  }
  throw failure(environment, result, "start the training job");
}

export async function readRemoteStatus(host: RunnerTrainingHost, environment: RunnerEnvironment, remoteId: string): Promise<RunnerTrainingRemoteStatus> {
  // When the folder or the supervisor is gone there is nothing to run; report that from sh directly.
  const folder = shFolder(remoteJobPath(environment, remoteId));
  const script = [
    `if [ ! -d ${folder} ]; then echo '{"state":"missing"}'; exit 0; fi`,
    `if [ ! -f ${folder}/${SUPERVISOR_FILE} ]; then echo '{"state":"prepared"}'; exit 0; fi`,
    supervisorCommand(environment, remoteId, "status"),
  ].join("\n");
  const result = await runScriptOnRunner(environment, script, options(host, SCRIPT_TIMEOUT_MS));
  if (result.exitCode !== 0) throw failure(environment, result, "read the training job's status");
  const line = result.stdout.trim().split("\n").pop() ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new RunnerTrainingError("The runner's status answer was not JSON.", "remote");
  }
  const status = runnerTrainingRemoteStatusSchema.safeParse(parsed);
  if (!status.success) throw new RunnerTrainingError("The runner's status answer did not match the expected shape.", "remote");
  return status.data;
}

export async function cancelRemoteJob(host: RunnerTrainingHost, environment: RunnerEnvironment, remoteId: string): Promise<"cancel-requested" | "not-running"> {
  const result = await runScriptOnRunner(environment, supervisorCommand(environment, remoteId, "cancel"), options(host, SCRIPT_TIMEOUT_MS));
  if (result.exitCode !== 0) throw failure(environment, result, "cancel the training job");
  return result.stdout.includes("cancel-requested") ? "cancel-requested" : "not-running";
}

export async function removeRemoteJob(host: RunnerTrainingHost, environment: RunnerEnvironment, remoteId: string): Promise<void> {
  const result = await runScriptOnRunner(environment, supervisorCommand(environment, remoteId, "remove"), options(host, SCRIPT_TIMEOUT_MS));
  if (result.exitCode === 3) throw new RunnerTrainingError("The job is still running on the runner; cancel it first.", "refused");
  if (result.exitCode !== 0) throw failure(environment, result, "remove the job folder");
}

/** The supervisor's output manifest (`manifest.json`), exactly as written on the runner. */
export async function readRemoteManifest(host: RunnerTrainingHost, environment: RunnerEnvironment, remoteId: string): Promise<{ bytes: Buffer; sha256: string }> {
  const result = await runOnRunner(environment, {
    remoteCommand: `cat ${loginShellPath(`${remoteJobPath(environment, remoteId)}/manifest.json`)}`,
    binaryStdout: true,
    stdoutLimitBytes: 4 * 1024 * 1024,
    ...options(host, SCRIPT_TIMEOUT_MS),
  });
  if (result.exceeded) throw new RunnerTrainingError("The runner's output manifest is too large.", "refused");
  if (result.exitCode !== 0 || !result.stdoutBytes) throw failure(environment, result, "read the output manifest");
  return { bytes: result.stdoutBytes, sha256: createHash("sha256").update(result.stdoutBytes).digest("hex") };
}

/**
 * Streams one output file into `localPath` (a new file) and returns its SHA-256 and size. Stops when
 * more than `maxBytes` arrive. The caller compares the digest with the manifest before keeping it.
 */
export async function downloadRemoteFile(
  host: RunnerTrainingHost,
  environment: RunnerEnvironment,
  remoteId: string,
  remoteName: string,
  localPath: string,
  maxBytes: number,
): Promise<{ sha256: string; bytes: number }> {
  if (!RUNNER_TRAINING_FILE_NAME.test(remoteName) || remoteName.split("/").includes("..")) {
    throw new RunnerTrainingError(`Unsafe output file name ${remoteName}.`, "refused");
  }
  const remote = loginShellPath(`${remoteJobPath(environment, remoteId)}/outputs/${remoteName}`);
  const partial = `${localPath}.partial`;
  const file = await open(partial, "wx", 0o600);
  const hash = createHash("sha256");
  let received = 0;
  let exceeded = false;
  let writing: Promise<unknown> = Promise.resolve();
  const child = spawn(host.sshProgram ?? "ssh", [...sshArguments(environment), `cat ${remote}`], { stdio: ["ignore", "pipe", "pipe"], env: host.env });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString("utf8")}`.slice(-4000);
  });
  const timer = setTimeout(() => child.kill("SIGTERM"), TRANSFER_TIMEOUT_MS);
  child.stdout.on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (received > maxBytes) {
      if (!exceeded) {
        exceeded = true;
        child.kill("SIGTERM");
      }
      return;
    }
    hash.update(chunk);
    const copy = Buffer.from(chunk);
    writing = writing.then(() => file.write(copy));
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", (error) => reject(new RunnerTrainingError(`Could not start ssh: ${error.message}`, "connection")));
    child.on("close", (exit) => resolve(exit));
  }).finally(() => clearTimeout(timer));
  await writing;
  await file.close();
  if (exceeded || code !== 0) {
    await rm(partial, { force: true });
    if (exceeded) throw new RunnerTrainingError(`${remoteName} is larger than the ${maxBytes}-byte import limit; nothing was kept.`, "refused");
    throw new RunnerTrainingError(`${stderr.trim().split("\n").slice(-2).join(" ")} Could not fetch ${remoteName} from ${environment.name}.`.trim(), code === SSH_CONNECTION_FAILED_EXIT_CODE ? "connection" : "remote");
  }
  await rename(partial, localPath);
  return { sha256: hash.digest("hex"), bytes: Math.min(received, maxBytes) };
}

/** SHA-256 of one file that already exists on the runner (`/…` or `~/…`; used for declared teacher weights). */
export async function hashRunnerFile(host: RunnerTrainingHost, environment: RunnerEnvironment, absolutePath: string): Promise<{ sha256: string; bytes: number }> {
  if (!/^(?:\/|~\/)[A-Za-z0-9._/+@-]+$/u.test(absolutePath) || absolutePath.split("/").includes("..")) {
    throw new RunnerTrainingError("Use an absolute runner path with letters, digits, '.', '_', '-', '/', '+' or '@'.", "refused");
  }
  const program = [
    "import hashlib,os,sys",
    "p=os.path.expanduser(sys.argv[1])",
    "h=hashlib.sha256()",
    "f=open(p,'rb')",
    "[h.update(b) for b in iter(lambda: f.read(1<<20), b'')]",
    "print(h.hexdigest(), os.path.getsize(p))",
  ].join("\n");
  const script = [...exportLines(environment.env), `${shQuote(runnerPython(environment))} -c ${shQuote(program)} ${shQuote(absolutePath)}`, ""].join("\n");
  const result = await runScriptOnRunner(environment, script, options(host, TRANSFER_TIMEOUT_MS));
  if (result.exitCode !== 0) throw failure(environment, result, `hash ${absolutePath}`);
  const match = /^([0-9a-f]{64}) (\d+)$/u.exec(result.stdout.trim());
  if (!match) throw new RunnerTrainingError("The runner's hash answer was not understood.", "remote");
  return { sha256: match[1]!, bytes: Number(match[2]) };
}

/** Streams `localPath` (local) into memory-free hashing; used to bind a staged copy before upload. */
export async function sha256OfLocalFile(localPath: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(localPath)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { sha256: hash.digest("hex"), bytes };
}
