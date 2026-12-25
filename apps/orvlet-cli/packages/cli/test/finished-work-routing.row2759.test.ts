import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseRoute, routeKey, runRouteCommand, shootoutToFinished, type FinishedTask, type Route } from "../src/finished-work-routing/index.ts";

const A: Route = { engine: "llama.cpp", model: "qwen3-8b", quant: "q4_k_m" };
const B: Route = { engine: "orvlet-engine", model: "flint-int4" };
const task = (route: Route, passed: boolean, seconds: number | null, over: Partial<FinishedTask> = {}): FinishedTask => ({ route, taskKind: "fix-bug", repo: "/r", passed, secondsToPass: seconds, toolCalls: 3, tokens: 1000, at: 1, source: "finished", ...over });

test("a fast flaky route loses to a steady one (median time divided by pass rate)", () => {
  const history = [task(A, true, 20), task(A, false, null), task(A, false, null), task(A, true, 22), task(B, true, 35), task(B, true, 38), task(B, true, 36), task(B, true, 40)];
  const choice = chooseRoute({ taskKind: "fix-bug", repo: "/r", history, pins: [] });
  assert.equal(routeKey(choice.route!), routeKey(B));
  assert.equal(choice.source, "finished-repo");
  assert.match(choice.reason, /flint-int4/u);
  assert.match(choice.reason, /Next best/u);
});

test("pins beat evidence, an override beats a pin, and learning never changes a pin", () => {
  const history = [task(B, true, 30), task(B, true, 31)];
  const pins = [{ route: A, taskKind: "fix-bug" }];
  assert.equal(routeKey(chooseRoute({ taskKind: "fix-bug", repo: "/r", history, pins }).route!), routeKey(A));
  assert.match(chooseRoute({ taskKind: "fix-bug", repo: "/r", history, pins }).reason, /Pinned by you/u);
  assert.equal(chooseRoute({ taskKind: "fix-bug", repo: "/r", history, pins, override: B }).source, "override");
  assert.equal(chooseRoute({ taskKind: "refactor", repo: "/r", history, pins }).source, "none");
});

test("the repo pin is more specific than a kind pin; shoot-out evidence is the cold start only", () => {
  const pins = [{ route: A, taskKind: "fix-bug" }, { route: B, repo: "/r", taskKind: "fix-bug" }];
  assert.equal(routeKey(chooseRoute({ taskKind: "fix-bug", repo: "/r", history: [], pins }).route!), routeKey(B));
  const cold = [task(A, true, 50, { source: "shootout", repo: "built-in" })];
  assert.equal(chooseRoute({ taskKind: "fix-bug", repo: "/r", history: cold, pins: [] }).source, "shootout");
  const learned = [...cold, task(B, true, 10), task(B, true, 12)];
  const choice = chooseRoute({ taskKind: "fix-bug", repo: "/other", history: learned, pins: [] });
  assert.equal(choice.source, "finished-kind");
  assert.equal(routeKey(choice.route!), routeKey(B));
  assert.equal(chooseRoute({ taskKind: "fix-bug", repo: "/r", history: [], pins: [] }).route, null);
});

test("a single finished sample is not enough, and a route that never passed is not chosen", () => {
  assert.equal(chooseRoute({ taskKind: "fix-bug", repo: "/r", history: [task(A, true, 5)], pins: [] }).source, "none");
  assert.equal(chooseRoute({ taskKind: "fix-bug", repo: "/r", history: [task(A, false, null), task(A, false, null)], pins: [] }).source, "none");
});

test("record, import-shootout, pin and explain through the command", async () => {
  const dir = await mkdtemp(join(tmpdir(), "route-test-"));
  const lines: string[] = [];
  const ctx = { stdout: { write: (t: string) => lines.push(t) }, stderr: { write: (t: string) => lines.push(`ERR ${t}`) } } as never;
  const run = (...args: string[]) => runRouteCommand(ctx, args, { storageRoot: dir, cwd: () => "/repo", now: () => 7 });
  try {
    assert.equal(await run("record", "--task-kind", "fix-bug", "--repo", "/repo", "--engine", "e", "--model", "m1", "--seconds", "12"), 0);
    assert.equal(await run("record", "--task-kind", "fix-bug", "--repo", "/repo", "--engine", "e", "--model", "m1", "--seconds", "14"), 0);
    assert.equal(await run("record", "--task-kind", "fix-bug", "--repo", "/repo", "--engine", "e", "--model", "m2", "--failed"), 0);
    assert.equal(await run("record", "--task-kind", "fix-bug", "--repo", "/repo", "--engine", "e", "--model", "m2", "--failed"), 0);
    lines.length = 0;
    assert.equal(await run("explain", "--task-kind", "fix-bug", "--repo", "/repo", "--json"), 0);
    assert.equal(JSON.parse(lines[0]!).route, "e/m1");
    assert.equal(await run("pin", "--engine", "e", "--model", "m2", "--task-kind", "fix-bug"), 0);
    lines.length = 0;
    await run("explain", "--task-kind", "fix-bug", "--repo", "/repo", "--json");
    assert.equal(JSON.parse(lines[0]!).source, "pin");
    assert.equal(await run("unpin", "--task-kind", "fix-bug"), 0);
    assert.equal(await run("bogus"), 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a shoot-out report becomes cold-start evidence", () => {
  const records = shootoutToFinished({ repo: "built-in", models: [{ model: "m", engine: "x", tasks: [{ task: "fix-bug", passed: true, secondsToPass: 9, toolCalls: 2, tokens: 5 }] }] }, { engine: "fallback" }, 3);
  assert.deepEqual(records.map((r) => [r.route.engine, r.source, r.taskKind]), [["x", "shootout", "fix-bug"]]);
});
