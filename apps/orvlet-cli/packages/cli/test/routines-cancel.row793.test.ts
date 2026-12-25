// specs/remote-scheduled-routines.md, "cancel" (row 793): cancel signals a process only when a live
// run holds the routine's lock and the record names that process; otherwise it changes nothing and
// says what is wrong. The real cancel of a running `orvlet exec` is covered over the sshd runner by
// tests/runner-routines-acceptance.row793.test.ts.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runRoutinesCommand } from "../src/environments/routines-command.ts";
import { cancelRequestPath, routineLockPath, routinePaths, writeRoutines, writeRunRecord, type Routine } from "../src/environments/routines-store.ts";

const routine: Routine = {
  id: "rt-0123456789ab",
  name: "Nightly",
  cron: "0 3 * * *",
  prompt: "Report",
  cwd: "/tmp/project",
  mode: "build",
  timeoutMinutes: 60,
  env: {},
  enabled: true,
  createdAt: "2026-01-01T00:00:00.000Z",
};

async function cancel(home: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
  const code = await runRoutinesCommand({ argv: ["cancel", ...args], stdin: new PassThrough(), stdout, stderr, env: { HOME: home }, cwd: home });
  return { code, stdout: out, stderr: err };
}

test("cancel with no running run, an unknown run or a dead lock holder signals nothing and exits 1", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "routines-cancel-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const paths = routinePaths({ HOME: home });
  await mkdir(paths.root, { recursive: true });
  await writeRoutines(paths, [routine]);

  assert.deepEqual(await cancel(home, ["rt-ffffffffffff"]), { code: 1, stdout: "", stderr: "No routine rt-ffffffffffff.\n" });
  assert.deepEqual(await cancel(home, ["bad-id"]), { code: 2, stdout: "", stderr: "Usage: orvlet routines cancel <id> [<run id>]\n" });
  assert.deepEqual(await cancel(home, [routine.id]), { code: 1, stdout: "", stderr: `No run of ${routine.id} is running.\n` });
  assert.deepEqual(await cancel(home, [routine.id, "run-0000000000aa"]), {
    code: 1,
    stdout: "",
    stderr: `No run run-0000000000aa of ${routine.id}.\n`,
  });

  // A record left at "running" by a process that no longer exists (its lock names a start time no
  // live process has): nothing to signal.
  const runId = "run-0000000000bb";
  await writeRunRecord(paths, {
    runId,
    routineId: routine.id,
    trigger: "manual",
    caughtUp: false,
    startedAt: "2026-01-02T00:00:00.000Z",
    status: "running",
    host: "runner.local",
    user: "runner",
    cwd: routine.cwd,
    pid: process.pid,
  });
  await mkdir(join(paths.runs, routine.id), { recursive: true });
  await writeFile(routineLockPath(paths, routine.id), JSON.stringify({ pid: process.pid, startedAt: 0, nonce: "dead" }));
  assert.deepEqual(await cancel(home, [routine.id]), { code: 1, stdout: "", stderr: `${runId} of ${routine.id} is not running.\n` });
  assert.deepEqual(await cancel(home, [routine.id, runId]), { code: 1, stdout: "", stderr: `${runId} of ${routine.id} is not running.\n` });
  await assert.rejects(readFile(cancelRequestPath(paths, routine.id, runId)), { code: "ENOENT" });
  const record = JSON.parse(await readFile(join(paths.runs, routine.id, runId, "record.json"), "utf8")) as Record<string, unknown>;
  assert.equal(record.status, "running", "the record is left for tick to mark failed");
  assert.deepEqual([record.host, record.user, record.cwd, record.pid], ["runner.local", "runner", routine.cwd, process.pid]);
});
