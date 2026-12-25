// Verifier probes for row 793 (not part of the branch): paths the implementer's tests do not cover.
//  1. A plain SIGTERM to the run process with no cancel request records `failed` with the signal reason
//     (shutdown path), stops the orvlet exec child and releases the lock.
//  2. A run started by the scheduler (`routines tick`, not run-now) is cancellable from this Mac.
//  3. Cancel of routine A does not touch a running run of routine B.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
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
const exec = promisify(execFile);
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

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

interface Run { runId: string; status: string; reason?: string; pid?: number; exitCode?: number | null; host?: string; cwd?: string }

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}
async function childrenOf(pid: number): Promise<number[]> {
  const { stdout } = await exec("pgrep", ["-P", String(pid)]).catch(() => ({ stdout: "" }));
  return stdout.split("\n").map((t) => Number(t.trim())).filter((v) => Number.isInteger(v) && v > 0);
}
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
async function waitForRun(id: string, predicate: (run: Run) => boolean, what: string, timeoutMs = 60_000): Promise<Run> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = (await runs(id)).find(predicate);
    if (run) return run;
    if (Date.now() > deadline) assert.fail(`No run of ${id} became ${what}: ${JSON.stringify(await runs(id))}`);
    await sleep(500);
  }
}
function lockPath(id: string): string { return join(runner.sshd.home, ".orvlet", "routines", "runs", id, "run.lock"); }
async function lockPid(id: string): Promise<number> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const pid = await readFile(lockPath(id), "utf8").then((t) => (JSON.parse(t) as { pid?: number }).pid, () => undefined);
    if (pid !== undefined) return pid;
    await sleep(250);
  }
  assert.fail("the run holds its lock");
}
async function startHanging(id: string): Promise<{ runId: string; pid: number; children: number[] }> {
  const started = await runner.cli(["env", "routine", "run-now", "build", id]);
  assert.equal(started.code, 0, started.stderr);
  const runId = /Started (run-[0-9a-f]{12})/u.exec(started.stdout)?.[1];
  assert.ok(runId, started.stdout);
  await waitForRun(id, (r) => r.runId === runId && r.status === "running", "running");
  const pid = await lockPid(id);
  let children: number[] = [];
  for (let attempt = 0; attempt < 40 && children.length === 0; attempt += 1) {
    children = await childrenOf(pid);
    if (children.length === 0) await sleep(250);
  }
  assert.ok(children.length > 0, "orvlet exec child started");
  return { runId, pid, children };
}

test("probe 1: a plain SIGTERM (no cancel request) records failed with the signal reason, not cancelled and not running", { skip: !enabled, timeout: 180_000 }, async () => {
  const id = await addRoutine("Shutdown probe", "0 6 * * *", "HANG FOREVER");
  const { runId, pid, children } = await startHanging(id);
  process.kill(pid, "SIGTERM");
  const record = await waitForRun(id, (r) => r.runId === runId && r.status !== "running", "finished", 30_000);
  assert.equal(record.status, "failed", JSON.stringify(record));
  assert.equal(record.reason, "Stopped by a termination signal before it finished (the machine shut down or the process was killed).");
  assert.equal(record.pid, undefined);
  await sleep(1_000);
  assert.ok(!alive(pid), "run process ended");
  for (const child of children) assert.ok(!alive(child), `orvlet exec ${child} ended`);
  await assert.rejects(readFile(lockPath(id)), { code: "ENOENT" });
  await assert.rejects(readFile(join(runner.sshd.home, ".orvlet", "routines", "runs", id, runId, "cancel-request.json")), { code: "ENOENT" });
  assert.equal((await runner.cli(["env", "routine", "remove", "build", id])).code, 0);
});

test("probe 2: a run started by the scheduler tick (not run-now) is cancelled from this Mac; another routine's run is untouched", { skip: !enabled, timeout: 180_000 }, async () => {
  const other = await addRoutine("Bystander", "0 5 * * *", "HANG FOREVER");
  const bystander = await startHanging(other);
  // Routine due at a past minute: the tick with --now starts it as a scheduled (caught-up) run.
  const id = await addRoutine("Tick probe", "30 4 * * *", "HANG FOREVER");
  const now = new Date(Date.now() + 86_400_000); now.setHours(4, 31, 0, 0);
  const tick = await runner.cli(["env", "exec", "build", "--", `${runner.orvletCommand} routines tick --now ${now.toISOString()}`]);
  assert.equal(tick.code, 0, tick.stderr);
  assert.match(tick.stdout, new RegExp(`${id} started run-`));
  const running = await waitForRun(id, (r) => r.status === "running", "running");
  const pid = await lockPid(id);
  assert.equal(running.pid, pid);
  const cancelled = await runner.cli(["env", "routine", "cancel", "build", id]);
  assert.equal(cancelled.code, 0, cancelled.stderr + cancelled.stdout);
  const record = await waitForRun(id, (r) => r.runId === running.runId && r.status === "cancelled", "cancelled", 30_000);
  assert.equal(record.reason, "Cancelled with orvlet routines cancel.");
  assert.equal(record.cwd, join(runner.sshd.home, "runners", "app"));
  await sleep(500);
  assert.ok(!alive(pid));
  // The bystander is still running with its lock and child intact.
  assert.ok(alive(bystander.pid), "bystander run process still alive");
  for (const child of bystander.children) assert.ok(alive(child), "bystander orvlet exec still alive");
  assert.equal((await runs(other)).find((r) => r.runId === bystander.runId)?.status, "running");
  assert.equal((await runner.cli(["env", "routine", "cancel", "build", other, bystander.runId])).code, 0);
  await waitForRun(other, (r) => r.runId === bystander.runId && r.status === "cancelled", "cancelled", 30_000);
  assert.equal((await runner.cli(["env", "routine", "remove", "build", id])).code, 0);
  assert.equal((await runner.cli(["env", "routine", "remove", "build", other])).code, 0);
});
