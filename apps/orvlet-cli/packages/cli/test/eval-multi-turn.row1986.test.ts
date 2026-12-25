// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/eval-multi-turn.row1986.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MULTI_TURN_TASKS, buildMultiTurnReport, createDiskWorkspace, modelUser, referenceAgent, runMultiTurnTask, scriptedUser,
} from "../src/eval-multi-turn/index.ts";
import { runMultiTurnBench } from "../src/eval-sim-bench.ts";

async function run(taskIndex: number, agent: Parameters<typeof runMultiTurnTask>[2], user = scriptedUser) {
  const task = MULTI_TURN_TASKS[taskIndex]!;
  const ws = await createDiskWorkspace();
  try {
    return await runMultiTurnTask(task, user, agent, ws);
  } finally {
    await ws.dispose();
  }
}

test("reference agent passes every turn of every task", async () => {
  for (const [i, task] of MULTI_TURN_TASKS.entries()) {
    const result = await run(i, referenceAgent(task));
    assert.deepEqual(result.turns.map((t) => t.passed), task.turns.map(() => true), task.id);
    assert.equal(result.completed, true);
  }
});

test("an agent that ignores the correction fails on requested changes", async () => {
  const task = MULTI_TURN_TASKS[0]!;
  const result = await run(0, referenceAgent(task, { skipTurns: [2] }));
  const turn3 = result.turns[2]!;
  assert.equal(turn3.passed, false);
  assert.equal(turn3.tests.passed, false);
  assert.equal(turn3.requested.unwanted.length, 1);
  assert.equal(result.completed, false);
});

test("breaking an earlier feature in a scope change is a named regression", async () => {
  const task = MULTI_TURN_TASKS[0]!;
  const careless = `module.exports.unslugify = (s) => s.replace(/-/g, " ");\nmodule.exports.slugify = (s) => s;\n`;
  const result = await run(0, referenceAgent(task, { override: { 3: { "slug.js": careless } } }));
  const turn4 = result.turns[3]!;
  assert.equal(turn4.passed, false);
  assert.ok(turn4.regressions.includes("lowercases and hyphenates"));
  assert.equal(result.turns.slice(0, 3).every((t) => t.passed), true);
});

test("deleting a covered file counts as a regression", async () => {
  const task = MULTI_TURN_TASKS[1]!;
  const result = await run(1, referenceAgent(task, { override: { 2: { "cart.js": "module.exports.total = () => 0;\n" } } }));
  assert.equal(result.turns[2]!.passed, false);
  assert.ok(result.turns[2]!.regressions.length > 0);
});

test("model user rephrases; failed or empty output falls back to the script and is counted", async () => {
  const task = MULTI_TURN_TASKS[1]!;
  const seen: string[] = [];
  let n = 0;
  const user = modelUser(async () => {
    n++;
    if (n === 1) return "  Please add a SAVE10 coupon as { code }: ten percent off.  ";
    if (n === 2) throw new Error("model offline");
    return "";
  });
  const agent = referenceAgent(task);
  const spy = { act: async (m: string, w: Parameters<typeof agent.act>[1]) => (seen.push(m), agent.act(m, w)) };
  const result = await run(1, spy, user);
  assert.equal(seen[0], "Please add a SAVE10 coupon as { code }: ten percent off.");
  assert.equal(seen[1], task.turns[1]!.message);
  assert.deepEqual(result.turns.map((t) => t.userFallback), [false, true, true]);
  assert.equal(buildMultiTurnReport([result]).summary.userFallbacks, 2);
});

test("bench report and workspace cleanup", async () => {
  const report = await runMultiTurnBench();
  assert.equal(report.format, "orvlet.multi-turn-bench");
  assert.equal(report.summary.completedTasks, MULTI_TURN_TASKS.length);
  assert.equal(report.summary.turnPassRate, 1);
  assert.equal(report.summary.regressions, 0);
  const ws = await createDiskWorkspace();
  await ws.write({ "a.txt": "x" });
  await assert.rejects(() => ws.write({ "../escape.txt": "x" }), /escapes/u);
  await ws.dispose();
  assert.equal(await ws.read("a.txt"), undefined);
});

test("CLI writes the report", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mt-cli-"));
  try {
    const { runEvalCommand } = await import("../src/eval-command.ts");
    let out = "";
    const ctx = { stdout: { write: (s: string) => ((out += s), true) }, stderr: { write: () => true } } as never;
    const code = await runEvalCommand(ctx, ["--multi-turn-bench", "--cwd", dir, "--json"], { cwd: () => dir } as never);
    assert.equal(code, 0, out);
    const report = JSON.parse(await readFile(join(dir, "multi-turn-bench.json"), "utf8"));
    assert.equal(report.summary.turnPassRate, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
