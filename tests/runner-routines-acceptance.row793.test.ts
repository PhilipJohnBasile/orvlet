// Run with: ORVLET_TEST_SSHD=1 pnpm exec tsx --test tests/runner-routines-acceptance.row793.test.ts
// Row 793 (specs/remote-scheduled-routines.md): a saved routine fires once at its configured time on
// the runner that owns it, driven by the wall clock (no --now), while duplicate scheduler ticks run
// concurrently; pausing, resuming, the runner becoming unreachable and a run killed by a restart are
// visible from this Mac through `orvlet env routine`, as is cancelling a run and where it executed. The runner is an unprivileged sshd on
// 127.0.0.1 with a scratch HOME; runs answer from a scripted model on 127.0.0.1. Nothing touches
// ~/.ssh, ~/.orvlet or the real crontab. Needs the CLI built (`node scripts/build-desktop-agent-cli.mjs`).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import { startFakeModel, type FakeModel, type ModelStep } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { sshdAvailable } from "./support/unprivilegedSshd.ts";
import { runnerTestsEnabled, startTestRunner, type TestRunner } from "./support/runnerEnvironment.ts";

const enabled = runnerTestsEnabled && sshdAvailable;
let runner: TestRunner;
let model: FakeModel;
const releases: Array<() => void> = [];

async function responder(body: Record<string, unknown>): Promise<ModelStep> {
  if (JSON.stringify(body.messages ?? []).includes("HANG FOREVER")) await new Promise<void>((done) => releases.push(done));
  return { text: "Routine report: all good." };
}

before(async () => {
  if (!enabled) return;
  model = await startFakeModel(responder);
  runner = await startTestRunner({ runnerModelPort: model.port });
  const added = await runner.addEnvironment("build", "~/runners/app");
  assert.equal(added.code, 0, added.stderr);
  assert.equal((await runner.cli(["env", "provision", "build"])).code, 0);
});
after(async () => {
  if (!enabled) return;
  for (const release of releases.splice(0)) release();
  await runner.stop();
  await model.close();
});

interface Run {
  runId: string;
  status: string;
  trigger: string;
  caughtUp: boolean;
  scheduledFor?: string;
  startedAt: string;
  finishedAt?: string;
  lastMessage: string;
  reason?: string;
  host?: string;
  user?: string;
  cwd?: string;
  pid?: number;
}

const exec = promisify(execFile);

/** Process ids of the live children of `pid` (the run's `orvlet exec`). */
async function childrenOf(pid: number): Promise<number[]> {
  const { stdout } = await exec("pgrep", ["-P", String(pid)]).catch(() => ({ stdout: "" }));
  return stdout.split("\n").map((text) => Number(text.trim())).filter((value) => Number.isInteger(value) && value > 0);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The run lock's process id once the detached run has taken it. */
async function lockPid(id: string): Promise<number> {
  const lockPath = join(runner.sshd.home, ".orvlet", "routines", "runs", id, "run.lock");
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const pid = await readFile(lockPath, "utf8").then((text) => (JSON.parse(text) as { pid?: number }).pid, () => undefined);
    if (pid !== undefined) return pid;
    await sleep(250);
  }
  assert.fail("the run holds its lock");
}

interface ListedRoutine {
  id: string;
  enabled: boolean;
  nextRunAt: string | null;
  lastScheduledFor?: string;
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

async function addRoutine(name: string, cron: string, prompt: string): Promise<string> {
  const added = await runner.cli(["env", "routine", "add", "build", "--name", name, "--cron", cron, prompt]);
  assert.equal(added.code, 0, added.stderr);
  const id = /Added routine (rt-[0-9a-f]{12})/u.exec(added.stdout)?.[1];
  assert.ok(id, added.stdout);
  return id;
}

async function runs(id: string): Promise<Run[]> {
  const result = await runner.cli(["env", "routine", "runs", "build", id, "--json"]);
  assert.equal(result.code, 0, result.stderr);
  return (JSON.parse(result.stdout) as { runs: Run[] }).runs;
}

async function listed(id: string): Promise<ListedRoutine> {
  const result = await runner.cli(["env", "routine", "list", "build", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const routine = (JSON.parse(result.stdout) as { routines: ListedRoutine[] }).routines.find((candidate) => candidate.id === id);
  assert.ok(routine, result.stdout);
  return routine;
}

async function waitForRun(id: string, predicate: (run: Run) => boolean, what: string, timeoutMs = 120_000): Promise<Run> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = (await runs(id)).find(predicate);
    if (run) return run;
    if (Date.now() > deadline) assert.fail(`No run of ${id} became ${what}: ${JSON.stringify(await runs(id))}`);
    await sleep(500);
  }
}

/** What the runner's crontab line runs every minute: `orvlet routines tick`, here without --now. */
async function wallClockTick(): Promise<string> {
  const result = await runner.cli(["env", "exec", "build", "--", `${runner.orvletCommand} routines tick`]);
  assert.equal(result.code, 0, result.stderr);
  return result.stdout;
}

/** The next whole minute at least 50 s away (time to add the routines before it). */
function upcomingMinute(): Date {
  const now = Date.now();
  let at = Math.ceil(now / 60_000) * 60_000;
  if (at - now < 50_000) at += 60_000;
  return new Date(at);
}

test(
  "a routine fires once at its configured minute from wall-clock ticks; duplicate ticks and a paused routine start nothing more",
  { skip: !enabled, timeout: 360_000 },
  async () => {
    const target = upcomingMinute();
    const cron = `${target.getMinutes()} ${target.getHours()} * * *`;
    const active = await addRoutine("Wall clock report", cron, "Summarize the wall clock state");
    const paused = await addRoutine("Paused report", cron, "Summarize while paused");
    assert.equal((await runner.cli(["env", "routine", "disable", "build", paused])).code, 0);
    const pausedView = await listed(paused);
    assert.equal(pausedView.enabled, false);
    assert.equal(pausedView.nextRunAt, null, "a paused routine shows no next run");
    const activeView = await listed(active);
    assert.equal(activeView.nextRunAt, target.toISOString(), "the active routine shows its configured time");

    // Two scheduler deliveries per round (a duplicated crontab line, or cron plus a manual tick).
    const started: Array<{ at: number; text: string }> = [];
    let resumedAt: number | undefined;
    while (Date.now() < target.getTime() + 40_000) {
      const roundAt = Date.now();
      for (const text of await Promise.all([wallClockTick(), wallClockTick()])) {
        for (const lineText of text.split("\n").filter((entry) => entry.includes(" started "))) started.push({ at: roundAt, text: lineText });
      }
      // Resume the paused routine after its occurrence has passed.
      if (resumedAt === undefined && Date.now() > target.getTime() + 15_000) {
        assert.equal((await runner.cli(["env", "routine", "enable", "build", paused])).code, 0);
        resumedAt = Date.now();
      }
      await sleep(8_000);
    }

    assert.equal(started.filter((entry) => entry.text.includes(paused)).length, 0, "the paused routine never ran");
    const activeStarts = started.filter((entry) => entry.text.includes(active));
    assert.equal(activeStarts.length, 1, `exactly one start for the active routine: ${JSON.stringify(started)}`);
    assert.ok(activeStarts[0]!.at >= target.getTime() - 8_000, "nothing started before the configured minute");
    assert.match(activeStarts[0]!.text, new RegExp(`for ${target.toISOString().replace(/[.]/gu, "\\.")}\\.$`, "u"));
    assert.doesNotMatch(activeStarts[0]!.text, /caught up/u);

    const run = await waitForRun(active, (candidate) => candidate.status === "succeeded", "succeeded");
    assert.equal(run.trigger, "schedule");
    assert.equal(run.caughtUp, false);
    assert.equal(run.scheduledFor, target.toISOString());
    assert.ok(Date.parse(run.startedAt) >= target.getTime() && Date.parse(run.startedAt) < target.getTime() + 60_000, run.startedAt);
    assert.equal(run.lastMessage, "Routine report: all good.");
    assert.equal((await runs(active)).length, 1, "one run record for the occurrence");

    // Resumed after its occurrence: still no run, and the next run shown is the next day's.
    assert.ok(resumedAt);
    assert.equal(await wallClockTick().then((text) => text.includes(paused)), false);
    assert.deepEqual(await runs(paused), []);
    const resumedView = await listed(paused);
    assert.equal(resumedView.enabled, true);
    assert.equal(resumedView.nextRunAt, new Date(target.getTime() + 24 * 3_600_000).toISOString());

    const text = await runner.cli(["env", "routine", "list", "build"]);
    assert.match(text.stdout, new RegExp(`^${active}\\tWall clock report\\t${cron.replace(/\*/gu, "\\*")}\\tenabled\\tnext \\S+\\tlast succeeded \\S+$`, "mu"));
    for (const id of [active, paused]) assert.equal((await runner.cli(["env", "routine", "remove", "build", id])).code, 0);
  },
);

test(
  "a runner that becomes unreachable is reported, keeps its routines, and a run killed by a restart is recorded as failed",
  { skip: !enabled, timeout: 300_000 },
  async () => {
    const id = await addRoutine("Restart probe", "0 7 * * *", "HANG FOREVER");

    // The runner becomes unreachable: this Mac says so and changes nothing.
    await runner.sshd.pause();
    try {
      for (const args of [["list", "build"], ["runs", "build", id]]) {
        const lost = await runner.cli(["env", "routine", ...args]);
        assert.equal(lost.code, 255, lost.stdout);
        assert.match(lost.stderr, /Could not connect to the runner: .*(Connection refused|Operation timed out|Connection reset)/u);
      }
    } finally {
      await runner.sshd.resume();
    }
    assert.equal((await listed(id)).enabled, true, "the runner's routines are intact after it is reachable again");

    // A run whose process is killed (the machine restarted) is marked failed by the next tick.
    const started = await runner.cli(["env", "routine", "run-now", "build", id]);
    assert.equal(started.code, 0, started.stderr);
    const runId = /Started (run-[0-9a-f]{12})/u.exec(started.stdout)?.[1];
    assert.ok(runId, started.stdout);
    await waitForRun(id, (run) => run.runId === runId && run.status === "running", "running");
    const pid = await lockPid(id);
    // The detached run leads its own process group; its `orvlet exec` child is in it.
    process.kill(-pid, "SIGKILL");
    await sleep(1_000);
    await wallClockTick();
    const failed = await waitForRun(id, (run) => run.runId === runId && run.status === "failed", "failed");
    assert.match(String(failed.reason), /ended without recording a result \(the machine restarted or the process was killed\)/u);
    const text = await runner.cli(["env", "routine", "runs", "build", id]);
    assert.match(text.stdout, new RegExp(`^${runId}\\t${id}\\tmanual\\t\\S+\\tfailed\\t.*machine restarted`, "mu"));
    assert.equal((await runner.cli(["env", "routine", "remove", "build", id])).code, 0);
  },
);

test(
  "a running routine is cancelled from this Mac and every run names its exact destination on the runner",
  { skip: !enabled, timeout: 300_000 },
  async () => {
    const id = await addRoutine("Cancel probe", "0 7 * * *", "HANG FOREVER");
    const nothing = await runner.cli(["env", "routine", "cancel", "build", id]);
    assert.equal(nothing.code, 1, nothing.stdout);
    assert.match(nothing.stderr, new RegExp(`^No run of ${id} is running\\.$`, "mu"));

    const started = await runner.cli(["env", "routine", "run-now", "build", id]);
    assert.equal(started.code, 0, started.stderr);
    const runId = /Started (run-[0-9a-f]{12})/u.exec(started.stdout)?.[1];
    assert.ok(runId, started.stdout);
    const running = await waitForRun(id, (run) => run.runId === runId && run.status === "running", "running");
    const pid = await lockPid(id);
    assert.equal(running.pid, pid, "the running record names the process that holds the run lock");
    let children: number[] = [];
    for (let attempt = 0; attempt < 40 && children.length === 0; attempt += 1) {
      children = await childrenOf(pid);
      if (children.length === 0) await sleep(250);
    }
    assert.ok(children.length > 0, "the run started its orvlet exec child");

    const cancelled = await runner.cli(["env", "routine", "cancel", "build", id]);
    assert.equal(cancelled.code, 0, cancelled.stderr);
    assert.match(cancelled.stdout, new RegExp(`^Cancelled ${runId} of ${id}\\.$`, "mu"));
    const record = await waitForRun(id, (run) => run.runId === runId && run.status === "cancelled", "cancelled", 30_000);
    assert.equal(record.reason, "Cancelled with orvlet routines cancel.");
    assert.ok(record.finishedAt && Date.parse(record.finishedAt) >= Date.parse(record.startedAt), JSON.stringify(record));
    assert.equal(record.pid, undefined, "a finished record no longer names a process");
    await sleep(1_000);
    assert.ok(!alive(pid), "the run process ended");
    for (const child of children) assert.ok(!alive(child), `orvlet exec ${child} ended`);
    await assert.rejects(readFile(join(runner.sshd.home, ".orvlet", "routines", "runs", id, "run.lock")), { code: "ENOENT" });
    const again = await runner.cli(["env", "routine", "cancel", "build", id, runId]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, new RegExp(`^${runId} of ${id} is not running\\.$`, "mu"));

    // Exact execution destination: the runner host, the runner user, the environment's folder.
    const destination = { host: hostname(), user: userInfo().username, cwd: join(runner.sshd.home, "runners", "app") };
    assert.deepEqual({ host: record.host, user: record.user, cwd: record.cwd }, destination);
    const text = await runner.cli(["env", "routine", "runs", "build", id]);
    assert.match(text.stdout, new RegExp(`^${runId}\\t${id}\\tmanual\\t\\S+\\tcancelled(?: \\d+)?\\t.*Cancelled with orvlet routines cancel\\.\n  at ${destination.user}@${destination.host}:${destination.cwd.replace(/[.]/gu, "\\.")}$`, "mu"));

    // The next run can start: the lock was released by the cancelled run.
    const next = await runner.cli(["env", "routine", "run-now", "build", id]);
    assert.equal(next.code, 0, next.stderr);
    const nextId = /Started (run-[0-9a-f]{12})/u.exec(next.stdout)?.[1];
    assert.ok(nextId, next.stdout);
    await waitForRun(id, (run) => run.runId === nextId && run.status === "running", "running");
    assert.equal((await runner.cli(["env", "routine", "cancel", "build", id, nextId])).code, 0);
    await waitForRun(id, (run) => run.runId === nextId && run.status === "cancelled", "cancelled", 30_000);
    assert.equal((await runner.cli(["env", "routine", "remove", "build", id])).code, 0);
  },
);
