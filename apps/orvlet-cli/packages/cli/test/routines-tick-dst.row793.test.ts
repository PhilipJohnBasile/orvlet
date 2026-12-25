// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/routines-tick-dst.row793.test.ts
// Row 793 (specs/remote-scheduled-routines.md): `orvlet routines tick`, called every minute across
// both New York clock-change nights, records each fixed-time occurrence exactly once (a repeated
// 01:30 once, a skipped 02:30 at 03:00). The routines' run locks are held by this process, so each
// due occurrence is recorded as `skipped` and no model run is started. A run that finishes while
// tick checks its lock keeps its result.
process.env.TZ = "America/New_York";

import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { failDeadRuns, runTick } from "../src/environments/routines-runs.ts";
import {
  acquireLock,
  readRunRecord,
  readRunRecords,
  routineLockPath,
  routinePaths,
  writeRoutines,
  writeRunRecord,
  type Routine,
  type RoutinePaths,
  type RunRecord,
} from "../src/environments/routines-store.ts";

const MINUTE = 60_000;

function routine(id: string, cron: string): Routine {
  return {
    id,
    name: `Routine ${cron}`,
    cron,
    prompt: "Report",
    cwd: "/tmp/project",
    mode: "build",
    timeoutMinutes: 60,
    env: {},
    enabled: true,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

async function scratch(t: test.TestContext): Promise<{ home: string; paths: RoutinePaths }> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row793-dst-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const paths = routinePaths({ HOME: home });
  await mkdir(paths.root, { recursive: true });
  return { home, paths };
}

/** Ticks once per minute (5 s into it) from `fromIso` to `toIso`; returns what tick printed. */
async function tickEveryMinute(home: string, paths: RoutinePaths, fromIso: string, toIso: string): Promise<string> {
  const stdout = new PassThrough();
  let printed = "";
  stdout.on("data", (chunk: Buffer) => (printed += chunk.toString("utf8")));
  const stderr = new PassThrough();
  stderr.resume();
  const context = { stdout, stderr, env: { HOME: home } };
  for (let minute = Date.parse(fromIso); minute <= Date.parse(toIso); minute += MINUTE) {
    assert.equal(await runTick(context, paths, new Date(minute + 5_000)), 0);
  }
  return printed;
}

async function occurrences(paths: RoutinePaths, id: string): Promise<RunRecord[]> {
  return (await readRunRecords(paths, id)).sort((left, right) => String(left.scheduledFor).localeCompare(String(right.scheduledFor)));
}

test("ticks every minute across both clock-change nights record each fixed-time occurrence once", { timeout: 240_000 }, async (t) => {
  const { home, paths } = await scratch(t);
  const repeated = routine("rt-00000000a130", "30 1 * * *");
  const skipped = routine("rt-00000000a230", "30 2 * * *");
  const hourly = routine("rt-00000000ff00", "0 * * * *");
  await writeRoutines(paths, [
    { ...repeated, lastScheduledFor: "2026-03-07T06:30:00.000Z" },
    { ...skipped, lastScheduledFor: "2026-03-07T07:30:00.000Z" },
    { ...hourly, lastScheduledFor: "2026-03-08T04:00:00.000Z" },
  ]);
  const releases: Array<() => Promise<void>> = [];
  for (const id of [repeated.id, skipped.id, hourly.id]) {
    const release = await acquireLock(routineLockPath(paths, id));
    assert.ok(release, `this process holds the run lock of ${id}`);
    releases.push(release);
  }
  t.after(async () => {
    for (const release of releases) await release();
  });

  // Spring night: 02:00 EST is followed by 03:00 EDT (07:00Z).
  let printed = await tickEveryMinute(home, paths, "2026-03-08T04:01:00Z", "2026-03-09T08:00:00Z");
  // Autumn night: 02:00 EDT is followed by 01:00 EST (06:00Z), so 01:xx happens twice.
  await writeRoutines(paths, [
    { ...repeated, lastScheduledFor: "2026-10-31T05:30:00.000Z" },
    { ...skipped, lastScheduledFor: "2026-10-31T06:30:00.000Z" },
    { ...hourly, lastScheduledFor: "2026-11-01T03:00:00.000Z" },
  ]);
  printed += await tickEveryMinute(home, paths, "2026-11-01T03:01:00Z", "2026-11-02T08:00:00Z");
  assert.doesNotMatch(printed, / started /u, "no model run was started");

  const scheduledFor = async (id: string) => (await occurrences(paths, id)).map((record) => record.scheduledFor);
  assert.deepEqual(await scheduledFor(repeated.id), [
    "2026-03-08T06:30:00.000Z",
    "2026-03-09T05:30:00.000Z",
    "2026-11-01T05:30:00.000Z", // 01:30 EDT; 01:30 EST (06:30Z) is not run again
    "2026-11-02T06:30:00.000Z",
  ]);
  assert.deepEqual(await scheduledFor(skipped.id), [
    "2026-03-08T07:00:00.000Z", // 02:30 did not exist: run at 03:00 EDT
    "2026-03-09T06:30:00.000Z",
    "2026-11-01T07:30:00.000Z",
    "2026-11-02T07:30:00.000Z",
  ]);
  for (const record of [...(await occurrences(paths, repeated.id)), ...(await occurrences(paths, skipped.id))]) {
    assert.equal(record.status, "skipped");
    assert.equal(record.reason, "The previous run was still running.");
    assert.equal(record.trigger, "schedule");
    assert.equal(record.caughtUp, false, `${record.scheduledFor} was recorded on time`);
    assert.ok(Date.parse(record.startedAt) - Date.parse(String(record.scheduledFor)) < MINUTE, `${record.scheduledFor} recorded in its minute`);
  }
  // A starred schedule follows the clock: one occurrence per real hour, both 01:00s included.
  const hours = await scheduledFor(hourly.id);
  assert.equal(hours.length, new Set(hours).size, "no hour twice");
  assert.ok(hours.includes("2026-11-01T05:00:00.000Z") && hours.includes("2026-11-01T06:00:00.000Z"), "01:00 EDT and 01:00 EST");
  assert.equal(hours.filter((value) => String(value).startsWith("2026-03-08T")).length, 19, "one per real hour, 05:00Z to 23:00Z");
  assert.equal(hours.filter((value) => String(value).startsWith("2026-11-01T")).length, 20, "one per real hour, 04:00Z to 23:00Z");
});

test("a run that finishes while tick checks its lock keeps its result", async (t) => {
  const { paths } = await scratch(t);
  const subject = routine("rt-0000000000aa", "0 7 * * *");
  await writeRoutines(paths, [subject]);
  const running: RunRecord = {
    runId: "run-0000000000aa",
    routineId: subject.id,
    trigger: "manual",
    caughtUp: false,
    startedAt: "2026-10-08T12:00:00.000Z",
    status: "running",
  };
  const finished: RunRecord = { ...running, status: "succeeded", exitCode: 0, finishedAt: "2026-10-08T12:01:00.000Z", sessionId: "session-1" };

  // The run writes its result and releases its lock while tick asks whether the lock is held.
  await writeRunRecord(paths, running);
  await failDeadRuns(paths, [subject], async () => {
    await writeRunRecord(paths, finished);
    return false;
  });
  assert.deepEqual(await readRunRecord(paths, subject.id, running.runId), finished);

  // A run that really ended without a result is still marked failed with the restart reason.
  const dead: RunRecord = { ...running, runId: "run-0000000000bb" };
  await writeRunRecord(paths, dead);
  await failDeadRuns(paths, [subject], async () => false);
  const marked = await readRunRecord(paths, subject.id, dead.runId);
  assert.equal(marked?.status, "failed");
  assert.equal(marked?.reason, "The run ended without recording a result (the machine restarted or the process was killed).");
  assert.deepEqual(await readRunRecord(paths, subject.id, running.runId), finished, "the finished run is untouched");

  // While a live run holds the lock, nothing is changed.
  const live: RunRecord = { ...running, runId: "run-0000000000cc" };
  await writeRunRecord(paths, live);
  await failDeadRuns(paths, [subject], async () => true);
  assert.equal((await readRunRecord(paths, subject.id, live.runId))?.status, "running");
});
