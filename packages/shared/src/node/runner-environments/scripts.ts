// POSIX sh scripts sent to a runner (specs/cloud-environment-profiles.md, "Connections"). Every value
// placed in a script is single-quoted; the runner's login shell only ever sees `sh -s` or a
// `cat` redirection to a path made of safe characters.

import type { RunnerEnvironment } from "./profiles.js";

export const MISSING_FOLDER_EXIT_CODE = 97;

/** Single-quotes a value for sh. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

/** A folder expression for sh: `~/x` becomes `"$HOME"/'x'`. */
export function shFolder(directory: string): string {
  if (directory === "~" || directory === "~/") return `"$HOME"`;
  if (directory.startsWith("~/")) return `"$HOME"/${shQuote(directory.slice(2))}`;
  return shQuote(directory);
}

/**
 * A path for the runner's login shell (upload and download commands): only safe characters, so no
 * quoting is needed in any shell. `~/x` becomes `$HOME/x`.
 */
export function loginShellPath(path: string): string {
  if (!/^(?:\/|~\/)[A-Za-z0-9._/+@-]*$/u.test(path) || path.split("/").includes("..")) {
    throw new Error(`Unsafe runner path: ${path}`);
  }
  return path.startsWith("~/") ? `$HOME/${path.slice(2)}` : path;
}

export function joinRunnerPath(directory: string, ...parts: string[]): string {
  return [directory.replace(/\/+$/u, ""), ...parts].join("/");
}

export function exportLines(env: Record<string, string> | undefined): string[] {
  return Object.entries(env ?? {}).map(([name, value]) => `export ${name}=${shQuote(value)}`);
}

/** A quoted here-document whose delimiter cannot occur in the text. */
export function hereDocument(text: string): { start: string; body: string } {
  let delimiter = "ORVLET_TEXT";
  let counter = 0;
  const lines = new Set(text.split("\n"));
  while (lines.has(delimiter)) {
    counter += 1;
    delimiter = `ORVLET_TEXT_${counter}`;
  }
  const body = text.endsWith("\n") ? text : `${text}\n`;
  return { start: `<<'${delimiter}'`, body: `${body}${delimiter}\n` };
}

function missingFolderLine(environment: RunnerEnvironment): string {
  const message = `The folder ${environment.directory} does not exist on the runner. Run \`orvlet env provision ${environment.name}\`.`;
  return `cd ${shFolder(environment.directory)} 2>/dev/null || { printf '%s\\n' ${shQuote(message)} >&2; exit ${MISSING_FOLDER_EXIT_CODE}; }`;
}

export const REMOTE_TIMEOUT_EXIT_CODE = 124;
export const REMOTE_TIMEOUT_MARKER = "orvlet: the command did not finish in time and was stopped.";
export const EXEC_TOKEN_PATTERN = /^[0-9a-f]{16}$/u;

/** Where a running command's process id is kept, so another connection can stop it. */
export function execPidFile(token: string): string {
  if (!EXEC_TOKEN_PATTERN.test(token)) throw new Error("Invalid exec token.");
  return `"$HOME"/.orvlet/remote-exec/${token}.pid`;
}

export const REMOTE_CANCELLED_EXIT_CODE = 130;
export const REMOTE_CANCELLED_MARKER = "orvlet: cancelled before it started.";

/**
 * Starts `sh -c <command>` in the background as the leader of its own process group, so the whole
 * group can be stopped: `setsid` (Linux), else perl's setpgrp (macOS), else `set -m` job control.
 */
function startInOwnGroup(command: string): string[] {
  const run = `sh -c ${shQuote(command)} </dev/null >"$out" 2>"$err" &`;
  return [
    "if command -v setsid >/dev/null 2>&1; then",
    `  setsid ${run}`,
    "elif command -v perl >/dev/null 2>&1; then",
    `  perl -e 'setpgrp(0,0); exec @ARGV or die "$!"' ${run}`,
    "else",
    `  set -m; ${run} set +m`,
    "fi",
  ];
}

/**
 * Stops a process group: SIGTERM to every member, SIGKILL three seconds later to whatever is left.
 * The variable holds the group leader's pid (the group id).
 */
function stopGroup(variable: "$pid"): string {
  const group = `-"${variable}"`;
  return `kill -TERM ${group} 2>/dev/null; kill -CONT ${group} 2>/dev/null; sleep 3; kill -KILL ${group} 2>/dev/null`;
}

/** How long the output relays may go on after the command's group leader ended. */
export const OUTPUT_DRAIN_SECONDS = 2;

/** Stops a background subshell without letting it go on to its next step, and its children. */
function stopHelper(variable: string): string {
  return `kill -STOP "${variable}" 2>/dev/null; pkill -P "${variable}" 2>/dev/null; kill -TERM "${variable}" 2>/dev/null; kill -CONT "${variable}" 2>/dev/null; wait "${variable}"`;
}

/**
 * The command writes to two FIFOs that `cat` relays to the connection, so only the script and its
 * relays hold the connection's output: a process that leaves the group (`setsid`, a daemon) and
 * keeps writing cannot keep the connection open. Without `mkfifo`, output goes to it directly.
 */
function outputRelayLines(ioFolder: string): string[] {
  return [
    `io=${ioFolder}`,
    'rm -rf "$io"; mkdir -p "$io"',
    'if mkfifo "$io/out" "$io/err" 2>/dev/null; then',
    '  cat "$io/out" </dev/null & outcat=$!',
    '  cat "$io/err" </dev/null >&2 & errcat=$!',
    '  out="$io/out"; err="$io/err"',
    "else",
    '  outcat=""; errcat=""; out=/dev/stdout; err=/dev/stderr',
    "fi",
  ];
}

/** After the leader ended: the relays get OUTPUT_DRAIN_SECONDS to reach the end, then are stopped. */
function drainRelayLines(): string[] {
  return [
    'if [ -n "$outcat" ]; then',
    `  ( sleep ${OUTPUT_DRAIN_SECONDS}; kill "$outcat" "$errcat" 2>/dev/null ) </dev/null >/dev/null 2>&1 &`,
    "  drain=$!",
    '  wait "$outcat" "$errcat"',
    `  ${stopHelper("$drain")}`,
    "fi",
    'rm -rf "$io"',
  ];
}

/**
 * `RemoteExec` and `orvlet env exec`. The command cannot read the script from standard input. It runs
 * in its own process group with the group id in a file (so `buildStopScript` can end it from another
 * connection), and a watchdog on the runner stops the group after the timeout: a runner session
 * without a terminal is not hung up when the connection closes. A cancel that arrived before the
 * command started (the `.cancel` marker) stops it at once.
 */
export function buildExecScript(
  environment: RunnerEnvironment,
  command: string,
  run: { token: string; timeoutSeconds?: number },
): string {
  const pidFile = execPidFile(run.token);
  const cancelMarker = `${pidFile}.cancel`;
  return [
    missingFolderLine(environment),
    ...exportLines(environment.env),
    'mkdir -p "$HOME"/.orvlet/remote-exec',
    // Markers of cancels that arrived after their command had ended.
    `find "$HOME"/.orvlet/remote-exec -name '*.cancel' -mtime +1 -exec rm -f {} + 2>/dev/null`,
    `if [ -f ${cancelMarker} ]; then rm -f ${cancelMarker}; printf '%s\\n' ${shQuote(REMOTE_CANCELLED_MARKER)} >&2; exit ${REMOTE_CANCELLED_EXIT_CODE}; fi`,
    ...outputRelayLines(`"$HOME"/.orvlet/remote-exec/${run.token}.io`),
    ...startInOwnGroup(command),
    "pid=$!",
    `printf '%s\\n' "$pid" > ${pidFile}`,
    // A cancel that raced the start: its marker is here now, but it found no pid file.
    `if [ -f ${cancelMarker} ]; then ( ${stopGroup("$pid")} ) </dev/null >/dev/null 2>&1 & fi`,
    'marker=""',
    ...(run.timeoutSeconds
      ? [
          `marker=${pidFile}.timeout`,
          `( sleep ${Math.ceil(run.timeoutSeconds)}; : > "$marker"; ${stopGroup("$pid")} ) </dev/null >/dev/null 2>&1 &`,
          "watch=$!",
        ]
      : ["watch="]),
    // The shell's own job reports ("Terminated") go nowhere; the command keeps its standard error.
    "exec 3>&2 2>/dev/null",
    'wait "$pid"',
    "code=$?",
    // The watchdog is a plain subshell, not a group leader: paused first, so it cannot go on to its
    // timeout steps when its sleep ends, then its sleep and it are stopped.
    `if [ -n "$watch" ]; then ${stopHelper("$watch")}; fi`,
    ...drainRelayLines(),
    "exec 2>&3 3>&-",
    `rm -f ${pidFile}`,
    `if [ -f ${cancelMarker} ]; then rm -f ${cancelMarker}; exit ${REMOTE_CANCELLED_EXIT_CODE}; fi`,
    `if [ -n "$marker" ] && [ -f "$marker" ]; then rm -f "$marker"; printf '%s\\n' ${shQuote(REMOTE_TIMEOUT_MARKER)} >&2; exit ${REMOTE_TIMEOUT_EXIT_CODE}; fi`,
    'exit "$code"',
    "",
  ].join("\n");
}

/**
 * Ends a command started by `buildExecScript` (a cancelled tool call or a local timeout): the cancel
 * marker first, so a command that has not started yet is stopped when it does, then the group.
 */
export function buildStopScript(token: string): string {
  const pidFile = execPidFile(token);
  return [
    'mkdir -p "$HOME"/.orvlet/remote-exec',
    `: > ${pidFile}.cancel`,
    `if [ -f ${pidFile} ]; then`,
    `  pid=$(cat ${pidFile})`,
    `  ${stopGroup("$pid")}`,
    "fi",
    "",
  ].join("\n");
}

export function buildCheckScript(environment: RunnerEnvironment): string {
  const orvlet = environment.orvletCommand ?? "orvlet";
  return [
    "printf 'system=%s\\n' \"$(uname -sm 2>/dev/null)\"",
    "if command -v git >/dev/null 2>&1; then printf 'git=%s\\n' \"$(git --version 2>/dev/null)\"; else printf 'git=not found\\n'; fi",
    `if [ -d ${shFolder(environment.directory)} ]; then printf 'folder=exists\\n'; else printf 'folder=missing\\n'; fi`,
    ...exportLines(environment.env),
    `version=$(${orvlet} --version 2>/dev/null </dev/null) && printf 'orvlet=%s\\n' "$version" || printf 'orvlet=not found\\n'`,
    "",
  ].join("\n");
}

export const PROVISION_REFUSED_EXIT_CODE = 96;

export function buildProvisionScript(environment: RunnerEnvironment): string {
  const folder = shFolder(environment.directory);
  const lines = ["set -e", `mkdir -p ${folder}`];
  if (environment.repository) {
    const branch = environment.ref ? ` --branch ${shQuote(environment.ref)}` : "";
    lines.push(
      `if [ -d ${folder}/.git ]; then`,
      "  printf 'The folder is already a Git repository; it is left as it is.\\n'",
      `elif [ -n "$(ls -A ${folder} 2>/dev/null)" ]; then`,
      `  printf '%s\\n' ${shQuote(`The folder ${environment.directory} is not empty and not a Git repository; nothing was cloned into it.`)} >&2`,
      `  exit ${PROVISION_REFUSED_EXIT_CODE}`,
      "else",
      `  git clone${branch} -- ${shQuote(environment.repository)} ${folder}`,
      "fi",
    );
  }
  lines.push(`cd ${folder}`, ...exportLines(environment.env));
  if (environment.setup?.trim()) {
    lines.push("printf 'Running the setup script.\\n'", `sh -c ${shQuote(environment.setup)} </dev/null`);
  }
  lines.push("printf 'Provisioned.\\n'", "");
  return lines.join("\n");
}
