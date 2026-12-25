// Run with: ORVLET_TEST_RUNNER_CONTAINER_IMAGE=<image> pnpm exec tsx --test tests/runner-routines-container.row793.test.ts
// (DOCKER_HOST selects the Docker daemon; tests/support/containerRunner.ts says what the image needs.)
// Row 793 (specs/remote-scheduled-routines.md) on a genuinely separate runner: a Linux machine with
// its own sshd, its own cron daemon and its own `runner` user. This Mac only adds the environment,
// installs the runner's crontab line and manages routines over SSH with `orvlet env routine`. No
// test step calls `routines tick`: every scheduled start, catch-up and restart recovery below is
// done by the runner's real cron. Runs answer from a scripted model on this Mac's loopback.
// Needs the CLI built (`node scripts/build-desktop-agent-cli.mjs`).
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { startFakeModel, type FakeModel, type ModelStep } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { RUNNER_HOME, containerRunnerImage, startContainerRunner, type ContainerRunner } from "./support/containerRunner.ts";

const enabled = containerRunnerImage !== undefined;
let runner: ContainerRunner;
let model: FakeModel;
const releases: Array<() => void> = [];
const RUNNER_FOLDER = `${RUNNER_HOME}/runners/app`;

async function responder(body: Record<string, unknown>): Promise<ModelStep> {
  if (JSON.stringify(body.messages ?? []).includes("HANG FOREVER")) await new Promise<void>((done) => releases.push(done));
  return { text: "Routine report: all good." };
}

before(async () => {
  if (!enabled) return;
  model = await startFakeModel(responder);
  runner = await startContainerRunner({ image: containerRunnerImage!, runnerModelPort: model.port });
  const zone = await runner.shell("date +%z");
  assert.equal(zone.stdout.trim(), "+0000", "the runner's cron runs in UTC; the cron fields below are UTC");
  const added = await runner.addEnvironment("build", "~/runners/app");
  assert.equal(added.code, 0, added.stderr);
  assert.equal((await runner.cli(["env", "provision", "build"])).code, 0);
  const installed = await runner.cli(["env", "routine", "schedule", "build", "--install"]);
  assert.equal(installed.code, 0, installed.stderr);
  const crontab = await runner.shell("crontab -l");
  assert.match(crontab.stdout, /^\* \* \* \* \* '\/opt\/node\/bin\/node' '\/opt\/orvlet-cli\/orvlet\.cjs' routines tick >\/dev\/null 2>&1 # orvlet-routines$/mu);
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

async function waitForRun(id: string, predicate: (run: Run) => boolean, what: string, timeoutMs: number): Promise<Run> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = (await runs(id)).find(predicate);
    if (run) return run;
    if (Date.now() > deadline) assert.fail(`No run of ${id} became ${what}: ${JSON.stringify(await runs(id))}`);
    await sleep(2_000);
  }
}

async function alive(pid: number): Promise<boolean> {
  return (await runner.shell(`kill -0 ${pid}`)).code === 0;
}

/** The next whole UTC minute at least `leadMs` away whose following minute is in the same hour. */
function upcomingMinute(leadMs = 50_000): Date {
  const now = Date.now();
  let at = Math.ceil(now / 60_000) * 60_000;
  while (at - now < leadMs || new Date(at).getUTCMinutes() >= 58) at += 60_000;
  return new Date(at);
}

test(
  "the runner's own cron starts a routine once at its configured minute, also with a duplicated crontab line; a paused routine does not run",
  { skip: !enabled, timeout: 420_000 },
  async () => {
    // A duplicated crontab line: two cron deliveries every minute.
    const duplicated = await runner.shell("crontab -l > /tmp/ct && crontab -l | grep '# orvlet-routines$' >> /tmp/ct && crontab /tmp/ct && crontab -l | grep -c '# orvlet-routines$'");
    assert.equal(duplicated.stdout.trim(), "2", duplicated.stderr);
    const target = upcomingMinute();
    const cron = `${target.getUTCMinutes()} ${target.getUTCHours()} * * *`;
    const active = await addRoutine("Cron report", cron, "Summarize the runner state");
    const paused = await addRoutine("Paused report", cron, "Summarize while paused");
    assert.equal((await runner.cli(["env", "routine", "disable", "build", paused])).code, 0);

    const run = await waitForRun(active, (candidate) => candidate.status === "succeeded", "succeeded", target.getTime() - Date.now() + 150_000);
    assert.equal(run.trigger, "schedule");
    assert.equal(run.caughtUp, false);
    assert.equal(run.scheduledFor, target.toISOString());
    assert.ok(Date.parse(run.startedAt) >= target.getTime() && Date.parse(run.startedAt) < target.getTime() + 60_000, run.startedAt);
    assert.equal(run.lastMessage, "Routine report: all good.");
    // Exact execution destination: the runner machine, its user, the environment's folder.
    assert.deepEqual({ host: run.host, user: run.user, cwd: run.cwd }, { host: await runner.hostname(), user: "runner", cwd: RUNNER_FOLDER });
    // Two more cron minutes pass with both lines delivering: still one run, and none of the paused routine.
    await sleep(Math.max(0, target.getTime() + 125_000 - Date.now()));
    assert.equal((await runs(active)).length, 1, "one run record for the occurrence");
    assert.deepEqual(await runs(paused), [], "the paused routine never ran");
    const text = await runner.cli(["env", "routine", "runs", "build", active]);
    assert.match(text.stdout, new RegExp(`^${run.runId}\\t${active}\\tschedule\\t\\S+\\tsucceeded 0\\t.*\n  at runner@${await runner.hostname()}:${RUNNER_FOLDER.replace(/[.]/gu, "\\.")}$`, "mu"));

    // Reinstalling restores exactly one line.
    assert.equal((await runner.cli(["env", "routine", "schedule", "build", "--install"])).code, 0);
    assert.equal((await runner.shell("crontab -l | grep -c '# orvlet-routines$'")).stdout.trim(), "1");
    for (const id of [active, paused]) assert.equal((await runner.cli(["env", "routine", "remove", "build", id])).code, 0);
  },
);

test(
  "a running routine on the runner is cancelled from this Mac and its processes on the runner end",
  { skip: !enabled, timeout: 180_000 },
  async () => {
    const id = await addRoutine("Cancel probe", "0 7 * * *", "HANG FOREVER");
    const started = await runner.cli(["env", "routine", "run-now", "build", id]);
    assert.equal(started.code, 0, started.stderr);
    const runId = /Started (run-[0-9a-f]{12})/u.exec(started.stdout)?.[1];
    assert.ok(runId, started.stdout);
    const running = await waitForRun(id, (run) => run.runId === runId && run.status === "running", "running", 60_000);
    assert.ok(running.pid, JSON.stringify(running));
    assert.ok(await alive(running.pid), "the run process is alive on the runner");
    let children: number[] = [];
    for (let attempt = 0; attempt < 40 && children.length === 0; attempt += 1) {
      children = (await runner.shell(`pgrep -P ${running.pid} || true`)).stdout.split("\n").map(Number).filter((pid) => pid > 0);
      if (children.length === 0) await sleep(250);
    }
    assert.ok(children.length > 0, "the run started its orvlet exec child on the runner");

    const cancelled = await runner.cli(["env", "routine", "cancel", "build", id]);
    assert.equal(cancelled.code, 0, cancelled.stderr);
    assert.match(cancelled.stdout, new RegExp(`^Cancelled ${runId} of ${id}\\.$`, "mu"));
    const record = await waitForRun(id, (run) => run.runId === runId && run.status === "cancelled", "cancelled", 30_000);
    assert.equal(record.reason, "Cancelled with orvlet routines cancel.");
    assert.equal(record.pid, undefined);
    assert.deepEqual({ host: record.host, user: record.user, cwd: record.cwd }, { host: await runner.hostname(), user: "runner", cwd: RUNNER_FOLDER });
    await sleep(1_000);
    assert.equal(await alive(running.pid), false, "the run process ended on the runner");
    for (const child of children) assert.equal(await alive(child), false, `orvlet exec ${child} ended on the runner`);
    assert.notEqual((await runner.shell(`test -e ${RUNNER_HOME}/.orvlet/routines/runs/${id}/run.lock`)).code, 0, "the run lock is released");
    assert.equal((await runner.cli(["env", "routine", "remove", "build", id])).code, 0);
  },
);

test(
  "the runner reboots during a run: its own cron records the killed run as failed",
  { skip: !enabled, timeout: 300_000 },
  async () => {
    const id = await addRoutine("Reboot probe", "0 7 * * *", "HANG FOREVER");
    const started = await runner.cli(["env", "routine", "run-now", "build", id]);
    assert.equal(started.code, 0, started.stderr);
    const runId = /Started (run-[0-9a-f]{12})/u.exec(started.stdout)?.[1];
    assert.ok(runId, started.stdout);
    await waitForRun(id, (run) => run.runId === runId && run.status === "running", "running", 60_000);
    await runner.restart();
    const failed = await waitForRun(id, (run) => run.runId === runId && run.status === "failed", "failed", 150_000);
    assert.match(String(failed.reason), /ended without recording a result \(the machine restarted or the process was killed\)/u);
    assert.equal((await runner.cli(["env", "routine", "remove", "build", id])).code, 0);
  },
);

test(
  "a powered-off runner is reported from this Mac; after it boots, its cron runs only the latest missed occurrence, marked caught up",
  { skip: !enabled, timeout: 720_000 },
  async () => {
    const first = upcomingMinute(40_000);
    const second = new Date(first.getTime() + 60_000);
    const cron = `${first.getUTCMinutes()},${second.getUTCMinutes()} ${first.getUTCHours()} * * *`;
    const id = await addRoutine("Catch-up report", cron, "Summarize after the outage");
    await runner.powerOff();
    try {
      for (const args of [["list", "build"], ["runs", "build", id]]) {
        const lost = await runner.cli(["env", "routine", ...args]);
        assert.equal(lost.code, 255, lost.stdout);
        assert.match(lost.stderr, /Could not connect to the runner: /u);
      }
      // Both occurrences pass while the runner is off; boot more than 5 minutes after the later one.
      await sleep(Math.max(0, second.getTime() + 5 * 60_000 + 10_000 - Date.now()));
    } finally {
      await runner.powerOn();
    }
    const listed = await runner.cli(["env", "routine", "list", "build", "--json"]);
    assert.equal(listed.code, 0, listed.stderr);
    assert.ok(listed.stdout.includes(id), "the runner kept its routine while it was off");
    const run = await waitForRun(id, (candidate) => candidate.status === "succeeded", "succeeded", 150_000);
    assert.equal(run.trigger, "schedule");
    assert.equal(run.caughtUp, true);
    assert.equal(run.scheduledFor, second.toISOString(), "only the latest missed occurrence runs");
    await sleep(65_000);
    assert.equal((await runs(id)).length, 1, "older missed occurrences are not run one by one");
    const text = await runner.cli(["env", "routine", "runs", "build", id]);
    assert.match(text.stdout, /\(caught up\)/u);
    assert.equal((await runner.cli(["env", "routine", "remove", "build", id])).code, 0);
  },
);
