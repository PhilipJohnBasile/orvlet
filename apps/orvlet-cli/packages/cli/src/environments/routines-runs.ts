// Routine runs and the scheduler tick (specs/remote-scheduled-routines.md): a run is
// `orvlet exec` started by this CLI, stopped after the routine's timeout.

import { spawn } from "node:child_process";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { latestCronOccurrence, parseCronSchedule } from "@orvlet/shared/cron-schedule";
import { resolveSelfInvocation } from "../self-invocation.js";
import {
  acquireLock,
  cancelRequestPath,
  lockHeld,
  newRunId,
  pruneRuns,
  readRoutines,
  readRunRecord,
  readRunRecords,
  routineLockPath,
  runFolder,
  withStateLock,
  writeRoutines,
  writeRunRecord,
  type Routine,
  type RoutinePaths,
  type RunRecord,
} from "./routines-store.js";

export interface RoutinesContextLike {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
}

const CATCH_UP_GRACE_MS = 5 * 60_000;
/** How long `cancel` waits for the run to record its result after signalling it. */
const CANCEL_WAIT_MS = 15_000;
const STOP_GRACE_MS = 5_000;

export const CANCELLED_REASON = "Cancelled with orvlet routines cancel.";
export const SIGNAL_STOPPED_REASON = "Stopped by a termination signal before it finished (the machine shut down or the process was killed).";

function runnerUser(): string | undefined {
  try {
    return userInfo().username;
  } catch {
    return undefined;
  }
}

function line(stream: NodeJS.WritableStream, text: string): void {
  stream.write(text.endsWith("\n") ? text : `${text}\n`);
}

export function spawnDetachedRun(
  context: RoutinesContextLike,
  routineId: string,
  runId: string,
  extra: readonly string[],
): void {
  const self = resolveSelfInvocation();
  const child = spawn(self.file, [...self.prefixArgs, "routines", "run", routineId, "--run-id", runId, ...extra], {
    detached: true,
    stdio: "ignore",
    env: { ...context.env, ...self.env },
  });
  child.unref();
}

function sessionIdFromEvents(text: string): string | undefined {
  for (const entry of text.split("\n").reverse()) {
    if (!entry.includes('"type":"result"')) continue;
    try {
      const parsed = JSON.parse(entry) as { sessionId?: unknown };
      if (typeof parsed.sessionId === "string") return parsed.sessionId;
    } catch {
      // Not a JSON line.
    }
  }
  return undefined;
}

/** Runs one routine now: `orvlet exec` in its folder, stopped after its timeout. */
export async function executeRun(
  context: RoutinesContextLike,
  paths: RoutinePaths,
  routine: Routine,
  run: { runId: string; trigger: RunRecord["trigger"]; scheduledFor?: string; caughtUp: boolean },
): Promise<number> {
  const release = await acquireLock(routineLockPath(paths, routine.id));
  const base: RunRecord = {
    runId: run.runId,
    routineId: routine.id,
    ...(run.scheduledFor ? { scheduledFor: run.scheduledFor } : {}),
    trigger: run.trigger,
    caughtUp: run.caughtUp,
    startedAt: new Date().toISOString(),
    status: "running",
    // The exact execution destination (row 793): this machine, this user, the routine's folder.
    host: hostname(),
    ...(runnerUser() ? { user: runnerUser() } : {}),
    cwd: routine.cwd,
    pid: process.pid,
  };
  if (!release) {
    await writeRunRecord(paths, { ...base, status: "skipped", finishedAt: base.startedAt, reason: "The previous run was still running." });
    line(context.stderr, "The previous run of this routine is still running.");
    return 1;
  }
  try {
    const folder = runFolder(paths, routine.id, run.runId);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeRunRecord(paths, base);
    const self = resolveSelfInvocation();
    const events = await open(join(folder, "events.jsonl"), "w", 0o600);
    const errors = await open(join(folder, "stderr.log"), "w", 0o600);
    let timedOut = false;
    let signalled = false;
    let onSignal: (() => void) | undefined;
    const exitCode = await new Promise<number | null>((done) => {
      const child = spawn(
        self.file,
        [
          ...self.prefixArgs,
          "exec",
          "--cwd",
          routine.cwd,
          "--mode",
          routine.mode,
          ...(routine.selectedModel ? ["--model", routine.selectedModel] : []),
          "--json",
          "-o",
          join(folder, "last-message.txt"),
          "-",
        ],
        { cwd: routine.cwd, env: { ...context.env, ...self.env, ...routine.env }, stdio: ["pipe", events.fd, errors.fd] },
      );
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
      }, routine.timeoutMinutes * 60_000);
      // `orvlet routines cancel` (or a shutdown) sends SIGTERM to this process: stop the model run
      // and record the result instead of leaving a record that says "running".
      onSignal = () => {
        if (signalled) return;
        signalled = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS).unref();
      };
      process.once("SIGTERM", onSignal);
      process.once("SIGINT", onSignal);
      child.on("error", () => done(null));
      child.on("close", (code) => {
        clearTimeout(timer);
        done(code);
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(routine.prompt);
    });
    if (onSignal) {
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
    }
    await events.close();
    await errors.close();
    const sessionId = sessionIdFromEvents(await readFile(join(folder, "events.jsonl"), "utf8").catch(() => ""));
    const cancelRequested = signalled && (await readFile(cancelRequestPath(paths, routine.id, run.runId), "utf8").then(() => true, () => false));
    const status: RunRecord["status"] = timedOut ? "timed_out" : cancelRequested ? "cancelled" : exitCode === 0 && !signalled ? "succeeded" : "failed";
    const reason = timedOut
      ? `Stopped after ${routine.timeoutMinutes} minutes.`
      : cancelRequested
        ? CANCELLED_REASON
        : signalled
          ? SIGNAL_STOPPED_REASON
          : undefined;
    const { pid: _pid, ...finished } = base;
    await writeRunRecord(paths, {
      ...finished,
      finishedAt: new Date().toISOString(),
      status,
      exitCode,
      ...(sessionId ? { sessionId } : {}),
      ...(reason ? { reason } : {}),
    });
    line(context.stdout, `${run.runId} ${status}${exitCode === null ? "" : ` (exit code ${exitCode})`}`);
    return status === "succeeded" ? 0 : 1;
  } finally {
    await release();
    await pruneRuns(paths, routine.id);
  }
}

export type CancelOutcome =
  | { kind: "cancelled"; runId: string; record: RunRecord }
  | { kind: "stopping"; runId: string }
  | { kind: "not_running"; runId?: string }
  | { kind: "no_such_run"; runId: string };

/**
 * Cancels the running run of a routine (specs/remote-scheduled-routines.md, "Cancel"): writes the
 * cancel request into the run folder, sends SIGTERM to the `orvlet routines run` process that holds
 * the run lock, and waits for the record to say `cancelled`. Nothing is sent when no live run holds
 * the lock, so a stale record is never "cancelled" and a reused process id is never signalled.
 */
export async function cancelRun(paths: RoutinePaths, routineId: string, requestedRunId?: string): Promise<CancelOutcome> {
  const running = (await readRunRecords(paths, routineId)).filter((record) => record.status === "running");
  const target = requestedRunId ? running.find((record) => record.runId === requestedRunId) : running[0];
  if (requestedRunId && !target) {
    const known = await readRunRecord(paths, routineId, requestedRunId);
    return known ? { kind: "not_running", runId: requestedRunId } : { kind: "no_such_run", runId: requestedRunId };
  }
  if (!target || !(await lockHeld(routineLockPath(paths, routineId)))) return { kind: "not_running", ...(target ? { runId: target.runId } : {}) };
  const holder = JSON.parse(await readFile(routineLockPath(paths, routineId), "utf8")) as { pid: number };
  if (target.pid !== undefined && target.pid !== holder.pid) return { kind: "not_running", runId: target.runId };
  await writeFile(cancelRequestPath(paths, routineId, target.runId), JSON.stringify({ requestedAt: new Date().toISOString() }), { mode: 0o600 });
  try {
    process.kill(holder.pid, "SIGTERM");
  } catch {
    return { kind: "not_running", runId: target.runId };
  }
  const deadline = Date.now() + CANCEL_WAIT_MS;
  while (Date.now() < deadline) {
    const record = await readRunRecord(paths, routineId, target.runId);
    if (record && record.status !== "running") return { kind: "cancelled", runId: target.runId, record };
    await new Promise((done) => setTimeout(done, 200));
  }
  return { kind: "stopping", runId: target.runId };
}

/** One scheduler tick (specs/remote-scheduled-routines.md, "tick"). */
export async function runTick(context: RoutinesContextLike, paths: RoutinePaths, now: Date): Promise<number> {
  return await withStateLock(paths, async () => {
    const routines = await readRoutines(paths);
    await failDeadRuns(paths, routines);
    let changed = false;
    const next: Routine[] = [];
    for (const routine of routines) {
      if (!routine.enabled) {
        next.push(routine);
        continue;
      }
      let due: Date | undefined;
      try {
        due = latestCronOccurrence(parseCronSchedule(routine.cron), now, new Date(routine.lastScheduledFor ?? routine.createdAt));
      } catch (error) {
        line(context.stderr, `${routine.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!due) {
        next.push(routine);
        continue;
      }
      changed = true;
      next.push({ ...routine, lastScheduledFor: due.toISOString() });
      const runId = newRunId();
      const caughtUp = now.getTime() - due.getTime() > CATCH_UP_GRACE_MS;
      if (await lockHeld(routineLockPath(paths, routine.id))) {
        await writeRunRecord(paths, {
          runId,
          routineId: routine.id,
          scheduledFor: due.toISOString(),
          trigger: "schedule",
          caughtUp,
          startedAt: now.toISOString(),
          finishedAt: now.toISOString(),
          status: "skipped",
          reason: "The previous run was still running.",
        });
        line(context.stdout, `${routine.id} skipped ${due.toISOString()}: the previous run was still running.`);
        continue;
      }
      spawnDetachedRun(context, routine.id, runId, [
        "--trigger",
        "schedule",
        "--scheduled-for",
        due.toISOString(),
        ...(caughtUp ? ["--caught-up"] : []),
      ]);
      line(context.stdout, `${routine.id} started ${runId} for ${due.toISOString()}${caughtUp ? " (caught up)" : ""}.`);
    }
    if (changed) await writeRoutines(paths, next);
    return 0;
  });
}

/**
 * Runs recorded as running whose lock has no live holder ended without a result. `isLockHeld` is
 * replaceable so tests can make a run finish while its lock is being checked.
 */
export async function failDeadRuns(
  paths: RoutinePaths,
  routines: readonly Routine[],
  isLockHeld: (path: string) => Promise<boolean> = lockHeld,
): Promise<void> {
  for (const routine of routines) {
    const running = (await readRunRecords(paths, routine.id)).filter((record) => record.status === "running");
    if (running.length === 0 || (await isLockHeld(routineLockPath(paths, routine.id)))) continue;
    for (const seen of running) {
      // Root cause of a wrong "failed": a run that finished between reading its record and checking
      // its lock had its result overwritten. A run writes its result before releasing its lock, so
      // only a record that still says "running" now belongs to a run that ended without one.
      const record = await readRunRecord(paths, routine.id, seen.runId);
      if (record?.status !== "running") continue;
      await writeRunRecord(paths, {
        ...record,
        status: "failed",
        finishedAt: new Date().toISOString(),
        reason: "The run ended without recording a result (the machine restarted or the process was killed).",
      });
    }
  }
}
