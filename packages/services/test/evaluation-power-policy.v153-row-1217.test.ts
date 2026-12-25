import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { OrvletEnginePower } from "@orvlet/shared/orvlet-engine";
import { createEvaluationService } from "../src/evaluations/evaluationService.js";

const quietPolicy = {
  mode: "quiet" as const,
  dutyCycle: 0.5,
  backgroundPaused: true,
  reasons: ["quiet"],
  conditions: { thermalState: 0, lowPowerMode: false, powerSource: "ac" as const },
};

const PAUSABLE_CLI = `
const args = process.argv.slice(1);
const value = (flag) => args[args.indexOf(flag) + 1];
const runId = value("--run-id");
const counterPath = process.env.POWER_TEST_COUNTER;
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
out({ type: "run-started", runId, startedAt: 1, cases: ["a"], models: ["m/x"], parallel: false });
let count = 0;
const timer = setInterval(() => { require("node:fs").writeFileSync(counterPath, String(++count)); }, 40);
process.on("SIGTERM", () => {
  clearInterval(timer);
  out({ type: "run-finished", runId, finishedAt: 9, passed: 0, total: 0, cancelled: true });
  process.exit(0);
});
`;

async function withService(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-evaluation-power-row1217-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const counter = join(dir, "ticks");
  let onPowerPolicy: ((policy: OrvletEnginePower | undefined) => void) | undefined;
  const service = createEvaluationService({
    dbPath: join(dir, "evaluations.sqlite"),
    baseEnv: { ...process.env, POWER_TEST_COUNTER: counter },
    resolveCliCommand: async () => ({ file: process.execPath, args: ["-e", PAUSABLE_CLI] }),
    subscribePowerPolicy: (listener) => { onPowerPolicy = listener; listener(undefined); return () => { onPowerPolicy = undefined; }; },
  });
  t.after(() => service.disposeAll());
  return { dir, counter, service, applyPowerPolicy: (policy: OrvletEnginePower | undefined) => onPowerPolicy?.(policy) };
}

async function until(check: () => Promise<boolean>, message: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(40);
  }
  assert.fail(message);
}

function ticks(path: string): Promise<number> {
  return readFile(path, "utf8").then((value) => Number(value)).catch(() => 0);
}

function workspace(dir: string) {
  return { workspacePath: dir, cases: ["a"], models: ["m/x"], parallel: false };
}

test("new evaluation runs are refused while the observed policy pauses background work", async (t) => {
  const f = await withService(t);
  f.applyPowerPolicy(quietPolicy);
  await assert.rejects(
    f.service.startRun(workspace(f.dir)),
    /paused by the engine power policy.*Performance/iu,
  );
  assert.deepEqual(await f.service.listRuns({ workspacePath: f.dir }), []);
});

test("an active evaluation suspends and resumes under power policy; cancel works while suspended", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("SIGSTOP/SIGCONT power suspension is exercised on macOS, where the Engine supplies this policy.");
    return;
  }
  const f = await withService(t);
  const started = await f.service.startRun(workspace(f.dir));
  await until(async () => (await ticks(f.counter)) >= 3, "evaluation child never started");

  f.applyPowerPolicy(quietPolicy);
  await delay(180);
  const stoppedAt = await ticks(f.counter);
  await delay(180);
  assert.equal(await ticks(f.counter), stoppedAt, "the evaluation continued during a power pause");

  f.applyPowerPolicy(undefined);
  await until(async () => (await ticks(f.counter)) > stoppedAt, "the evaluation did not resume after power policy cleared");
  f.applyPowerPolicy(quietPolicy);
  await delay(180);
  await f.service.cancelRun({ runId: started.runId });
  await until(async () => (await f.service.getRun({ runId: started.runId }))?.status !== "running", "cancel did not stop a suspended evaluation");
  assert.equal((await f.service.getRun({ runId: started.runId }))?.status, "cancelled");
});
