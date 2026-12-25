// `orvlet routines` on a runner (specs/remote-scheduled-routines.md): routines the runner's own
// scheduler starts with `orvlet routines tick`. No model is called except by the `orvlet exec`
// child of a run.

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CronScheduleError, nextCronOccurrence, parseCronSchedule } from "@orvlet/shared/cron-schedule";
import { cronCommand } from "./routines-cron.js";
import { cancelRun, executeRun, runTick, spawnDetachedRun } from "./routines-runs.js";
import {
  ROUTINE_ID_PATTERN,
  ROUTINE_MAX_TIMEOUT_MINUTES,
  ROUTINE_MODES,
  ROUTINE_RUN_ID_PATTERN,
  lockHeld,
  newRoutineId,
  newRunId,
  readRoutines,
  readRunRecords,
  routineLockPath,
  routinePaths,
  runFolder,
  withStateLock,
  writeRoutines,
  type Routine,
  type RoutinePaths,
  type RunRecord,
} from "./routines-store.js";

export interface RoutinesCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export const ROUTINES_USAGE = `Usage: orvlet routines <command>

Routines run on this machine from its own scheduler (orvlet routines cron install).

  add --name <name> --cron "<m h dom mon dow>" [--cwd <dir>] [--mode plan|build|edit]
      [--timeout-minutes <n>] [--env NAME=value]... [--json] <prompt | ->
  list [--json]
  remove <id> | enable <id> | disable <id>
  run <id> [--detach]
  cancel <id> [<run id>]
  runs [<id>] [--json]
  tick [--now <ISO time>]
  cron install | remove | status
`;

const SECRET_NAME_PART = /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD)(?:_|$)/iu;
const EXIT_USAGE = 2;

function line(stream: NodeJS.WritableStream, text: string): void {
  stream.write(text.endsWith("\n") ? text : `${text}\n`);
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

function nextRunText(routine: Routine, now: Date): string | undefined {
  try {
    return nextCronOccurrence(parseCronSchedule(routine.cron), now)?.toISOString();
  } catch {
    return undefined;
  }
}

async function addCommand(context: RoutinesCommandContext, paths: RoutinePaths, args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      name: { type: "string" },
      cron: { type: "string" },
      cwd: { type: "string" },
      mode: { type: "string" },
      "timeout-minutes": { type: "string" },
      env: { type: "string", multiple: true },
      json: { type: "boolean" },
    },
  });
  if (!values.name?.trim() || !values.cron || positionals.length === 0) {
    line(context.stderr, 'Usage: orvlet routines add --name <name> --cron "<m h dom mon dow>" [options] <prompt | ->');
    return EXIT_USAGE;
  }
  try {
    parseCronSchedule(values.cron);
  } catch (error) {
    line(context.stderr, error instanceof CronScheduleError ? error.message : String(error));
    return EXIT_USAGE;
  }
  const mode = values.mode ?? "build";
  if (!(ROUTINE_MODES as readonly string[]).includes(mode)) {
    line(context.stderr, "A routine runs in plan, build or edit mode. Full access is not available because nobody is present when it runs.");
    return EXIT_USAGE;
  }
  const timeoutMinutes = values["timeout-minutes"] === undefined ? 60 : Number(values["timeout-minutes"]);
  if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > ROUTINE_MAX_TIMEOUT_MINUTES) {
    line(context.stderr, `--timeout-minutes must be a whole number from 1 to ${ROUTINE_MAX_TIMEOUT_MINUTES}.`);
    return EXIT_USAGE;
  }
  const env: Record<string, string> = {};
  for (const assignment of values.env ?? []) {
    const equals = assignment.indexOf("=");
    const name = equals > 0 ? assignment.slice(0, equals) : "";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) {
      line(context.stderr, `--env needs NAME=value, got "${assignment}".`);
      return EXIT_USAGE;
    }
    if (SECRET_NAME_PART.test(name)) {
      line(context.stderr, "Keep secrets in this machine's shell profile or secret store, not in a routine.");
      return EXIT_USAGE;
    }
    env[name] = assignment.slice(equals + 1);
  }
  const promptText = positionals.length === 1 && positionals[0] === "-" ? await readAll(context.stdin) : positionals.join(" ");
  const prompt = promptText.trim();
  if (!prompt || prompt.length > 64 * 1024) {
    line(context.stderr, "A routine needs a prompt of at most 64 KiB.");
    return EXIT_USAGE;
  }
  const routine: Routine = {
    id: newRoutineId(),
    name: values.name.trim().slice(0, 80),
    cron: parseCronSchedule(values.cron).expression,
    prompt,
    cwd: resolve(context.cwd, values.cwd ?? "."),
    mode: mode as Routine["mode"],
    timeoutMinutes,
    env,
    enabled: true,
    createdAt: new Date().toISOString(),
  };
  await withStateLock(paths, async () => writeRoutines(paths, [...(await readRoutines(paths)), routine]));
  const nextRunAt = nextRunText(routine, new Date());
  if (values.json) line(context.stdout, JSON.stringify({ id: routine.id, name: routine.name, nextRunAt: nextRunAt ?? null }));
  else line(context.stdout, `Added routine ${routine.id} (${routine.name}). Next run: ${nextRunAt ?? "none within five years"}.`);
  return 0;
}

async function lastRunOf(paths: RoutinePaths, routineId: string): Promise<RunRecord | undefined> {
  return (await readRunRecords(paths, routineId))[0];
}

async function listCommand(context: RoutinesCommandContext, paths: RoutinePaths, args: readonly string[]): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: { json: { type: "boolean" } } });
  const routines = await readRoutines(paths);
  const now = new Date();
  const rows = [];
  for (const routine of routines) {
    rows.push({ ...routine, nextRunAt: routine.enabled ? (nextRunText(routine, now) ?? null) : null, lastRun: (await lastRunOf(paths, routine.id)) ?? null });
  }
  if (values.json) {
    line(context.stdout, JSON.stringify({ routines: rows }));
    return 0;
  }
  if (rows.length === 0) {
    line(context.stdout, "No routines.");
    return 0;
  }
  for (const row of rows) {
    const last = row.lastRun ? `last ${row.lastRun.status} ${row.lastRun.startedAt}` : "never run";
    line(context.stdout, `${row.id}\t${row.name}\t${row.cron}\t${row.enabled ? "enabled" : "disabled"}\tnext ${row.nextRunAt ?? "-"}\t${last}`);
  }
  return 0;
}

/**
 * Pausing and resuming (specs/remote-scheduled-routines.md, "Pause and resume"): resuming a paused
 * routine records the resume time as its baseline, so occurrences that fell while it was paused are
 * never run (not even as one catch-up run); the first occurrence after resuming runs.
 */
export function withEnabled(routine: Routine, enabled: boolean, now: Date): Routine {
  if (!enabled) return { ...routine, enabled: false };
  if (routine.enabled) return routine;
  return { ...routine, enabled: true, lastScheduledFor: now.toISOString() };
}

async function changeCommand(
  context: RoutinesCommandContext,
  paths: RoutinePaths,
  id: string | undefined,
  change: "remove" | "enable" | "disable",
): Promise<number> {
  if (!id || !ROUTINE_ID_PATTERN.test(id)) {
    line(context.stderr, `Usage: orvlet routines ${change} <id>`);
    return EXIT_USAGE;
  }
  const found = await withStateLock(paths, async () => {
    const routines = await readRoutines(paths);
    if (!routines.some((routine) => routine.id === id)) return false;
    const next =
      change === "remove"
        ? routines.filter((routine) => routine.id !== id)
        : routines.map((routine) => (routine.id === id ? withEnabled(routine, change === "enable", new Date()) : routine));
    await writeRoutines(paths, next);
    return true;
  });
  if (!found) {
    line(context.stderr, `No routine ${id}.`);
    return 1;
  }
  line(context.stdout, `${change === "remove" ? "Removed" : change === "enable" ? "Enabled" : "Disabled"} ${id}.`);
  return 0;
}

async function tickCommand(context: RoutinesCommandContext, paths: RoutinePaths, args: readonly string[]): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: { now: { type: "string" } } });
  const now = values.now ? new Date(values.now) : new Date();
  if (Number.isNaN(now.getTime())) {
    line(context.stderr, "--now needs an ISO time.");
    return EXIT_USAGE;
  }
  return await runTick(context, paths, now);
}

async function runCommand(context: RoutinesCommandContext, paths: RoutinePaths, args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      detach: { type: "boolean" },
      "run-id": { type: "string" },
      trigger: { type: "string" },
      "scheduled-for": { type: "string" },
      "caught-up": { type: "boolean" },
    },
  });
  const id = positionals[0];
  const routine = (await readRoutines(paths)).find((candidate) => candidate.id === id);
  if (!id || !routine) {
    line(context.stderr, id ? `No routine ${id}.` : "Usage: orvlet routines run <id> [--detach]");
    return id ? 1 : EXIT_USAGE;
  }
  const runId = values["run-id"] && ROUTINE_RUN_ID_PATTERN.test(values["run-id"]) ? values["run-id"] : newRunId();
  if (values.detach) {
    if (await lockHeld(routineLockPath(paths, routine.id))) {
      line(context.stderr, "The previous run of this routine is still running.");
      return 1;
    }
    spawnDetachedRun(context, routine.id, runId, ["--trigger", "manual"]);
    line(context.stdout, `Started ${runId} for ${routine.id}.`);
    return 0;
  }
  return await executeRun(context, paths, routine, {
    runId,
    trigger: values.trigger === "schedule" ? "schedule" : "manual",
    ...(values["scheduled-for"] ? { scheduledFor: values["scheduled-for"] } : {}),
    caughtUp: values["caught-up"] === true,
  });
}

async function cancelCommand(context: RoutinesCommandContext, paths: RoutinePaths, args: readonly string[]): Promise<number> {
  const [id, runId] = args;
  if (!id || !ROUTINE_ID_PATTERN.test(id) || (runId !== undefined && !ROUTINE_RUN_ID_PATTERN.test(runId))) {
    line(context.stderr, "Usage: orvlet routines cancel <id> [<run id>]");
    return EXIT_USAGE;
  }
  if (!(await readRoutines(paths)).some((routine) => routine.id === id)) {
    line(context.stderr, `No routine ${id}.`);
    return 1;
  }
  const outcome = await cancelRun(paths, id, runId);
  switch (outcome.kind) {
    case "cancelled":
      line(context.stdout, `${outcome.record.status === "cancelled" ? "Cancelled" : `Stopped (${outcome.record.status})`} ${outcome.runId} of ${id}.`);
      return 0;
    case "stopping":
      line(context.stdout, `Cancel requested for ${outcome.runId} of ${id}; it is still stopping.`);
      return 0;
    case "no_such_run":
      line(context.stderr, `No run ${outcome.runId} of ${id}.`);
      return 1;
    case "not_running":
      line(context.stderr, outcome.runId ? `${outcome.runId} of ${id} is not running.` : `No run of ${id} is running.`);
      return 1;
  }
}

async function runsCommand(context: RoutinesCommandContext, paths: RoutinePaths, args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: { json: { type: "boolean" } } });
  const routines = await readRoutines(paths);
  const selected = positionals[0] ? routines.filter((routine) => routine.id === positionals[0]) : routines;
  if (positionals[0] && selected.length === 0) {
    line(context.stderr, `No routine ${positionals[0]}.`);
    return 1;
  }
  const runs = [];
  for (const routine of selected) {
    for (const record of await readRunRecords(paths, routine.id)) {
      const lastMessage = await readFile(join(runFolder(paths, routine.id, record.runId), "last-message.txt"), "utf8").catch(() => "");
      runs.push({ ...record, routineName: routine.name, lastMessage: lastMessage.slice(0, 4_000) });
    }
  }
  runs.sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  if (values.json) {
    line(context.stdout, JSON.stringify({ runs }));
    return 0;
  }
  if (runs.length === 0) {
    line(context.stdout, "No runs yet.");
    return 0;
  }
  for (const run of runs) {
    const caughtUp = run.caughtUp ? " (caught up)" : "";
    line(
      context.stdout,
      `${run.runId}\t${run.routineId}\t${run.trigger}${caughtUp}\t${run.scheduledFor ?? run.startedAt}\t${run.status}${run.exitCode === undefined || run.exitCode === null ? "" : ` ${run.exitCode}`}${run.sessionId ? `\tsession ${run.sessionId}` : ""}${run.reason ? `\t${run.reason}` : ""}`,
    );
    if (run.host || run.cwd) line(context.stdout, `  at ${run.user ? `${run.user}@` : ""}${run.host ?? "?"}:${run.cwd ?? "?"}`);
    if (run.lastMessage.trim()) line(context.stdout, `  ${run.lastMessage.trim().split("\n")[0]!.slice(0, 200)}`);
  }
  return 0;
}

export async function runRoutinesCommand(context: RoutinesCommandContext): Promise<number> {
  const [command, ...rest] = context.argv;
  const paths = routinePaths(context.env);
  try {
    switch (command) {
      case undefined:
      case "--help":
      case "-h":
      case "help":
        context.stdout.write(ROUTINES_USAGE);
        return 0;
      case "add":
        return await addCommand(context, paths, rest);
      case "list":
        return await listCommand(context, paths, rest);
      case "remove":
      case "enable":
      case "disable":
        return await changeCommand(context, paths, rest[0], command);
      case "run":
        return await runCommand(context, paths, rest);
      case "cancel":
        return await cancelCommand(context, paths, rest);
      case "runs":
        return await runsCommand(context, paths, rest);
      case "tick":
        return await tickCommand(context, paths, rest);
      case "cron":
        return await cronCommand(context, paths, rest);
      default:
        line(context.stderr, `Unknown routines command: ${command}`);
        context.stderr.write(ROUTINES_USAGE);
        return EXIT_USAGE;
    }
  } catch (error) {
    line(context.stderr, error instanceof Error ? error.message : String(error));
    return 1;
  }
}
