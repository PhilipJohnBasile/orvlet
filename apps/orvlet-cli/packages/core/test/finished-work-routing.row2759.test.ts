// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/finished-work-routing.row2759.test.ts
// specs/finished-work-routing.md "In the app": the runtime records finished test-running turns and consults the store.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadRouting } from "../src/finished-work-routing/index.ts";
import { admitFinishedWorkRoutedTurn } from "../src/runtime/finished-work-routing.ts";
import {
  classifyFinishedWorkTaskKind,
  observeFinishedWorkToolResult,
  recordFinishedWorkTurn,
} from "../src/runtime/finished-work-recording.ts";

const commandResult = (exitCode: number, completedAt: number, category = "test") =>
  ({ completedAt: new Date(completedAt), performance: { detail: { kind: "command", command: { category, exitCode } } } }) as never;

function runtimeFor(root: string | undefined, extra: Record<string, unknown> = {}) {
  return {
    config: { finishedWorkRoutingRoot: root, ...extra },
    workspaceRoot: "/repo/a",
    turnNumber: 0,
    logger: undefined,
    modelCatalogPort: { listModels: () => [{ providerId: "local", modelId: "qwen" }, { providerId: "local", modelId: "flint" }] },
  } as never as Parameters<typeof recordFinishedWorkTurn>[0];
}

test("task kinds follow the shoot-out ids", () => {
  assert.equal(classifyFinishedWorkTaskKind("Please fix the crash in parser"), "fix-bug");
  assert.equal(classifyFinishedWorkTaskKind("write tests for the cache"), "write-tests");
  assert.equal(classifyFinishedWorkTaskKind("refactor the loader"), "refactor");
  assert.equal(classifyFinishedWorkTaskKind("hello"), "other");
  assert.equal(classifyFinishedWorkTaskKind("Please go ahead now: edit add.js, then run the tests"), "other", "a file name is not a verb");
  assert.equal(classifyFinishedWorkTaskKind("add a retry option to the client"), "add-feature");
});

test("a finished turn that ran tests is recorded; one that ran none is not", async () => {
  const root = await mkdtemp(join(tmpdir(), "fwr-"));
  try {
    const rt = runtimeFor(root) as never as { finishedWorkTurn?: unknown };
    (rt as { finishedWorkTurn: unknown }).finishedWorkTurn = { kind: "fix-bug", repo: "/repo/a", route: { engine: "local", model: "qwen" }, startedAt: 1_000, testRuns: 0, lastTestPassed: undefined, passedAfterSeconds: undefined };
    observeFinishedWorkToolResult(rt as never, commandResult(1, 3_000));
    observeFinishedWorkToolResult(rt as never, commandResult(0, 9_000));
    observeFinishedWorkToolResult(rt as never, commandResult(0, 9_500, "other"));
    await recordFinishedWorkTurn(rt as never, { toolCalls: 4, tokens: 100, now: () => 42 });
    const data = await loadRouting(root);
    assert.equal(data.history.length, 1);
    assert.deepEqual({ ...data.history[0], route: undefined }, { route: undefined, taskKind: "fix-bug", repo: "/repo/a", passed: true, secondsToPass: 8, toolCalls: 4, tokens: 100, at: 42, source: "finished" });
    (rt as { finishedWorkTurn: unknown }).finishedWorkTurn = { kind: "refactor", repo: "/repo/a", route: { engine: "local", model: "qwen" }, startedAt: 0, testRuns: 0, lastTestPassed: undefined, passedAfterSeconds: undefined };
    await recordFinishedWorkTurn(rt as never, { toolCalls: 1, tokens: 1 });
    assert.equal((await loadRouting(root)).history.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("without a routing root nothing is opened or recorded", async () => {
  const rt = runtimeFor(undefined);
  await admitFinishedWorkRoutedTurn(rt, { input: "fix bug", model: { providerId: "local", modelId: "qwen" } } as never);
  assert.equal((rt as never as { finishedWorkTurn?: unknown }).finishedWorkTurn, undefined);
});
