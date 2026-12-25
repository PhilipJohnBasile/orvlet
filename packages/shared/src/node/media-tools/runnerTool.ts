// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Media tool jobs on a runner the user owns (specs/media-tool-routes.md, "Runner tool routes"): the
// job folder `<dir>/.orvlet/media-jobs/<m-id>/` is prepared and its inputs uploaded over SSH, the
// tool starts detached from the SSH session, and every later call (status, cancel, fetch) is one
// SSH connection that re-checks the runner's identity. Nothing is retried here.
import { createHash, randomBytes } from "node:crypto";
import {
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
  type RunnerEnvironment,
} from "../runner-environments/index.js";
import { runnerFailure, type RunnerTaskHost } from "../runner-tasks/host.js";
import {
  MEDIA_TOOL_CONTRACT,
  MEDIA_TOOL_MAX_OUTPUTS,
  MEDIA_TOOL_MAX_REPORT_BYTES,
  RUNNER_MEDIA_JOB_ID_PATTERN,
  type MediaToolRequest,
  type RunnerToolRouteConfig,
} from "../../media-tool-routes.js";
import { MediaToolError, checkToolOutputs, inputFileName, parseToolReport } from "./outputs.js";

export const RUNNER_MEDIA_JOBS_FOLDER = ".orvlet/media-jobs";
const SCRIPT_TIMEOUT_MS = 60_000;
const TRANSFER_TIMEOUT_MS = 30 * 60_000;
const CANCEL_WAIT_SECONDS = 10;

/** The environment changed since the route was declared (or the job was started): nothing is sent. */
export class RunnerIdentityChangedError extends MediaToolError {
  constructor(message: string) {
    super(message);
    this.name = "RunnerIdentityChangedError";
  }
}

export interface RunnerMediaJobRef {
  id: string;
  identity: string;
}

/** `ssh://…#m-…`: the provider job id of a runner media job, carrying the runner it belongs to. */
export function formatRunnerJobRef(ref: RunnerMediaJobRef): string {
  return `${ref.identity}#${ref.id}`;
}

export function parseRunnerJobRef(value: string): RunnerMediaJobRef {
  const at = value.lastIndexOf("#");
  const id = value.slice(at + 1);
  if (at <= 0 || !RUNNER_MEDIA_JOB_ID_PATTERN.test(id)) throw new MediaToolError(`${value.slice(0, 80)} is not a runner media job.`);
  return { identity: value.slice(0, at), id };
}

/** The environment of a route, refused when its identity differs from what the route (or job) recorded. */
export async function resolveRunnerEnvironment(host: RunnerTaskHost, route: RunnerToolRouteConfig, recordedIdentity?: string): Promise<RunnerEnvironment> {
  const environment = await findRunnerEnvironment(runnerEnvironmentPaths(host.env).file, route.environment);
  const identity = runnerIdentity(environment);
  if (identity !== route.expectedIdentity) {
    throw new RunnerIdentityChangedError(
      `Runner environment ${route.environment} is now ${identity}, but the route ${route.id} was declared for ${route.expectedIdentity}. Nothing was sent; check the environment and update the route file.`,
    );
  }
  if (recordedIdentity !== undefined && recordedIdentity !== identity) {
    throw new RunnerIdentityChangedError(`This job ran on ${recordedIdentity}; runner environment ${route.environment} is now ${identity}. It is not followed on another machine.`);
  }
  return environment;
}

function jobPath(environment: RunnerEnvironment, id: string): string {
  return joinRunnerPath(environment.directory, RUNNER_MEDIA_JOBS_FOLDER, id);
}

const ssh = (host: RunnerTaskHost, timeoutMs: number) => ({ env: host.env, timeoutMs, ...(host.sshProgram ? { sshProgram: host.sshProgram } : {}) });

/** Prepares the folder, uploads the inputs and starts the tool. Throws before the start when anything fails. */
export async function startRunnerMediaJob(
  host: RunnerTaskHost,
  route: RunnerToolRouteConfig,
  request: Omit<MediaToolRequest, "contract" | "inputs" | "jobId">,
  inputs: readonly { name: string; bytes: Uint8Array }[],
  options: { signal?: AbortSignal; onPrepared?: (ref: RunnerMediaJobRef) => void } = {},
): Promise<RunnerMediaJobRef & { remotePath: string }> {
  const environment = await resolveRunnerEnvironment(host, route);
  const id = `m-${randomBytes(6).toString("hex")}`;
  const identity = runnerIdentity(environment);
  const remotePath = jobPath(environment, id);
  const folder = shFolder(remotePath);
  const inputNames = inputs.map((asset, index) => `inputs/${inputFileName(index, asset.name)}`);
  const body: MediaToolRequest = { contract: MEDIA_TOOL_CONTRACT, jobId: id, ...request, inputs: inputNames };
  const document = hereDocument(`${JSON.stringify(body, null, 2)}\n`);
  const prepared = await runScriptOnRunner(
    environment,
    ["set -e", "umask 077", `mkdir -p ${folder}/inputs ${folder}/out`, `cat > ${folder}/request.json ${document.start}`, document.body.trimEnd(), "printf 'prepared\\n'", ""].join("\n"),
    { ...ssh(host, SCRIPT_TIMEOUT_MS), ...(options.signal ? { signal: options.signal } : {}) },
  );
  if (prepared.exitCode !== 0) throw runnerFailure(environment, prepared, "prepare the media job");
  options.onPrepared?.({ id, identity });
  for (const [index, asset] of inputs.entries()) {
    const uploaded = await runOnRunner(environment, {
      remoteCommand: `cat > ${loginShellPath(`${remotePath}/${inputNames[index]}`)}`,
      input: Buffer.from(asset.bytes),
      ...ssh(host, TRANSFER_TIMEOUT_MS),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (uploaded.exitCode !== 0) throw runnerFailure(environment, uploaded, `send ${asset.name}`);
  }
  const command = route.command.map((part) => shQuote(part)).join(" ");
  const limit = route.timeoutMinutes * 60;
  const run = [
    `if command -v timeout >/dev/null 2>&1; then timeout -k 10 ${limit} ${command} "$1"; else ${command} "$1"; fi > "$1/stdout.log" 2> "$1/stderr.log"`,
    'echo $? > "$1/exit-code.partial"',
    'mv "$1/exit-code.partial" "$1/exit-code"',
  ].join("; ");
  const started = await runScriptOnRunner(
    environment,
    [
      "set -e",
      `cd ${folder}`,
      'T="$(pwd)"',
      ...exportLines(route.env),
      'date +%s > "$T/started-at"',
      // Its own session when setsid exists, so cancel can stop the tool and all its children.
      `if command -v setsid >/dev/null 2>&1; then nohup setsid sh -c ${shQuote(run)} sh "$T" </dev/null >/dev/null 2>&1 & else nohup sh -c ${shQuote(run)} sh "$T" </dev/null >/dev/null 2>&1 & fi`,
      'echo $! > "$T/pid"',
      "printf 'started\\n'",
      "",
    ].join("\n"),
    ssh(host, SCRIPT_TIMEOUT_MS),
  );
  if (started.exitCode !== 0 || !started.stdout.includes("started")) throw runnerFailure(environment, started, "start the media tool");
  return { id, identity, remotePath };
}

export type RunnerMediaJobStatus =
  | { state: "running" }
  | { state: "succeeded"; outputs: { name: string; bytes: number; sha256: string; mime: string }[]; report?: Record<string, unknown> }
  | { state: "failed"; message: string; report?: Record<string, unknown> }
  | { state: "canceled" }
  | { state: "missing" };

const MARK = { files: "---orvlet-files---", report: "---orvlet-report---", stderr: "---orvlet-stderr---" } as const;

function statusScript(environment: RunnerEnvironment, id: string): string {
  const folder = shFolder(jobPath(environment, id));
  return [
    `T=${folder}`,
    'if [ ! -d "$T" ]; then echo "state missing"; exit 0; fi',
    'if [ -f "$T/cancelled" ]; then echo "state cancelled"',
    'elif [ -f "$T/exit-code" ]; then echo "state finished $(cat "$T/exit-code")"',
    'elif [ -f "$T/pid" ] && kill -0 "$(cat "$T/pid")" 2>/dev/null; then echo "state running"; exit 0',
    'else echo "state stopped"; fi',
    `echo ${MARK.files}`,
    'if command -v sha256sum >/dev/null 2>&1; then H="sha256sum"; else H="shasum -a 256"; fi',
    'for F in "$T"/out/* "$T"/out/.[!.]*; do [ -e "$F" ] || continue; N="$(basename "$F")"',
    '  if [ -f "$F" ] && [ ! -L "$F" ]; then echo "file $(wc -c < "$F" | tr -d " ") $($H "$F" | cut -d" " -f1) $N"; else echo "other 0 - $N"; fi',
    "done",
    `echo ${MARK.report}`,
    `[ -f "$T/report.json" ] && head -c ${MEDIA_TOOL_MAX_REPORT_BYTES} "$T/report.json"`,
    `echo; echo ${MARK.stderr}`,
    '[ -f "$T/stderr.log" ] && tail -n 12 "$T/stderr.log"',
    "exit 0",
    "",
  ].join("\n");
}

export function parseRunnerStatus(stdout: string, modality: MediaToolRequest["modality"], maxCount: number): RunnerMediaJobStatus {
  const state = /^state (\S+)(?: (\S+))?/mu.exec(stdout);
  if (!state) throw new MediaToolError("The runner answered without a job state.");
  const kind = state[1];
  if (kind === "missing") return { state: "missing" };
  if (kind === "running") return { state: "running" };
  if (kind === "cancelled") return { state: "canceled" };
  const after = (marker: string, next?: string) => {
    const start = stdout.indexOf(marker);
    if (start < 0) return "";
    const end = next ? stdout.indexOf(next, start) : -1;
    return stdout.slice(start + marker.length, end < 0 ? undefined : end).trim();
  };
  const report = parseToolReport(after(MARK.report, MARK.stderr));
  const stderr = after(MARK.stderr);
  const reportError = typeof report?.error === "string" ? report.error : undefined;
  if (kind === "stopped") {
    return { state: "failed", message: "The tool stopped on the runner without finishing (the runner may have restarted or the process was killed).", ...(report ? { report } : {}) };
  }
  const code = Number(state[2]);
  if (code !== 0) {
    const detail = reportError ?? stderr.split("\n").slice(-4).join(" ").slice(0, 600);
    const timedOut = code === 124 || code === 137;
    return { state: "failed", message: `${timedOut ? "The tool reached its time limit on the runner" : `The tool failed on the runner (exit ${code})`}${detail ? `: ${detail}` : "."}`, ...(report ? { report } : {}) };
  }
  const entries: { name: string; bytes: number; sha256: string }[] = [];
  for (const line of after(MARK.files, MARK.report).split("\n").filter(Boolean)) {
    const match = /^(file|other) (\d+) (\S+) (.+)$/u.exec(line);
    if (!match) throw new MediaToolError("The runner listed its outputs in an unexpected form.");
    if (match[1] === "other") throw new MediaToolError(`The tool left ${match[4]} in out/, which is not a regular file.`);
    if (!/^[0-9a-f]{64}$/u.test(match[3]!)) throw new MediaToolError("The runner listed an output without a SHA-256.");
    entries.push({ name: match[4]!, bytes: Number(match[2]), sha256: match[3]! });
  }
  try {
    const checked = checkToolOutputs(entries, modality, maxCount);
    return {
      state: "succeeded",
      outputs: checked.map((entry) => ({ ...entry, sha256: entries.find((candidate) => candidate.name === entry.name)!.sha256 })),
      ...(report ? { report } : {}),
    };
  } catch (error) {
    return { state: "failed", message: error instanceof Error ? error.message : String(error), ...(report ? { report } : {}) };
  }
}

export async function readRunnerMediaJob(
  host: RunnerTaskHost,
  route: RunnerToolRouteConfig,
  ref: RunnerMediaJobRef,
  modality: MediaToolRequest["modality"],
): Promise<RunnerMediaJobStatus> {
  const environment = await resolveRunnerEnvironment(host, route, ref.identity);
  const result = await runScriptOnRunner(environment, statusScript(environment, ref.id), ssh(host, SCRIPT_TIMEOUT_MS));
  if (result.exitCode !== 0) throw runnerFailure(environment, result, "read the media job");
  return parseRunnerStatus(result.stdout, modality, route.modalities[modality]?.maxCount ?? MEDIA_TOOL_MAX_OUTPUTS);
}

/**
 * Stops a running tool: a `cancelled` marker, TERM to its process group (or its process tree), up to
 * 10 s for it to end, then KILL. `cancelled` only when nothing of it is still alive.
 */
export async function cancelRunnerMediaJob(
  host: RunnerTaskHost,
  route: RunnerToolRouteConfig,
  ref: RunnerMediaJobRef,
): Promise<{ outcome: "cancelled" | "already-finished" | "still-running" | "missing" }> {
  const environment = await resolveRunnerEnvironment(host, route, ref.identity);
  const folder = shFolder(jobPath(environment, ref.id));
  const script = [
    `T=${folder}`,
    'if [ ! -d "$T" ]; then echo missing; exit 0; fi',
    'if [ -f "$T/cancelled" ]; then echo cancelled; exit 0; fi',
    'if [ -f "$T/exit-code" ] || [ ! -f "$T/pid" ] || ! kill -0 "$(cat "$T/pid")" 2>/dev/null; then echo already-finished; exit 0; fi',
    'P="$(cat "$T/pid")"',
    'date +%s > "$T/cancelled"',
    'tree() { for C in $(pgrep -P "$1" 2>/dev/null); do tree "$C"; echo "$C"; done; }',
    // Capture descendants before signalling: once the session leader dies they are reparented
    // and tree() can no longer find them (GNU timeout also puts the tool in its own group).
    'KIDS="$(tree "$P")"',
    'alive() { kill -0 "$P" 2>/dev/null && return 0; for C in $KIDS; do kill -0 "$C" 2>/dev/null && return 0; done; return 1; }',
    'stop() { S="$1"; if kill -0 -- "-$P" 2>/dev/null; then kill "-$S" -- "-$P" 2>/dev/null; fi; for C in $KIDS $(tree "$P"); do kill "-$S" "$C" 2>/dev/null; done; kill "-$S" "$P" 2>/dev/null; }',
    "stop TERM",
    `i=0; while [ $i -lt ${CANCEL_WAIT_SECONDS * 4} ] && alive; do sleep 0.25; i=$((i+1)); done`,
    "stop KILL",
    "sleep 0.5",
    'if alive || kill -0 -- "-$P" 2>/dev/null; then echo still-running; else echo cancelled; fi',
    "",
  ].join("\n");
  const result = await runScriptOnRunner(environment, script, ssh(host, SCRIPT_TIMEOUT_MS + CANCEL_WAIT_SECONDS * 1_000));
  if (result.exitCode !== 0) throw runnerFailure(environment, result, "cancel the media job");
  const outcome = result.stdout.trim().split("\n").pop();
  if (outcome === "cancelled" || outcome === "already-finished" || outcome === "still-running" || outcome === "missing") return { outcome };
  throw new MediaToolError("The runner answered the cancellation in an unexpected form.");
}

/** Downloads one output and checks its size and SHA-256 against what the status listed. */
export async function fetchRunnerMediaOutput(
  host: RunnerTaskHost,
  route: RunnerToolRouteConfig,
  ref: RunnerMediaJobRef,
  output: { name: string; bytes: number; sha256: string },
): Promise<Uint8Array> {
  const environment = await resolveRunnerEnvironment(host, route, ref.identity);
  const path = loginShellPath(`${jobPath(environment, ref.id)}/out/${output.name}`);
  const result = await runOnRunner(environment, {
    remoteCommand: `cat ${path}`,
    binaryStdout: true,
    stdoutLimitBytes: output.bytes,
    ...ssh(host, TRANSFER_TIMEOUT_MS),
  });
  if (result.exceeded) throw new MediaToolError(`${output.name} grew on the runner after it was listed; it was not imported.`);
  if (result.exitCode !== 0) throw runnerFailure(environment, result, `download ${output.name}`);
  const bytes = result.stdoutBytes ?? Buffer.alloc(0);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (bytes.length !== output.bytes || sha256 !== output.sha256) {
    throw new MediaToolError(`${output.name} arrived with ${bytes.length} bytes and SHA-256 ${sha256.slice(0, 12)}; the runner listed ${output.bytes} bytes and ${output.sha256.slice(0, 12)}. It was not imported.`);
  }
  return new Uint8Array(bytes);
}
