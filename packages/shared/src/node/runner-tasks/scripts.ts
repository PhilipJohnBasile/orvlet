// Runner-side scripts of runner tasks (specs/cloud-runner-sessions.md). POSIX sh; every value is
// single-quoted; task ids are `r-` and 12 hexadecimal characters.

import {
  exportLines,
  hereDocument,
  joinRunnerPath,
  shFolder,
  shQuote,
  type RunnerEnvironment,
} from "../runner-environments/index.js";
import { hardenedGitScriptLines, neutralizeRepoDriversScriptLines } from "./hardened-git.js";
import type { RunnerTaskMode } from "../../runner-tasks.js";

export const RUNNER_TASK_ID_PATTERN = /^r-[0-9a-f]{12}$/u;
export const RUNNER_TASKS_FOLDER = ".orvlet/runner-tasks";
export type { RunnerTaskMode } from "../../runner-tasks.js";

export function runnerTaskPath(environment: RunnerEnvironment, id: string): string {
  return joinRunnerPath(environment.directory, RUNNER_TASKS_FOLDER, id);
}

/** A sh expression for the task folder (`"$HOME"/'…'` or `'/…'`). */
function taskFolder(environment: RunnerEnvironment, id: string): string {
  return shFolder(runnerTaskPath(environment, id));
}

/** Creates the task folder and writes the prompt and the conversation. */
export function buildPrepareScript(
  environment: RunnerEnvironment,
  id: string,
  prompt: string,
  conversation: string | undefined,
): string {
  const folder = taskFolder(environment, id);
  const promptDoc = hereDocument(prompt);
  const lines = ["set -e", `mkdir -p ${folder}`, `cat > ${folder}/prompt.txt ${promptDoc.start}`, promptDoc.body.trimEnd()];
  if (conversation !== undefined) {
    const conversationDoc = hereDocument(conversation);
    lines.push(`cat > ${folder}/conversation.md ${conversationDoc.start}`, conversationDoc.body.trimEnd());
  }
  lines.push("printf 'prepared\\n'", "");
  return lines.join("\n");
}

const IDENTITY_FALLBACK = [
  "if ! git config user.email >/dev/null 2>&1; then",
  "  export GIT_AUTHOR_NAME='Orvlet runner' GIT_AUTHOR_EMAIL='orvlet-runner@localhost'",
  "  export GIT_COMMITTER_NAME='Orvlet runner' GIT_COMMITTER_EMAIL='orvlet-runner@localhost'",
  "fi",
];

/** Checks out the snapshot into `work/` and starts `orvlet exec` detached from the SSH session. */
export function buildStartScript(environment: RunnerEnvironment, id: string, mode: RunnerTaskMode): string {
  const folder = taskFolder(environment, id);
  const orvlet = environment.orvletCommand ?? "orvlet";
  const branch = `orvlet/runner-${id}`;
  const run = [
    `${orvlet} exec --cwd "$1/work" --mode ${mode} --json -o "$1/last-message.txt" - < "$1/prompt.txt" > "$1/events.jsonl" 2> "$1/stderr.log"`,
    `echo $? > "$1/exit-code"`,
  ].join("; ");
  return [
    "set -e",
    ...hardenedGitScriptLines(),
    `cd ${folder}`,
    'T="$(pwd)"',
    "git init -q work 2>/dev/null",
    "cd work",
    ...neutralizeRepoDriversScriptLines(),
    `git fetch -q ../snapshot.bundle ${shQuote(`refs/orvlet/runner/${id}:refs/heads/${branch}`)}`,
    `git checkout -q ${shQuote(branch)}`,
    "mkdir -p .git/info",
    "printf '.orvlet-handoff/\\n' >> .git/info/exclude",
    'if [ -f "$T/conversation.md" ]; then mkdir -p .orvlet-handoff && cp "$T/conversation.md" .orvlet-handoff/conversation.md; fi',
    'cd "$T"',
    ...exportLines(environment.env),
    `nohup sh -c ${shQuote(run)} sh "$T" </dev/null >/dev/null 2>&1 &`,
    'echo $! > "$T/pid"',
    "printf 'started\\n'",
    "",
  ].join("\n");
}

/** One line per id: `<id> missing|running|stopped|finished <exit code>`. */
export function buildStatusScript(environment: RunnerEnvironment, ids: readonly string[]): string {
  const base = shFolder(joinRunnerPath(environment.directory, RUNNER_TASKS_FOLDER));
  return [
    `for id in ${ids.map((id) => shQuote(id)).join(" ")}; do`,
    `  T=${base}/"$id"`,
    '  if [ ! -d "$T" ]; then echo "$id missing"',
    '  elif [ -f "$T/exit-code" ]; then echo "$id finished $(cat "$T/exit-code")"',
    '  elif [ -f "$T/pid" ] && kill -0 "$(cat "$T/pid")" 2>/dev/null; then echo "$id running"',
    '  else echo "$id stopped"; fi',
    "done",
    "",
  ].join("\n");
}

/**
 * Stops a running task (specs/runner-scheduled-automations-row1361.md): writes a `cancelled` marker,
 * then TERM to the task's process and its children. Prints `cancelled` or `not-running`. A task
 * that already finished is left alone.
 */
export function buildCancelScript(environment: RunnerEnvironment, id: string): string {
  const folder = taskFolder(environment, id);
  return [
    `T=${folder}`,
    'if [ ! -f "$T/exit-code" ] && [ -f "$T/pid" ] && kill -0 "$(cat "$T/pid")" 2>/dev/null; then',
    '  P="$(cat "$T/pid")"',
    '  date +%s > "$T/cancelled"',
    '  for C in $(pgrep -P "$P" 2>/dev/null); do pkill -TERM -P "$C" 2>/dev/null; kill -TERM "$C" 2>/dev/null; done',
    '  kill -TERM "$P" 2>/dev/null',
    "  echo cancelled",
    "else echo not-running; fi",
    "",
  ].join("\n");
}

export const DETAIL_MARKERS = {
  result: "---orvlet-result---",
  message: "---orvlet-last-message---",
  stderr: "---orvlet-stderr---",
} as const;

/** Status line, then the `result` event, the final message and the end of stderr.log. */
export function buildDetailScript(environment: RunnerEnvironment, id: string): string {
  const folder = taskFolder(environment, id);
  return [
    ...buildStatusScript(environment, [id]).trimEnd().split("\n"),
    `T=${folder}`,
    `echo ${DETAIL_MARKERS.result}`,
    `[ -f "$T/events.jsonl" ] && grep '"type":"result"' "$T/events.jsonl" | tail -n 1 || true`,
    `echo ${DETAIL_MARKERS.message}`,
    `[ -f "$T/last-message.txt" ] && head -c 65536 "$T/last-message.txt" || true`,
    `echo; echo ${DETAIL_MARKERS.stderr}`,
    `[ -f "$T/stderr.log" ] && tail -n 20 "$T/stderr.log" || true`,
    "",
  ].join("\n");
}

/** Phase A of fetch: records `work/` in a temporary index and lists the changed paths (NUL-separated). */
export function buildResultStageScript(environment: RunnerEnvironment, id: string): string {
  const folder = taskFolder(environment, id);
  return [
    "set -e",
    ...hardenedGitScriptLines(),
    `T=${folder}`,
    'cd "$T/work"',
    ...neutralizeRepoDriversScriptLines(),
    'export GIT_INDEX_FILE="$T/result-index"',
    'rm -f "$GIT_INDEX_FILE"',
    "git read-tree HEAD",
    "git add -A -- .",
    "git diff --cached --no-ext-diff --no-textconv --name-only -z HEAD",
    "",
  ].join("\n");
}

/** Phase B of fetch: leaves out secret paths, commits the tree and bundles it. Prints the commit. */
export function buildResultBundleScript(
  environment: RunnerEnvironment,
  id: string,
  secretPaths: readonly string[],
  snapshotCommit: string,
): string {
  const folder = taskFolder(environment, id);
  const ref = `refs/orvlet/result/${id}`;
  return [
    "set -e",
    ...hardenedGitScriptLines(),
    `T=${folder}`,
    'cd "$T/work"',
    ...neutralizeRepoDriversScriptLines(),
    'export GIT_INDEX_FILE="$T/result-index"',
    ...secretPaths.map(
      (path) =>
        `if git cat-file -e ${shQuote(`HEAD:${path}`)} 2>/dev/null; then git reset -q HEAD -- ${shQuote(path)}; else git rm -q --cached -- ${shQuote(path)}; fi`,
    ),
    "tree=$(git write-tree)",
    ...IDENTITY_FALLBACK,
    `commit=$(git commit-tree "$tree" -p HEAD -m ${shQuote(`Orvlet runner task ${id} result`)})`,
    `git update-ref ${shQuote(ref)} "$commit"`,
    'rm -f "$T/result.bundle"',
    `git bundle create "$T/result.bundle" ${shQuote(ref)} ${shQuote(`^${snapshotCommit}`)} >/dev/null 2>&1 || git bundle create "$T/result.bundle" ${shQuote(ref)} >/dev/null 2>&1`,
    'echo "$commit"',
    "",
  ].join("\n");
}
