// Run with: ORVLET_TEST_SSHD=1 pnpm exec tsx --test tests/runner-routines.test.ts
// specs/remote-scheduled-routines.md: routines on a runner reached over an unprivileged sshd on
// 127.0.0.1. `orvlet env routine` manages them over SSH; the runner's `orvlet routines tick` (what its
// crontab calls every minute, run here with --now) starts due runs, whose `orvlet exec` answers
// from a scripted model. The crontab steps use a stand-in `crontab` placed first on the runner's
// PATH; the test checks that before touching it, so the real crontab is never changed.
// Needs the CLI built (`pnpm --dir apps/orvlet-cli --filter "@orvlet/cli..." build`).
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { startFakeModel, type FakeModel, type ModelStep } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { sshdAvailable } from "./support/unprivilegedSshd.ts";
import { runnerTestsEnabled, startTestRunner, type TestRunner } from "./support/runnerEnvironment.ts";

const enabled = runnerTestsEnabled && sshdAvailable;
let runner: TestRunner;
let model: FakeModel;
let release: (() => void) | undefined;
let fakeBin: string;
let crontabFile: string;

async function responder(body: Record<string, unknown>): Promise<ModelStep> {
  const text = JSON.stringify(body.messages ?? []);
  if (text.includes("HANG FOREVER")) await new Promise<void>((done) => (release = done));
  return { text: "Routine report: all good." };
}

before(async () => {
  if (!enabled) return;
  model = await startFakeModel(responder);
  runner = await startTestRunner({ runnerModelPort: model.port });
  fakeBin = join(runner.sshd.dir, "fake-bin");
  crontabFile = join(runner.sshd.dir, "crontab.txt");
  await mkdir(fakeBin, { recursive: true });
  await writeFile(
    join(fakeBin, "crontab"),
    [
      "#!/bin/sh",
      `F='${crontabFile}'`,
      'case "$1" in',
      '  -l) if [ -f "$F" ]; then cat "$F"; else echo "crontab: no crontab for tester" >&2; exit 1; fi ;;',
      '  -) cat > "$F" ;;',
      "  *) exit 2 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  await chmod(join(fakeBin, "crontab"), 0o755);
  const added = await runner.addEnvironment("build", "~/runners/app", ["--env", `PATH=${fakeBin}:/usr/bin:/bin:/usr/sbin:/sbin`]);
  assert.equal(added.code, 0, added.stderr);
  assert.equal((await runner.cli(["env", "provision", "build"])).code, 0);
});
after(async () => {
  if (!enabled) return;
  release?.();
  await runner.stop();
  await model.close();
});

/** The next local 03:00:30 after now, `days` later. */
function nextThreeAm(days = 0): Date {
  const date = new Date();
  date.setHours(3, 0, 30, 0);
  if (date.getTime() <= Date.now()) date.setDate(date.getDate() + 1);
  date.setDate(date.getDate() + days);
  return date;
}

async function tick(now: Date) {
  const result = await runner.cli(["env", "exec", "build", "--", `${runner.orvletCommand} routines tick --now ${now.toISOString()}`]);
  assert.equal(result.code, 0, result.stderr);
  return result.stdout;
}

interface Run {
  runId: string;
  status: string;
  trigger: string;
  caughtUp: boolean;
  scheduledFor?: string;
  sessionId?: string;
  lastMessage: string;
  reason?: string;
}

async function runs(id: string): Promise<Run[]> {
  const result = await runner.cli(["env", "routine", "runs", "build", id, "--json"]);
  assert.equal(result.code, 0, result.stderr);
  return (JSON.parse(result.stdout) as { runs: Run[] }).runs;
}

async function waitForRun(id: string, runId: string, status: string, timeoutMs = 120_000): Promise<Run> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = (await runs(id)).find((candidate) => candidate.runId === runId);
    if (run?.status === status) return run;
    if (Date.now() > deadline) assert.fail(`Run ${runId} did not reach ${status}: ${JSON.stringify(run)}`);
    await new Promise((done) => setTimeout(done, 500));
  }
}

test("add, list, tick, catch-up, overlap, disable, run now and remove", { skip: !enabled, timeout: 300_000 }, async () => {
  const invalid = await runner.cli(["env", "routine", "add", "build", "--name", "Bad", "--cron", "0 25 * * *", "x"]);
  assert.equal(invalid.code, 2);
  assert.match(invalid.stderr, /The hour 25 is outside 0–23\./u);
  const yolo = await runner.cli(["env", "routine", "add", "build", "--name", "Bad", "--cron", "0 3 * * *", "--mode", "yolo", "x"]);
  assert.equal(yolo.code, 2);
  assert.match(yolo.stderr, /Full access is not available because nobody is present/u);

  const added = await runner.cli(["env", "routine", "add", "build", "--name", "Nightly report", "--cron", "0 3 * * *", "-"], { stdin: "Summarize the repository\n" });
  assert.equal(added.code, 0, added.stderr);
  const id = /Added routine (rt-[0-9a-f]{12}) \(Nightly report\)\. Next run: \S+\./u.exec(added.stdout)?.[1];
  assert.ok(id, added.stdout);
  const listed = JSON.parse((await runner.cli(["env", "routine", "list", "build", "--json"])).stdout) as {
    routines: Array<{ id: string; cron: string; cwd: string; mode: string; enabled: boolean; env: Record<string, string>; prompt: string }>;
  };
  const routine = listed.routines.find((candidate) => candidate.id === id)!;
  assert.equal(routine.cron, "0 3 * * *");
  assert.equal(routine.mode, "build");
  assert.equal(routine.enabled, true);
  assert.equal(routine.prompt, "Summarize the repository");
  assert.equal(routine.cwd, join(runner.sshd.home, "runners", "app"));
  assert.equal(routine.env.ORVLET_ENV, "test", "the runner keeps the environment's variables");

  // Nothing is due before the first occurrence.
  assert.doesNotMatch(await tick(new Date(Date.now() + 1_000)), /started/u);
  // The first 03:00 occurrence.
  const first = nextThreeAm();
  const due = new Date(first.getTime() - 30_000).toISOString();
  const out = await tick(first);
  const runId = new RegExp(`${id} started (run-[0-9a-f]{12}) for ${due.replace(/[.]/gu, "\\.")}\\.`, "u").exec(out)?.[1];
  assert.ok(runId, out);
  const run = await waitForRun(id, runId, "succeeded");
  assert.equal(run.trigger, "schedule");
  assert.equal(run.caughtUp, false);
  assert.equal(run.scheduledFor, due);
  assert.equal(run.lastMessage, "Routine report: all good.");
  assert.match(String(run.sessionId), /\S+/u);
  assert.match(JSON.stringify(model.turnRequests.at(-1)?.messages ?? []), /Summarize the repository/u);
  // The same tick again starts nothing.
  assert.doesNotMatch(await tick(first), /started/u);
  assert.equal((await runs(id)).length, 1);

  // Ten minutes late the next day: one run, marked caught up.
  const late = new Date(nextThreeAm(1).getTime() + 10 * 60_000);
  const lateRunId = /started (run-[0-9a-f]{12}) for .*\(caught up\)/u.exec(await tick(late))?.[1];
  assert.ok(lateRunId);
  assert.equal((await waitForRun(id, lateRunId, "succeeded")).caughtUp, true);

  // A run still holding the lock: the next occurrence is recorded as skipped.
  const lock = join(runner.sshd.home, ".orvlet", "routines", "runs", id, "run.lock");
  await writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: Math.round(Date.now() - process.uptime() * 1000) }));
  assert.match(await tick(nextThreeAm(2)), /skipped .*: the previous run was still running\./u);
  const skipped = (await runs(id)).find((candidate) => candidate.status === "skipped");
  assert.equal(skipped?.reason, "The previous run was still running.");
  const busy = await runner.cli(["env", "routine", "run-now", "build", id]);
  assert.equal(busy.code, 1);
  assert.match(busy.stderr, /previous run of this routine is still running/u);
  await (await import("node:fs/promises")).rm(lock);

  // A run recorded as running whose lock has no live holder is marked failed by the next tick.
  const deadRun = "run-00000000dead";
  await mkdir(join(runner.sshd.home, ".orvlet", "routines", "runs", id, deadRun), { recursive: true });
  await writeFile(
    join(runner.sshd.home, ".orvlet", "routines", "runs", id, deadRun, "record.json"),
    JSON.stringify({ runId: deadRun, routineId: id, trigger: "manual", caughtUp: false, startedAt: "2026-01-01T00:00:00.000Z", status: "running" }),
  );
  await tick(new Date(nextThreeAm(2).getTime() + 60_000));
  const dead = (await runs(id)).find((candidate) => candidate.runId === deadRun);
  assert.equal(dead?.status, "failed");
  assert.match(String(dead?.reason), /ended without recording a result/u);

  // Disabled routines are not started.
  assert.equal((await runner.cli(["env", "routine", "disable", "build", id])).code, 0);
  assert.doesNotMatch(await tick(nextThreeAm(3)), /started/u);
  assert.equal((await runner.cli(["env", "routine", "enable", "build", id])).code, 0);

  const now = await runner.cli(["env", "routine", "run-now", "build", id]);
  assert.equal(now.code, 0, now.stderr);
  const manualId = /Started (run-[0-9a-f]{12}) for /u.exec(now.stdout)?.[1];
  assert.ok(manualId);
  assert.equal((await waitForRun(id, manualId, "succeeded")).trigger, "manual");

  const text = await runner.cli(["env", "routine", "runs", "build", id]);
  assert.match(text.stdout, new RegExp(`^${manualId}\\t${id}\\tmanual\\t\\S+\\tsucceeded 0\\tsession \\S+$`, "mu"));
  assert.match(text.stdout, /^ {2}Routine report: all good\.$/mu);

  assert.equal((await runner.cli(["env", "routine", "remove", "build", id])).code, 0);
  assert.equal((JSON.parse((await runner.cli(["env", "routine", "list", "build", "--json"])).stdout) as { routines: unknown[] }).routines.length, 0);
});

test("a run that exceeds its timeout is stopped and recorded as timed out", { skip: !enabled, timeout: 300_000 }, async () => {
  const added = await runner.cli(["env", "routine", "add", "build", "--name", "Slow", "--cron", "0 4 * * *", "--timeout-minutes", "1", "HANG FOREVER"]);
  assert.equal(added.code, 0, added.stderr);
  const id = /Added routine (rt-[0-9a-f]{12})/u.exec(added.stdout)?.[1];
  assert.ok(id, added.stdout);
  const started = await runner.cli(["env", "routine", "run-now", "build", id]);
  const runId = /Started (run-[0-9a-f]{12})/u.exec(started.stdout)?.[1];
  assert.ok(runId, started.stdout);
  const run = await waitForRun(id, runId, "timed_out", 150_000);
  assert.equal(run.reason, "Stopped after 1 minutes.");
  release?.();
  assert.equal((await runner.cli(["env", "routine", "remove", "build", id])).code, 0);
});

test("schedule --install/--status/--remove edit only the orvlet-routines crontab line", { skip: !enabled }, async (t) => {
  const which = await runner.cli(["env", "exec", "build", "--", "command -v crontab"]);
  if (which.stdout.trim() !== join(fakeBin, "crontab")) {
    t.skip(`crontab does not resolve to the stand-in (${which.stdout.trim()}); the real crontab is left alone`);
    return;
  }
  let result = await runner.cli(["env", "routine", "schedule", "build", "--status"]);
  assert.match(result.stdout, /Not installed/u);
  await writeFile(crontabFile, "0 1 * * * /usr/bin/true # mine\n0 2 * * * echo '# orvlet-routines is mentioned here' # mine too\n");
  result = await runner.cli(["env", "routine", "schedule", "build", "--install"]);
  assert.equal(result.code, 0, result.stderr);
  let lines = (await readFile(crontabFile, "utf8")).trim().split("\n");
  assert.equal(lines[0], "0 1 * * * /usr/bin/true # mine");
  assert.equal(lines[1], "0 2 * * * echo '# orvlet-routines is mentioned here' # mine too", "a line that mentions the marker is the user's");
  assert.match(lines[2]!, /^\* \* \* \* \* '.+' '.+orvlet\.cjs' routines tick >\/dev\/null 2>&1 # orvlet-routines$/u);
  // Installing again keeps one line.
  await runner.cli(["env", "routine", "schedule", "build", "--install"]);
  assert.equal((await readFile(crontabFile, "utf8")).trim().split("\n").length, 3);
  assert.match((await runner.cli(["env", "routine", "schedule", "build", "--status"])).stdout, /Installed: .*routines tick/u);
  result = await runner.cli(["env", "routine", "schedule", "build", "--remove"]);
  assert.equal(result.code, 0);
  lines = (await readFile(crontabFile, "utf8")).trim().split("\n");
  assert.deepEqual(lines, ["0 1 * * * /usr/bin/true # mine", "0 2 * * * echo '# orvlet-routines is mentioned here' # mine too"]);
});
