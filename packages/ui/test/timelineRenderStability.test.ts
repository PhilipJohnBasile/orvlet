// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/timelineRenderStability.test.ts
// specs/timeline-render-stability.md
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { computeLaterTurns, reuseLaterTurns } from "../src/v4/editScope.js";

const run = promisify(execFile);

test("later-turn scopes keep their object identity while another turn streams", () => {
  const turn = (turnId: string, isRunning = false) => ({ turnId, header: {} as never, isRunning });
  const first = computeLaterTurns([turn("a"), turn("b"), turn("c", true)], false);
  const second = reuseLaterTurns(first, computeLaterTurns([turn("a"), turn("b"), turn("c", true)], false));
  for (const id of ["a", "b", "c"]) assert.equal(second.get(id), first.get(id), id);
  const finished = reuseLaterTurns(second, computeLaterTurns([turn("a"), turn("b"), turn("c")], false));
  assert.notEqual(finished.get("a"), first.get("a"), "a changed entry is replaced");
  assert.equal(finished.get("a")?.running, false);
});

test("old turns do not re-render while the last turn streams (120-turn transcript)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-render-"));
  const json = join(dir, "report.json");
  await run("pnpm", ["perf:render", "--", "--runs", "1", "--scenario", "long-transcript", "--json", json], {
    cwd: new URL("..", import.meta.url).pathname,
    timeout: 240000,
  });
  const report = JSON.parse(await readFile(json, "utf8")) as {
    results: { "long-transcript": Array<{ oldTurnRendersPerCommit: number[] }> };
  };
  const perCommit = report.results["long-transcript"][0]!.oldTurnRendersPerCommit;
  // The last commit completes the turn: older turns legitimately see the "a later turn is running" flag clear.
  const streaming = perCommit.slice(0, -1);
  assert.ok(streaming.length >= 5, "the replay streamed several commits");
  for (const [index, renders] of streaming.entries()) {
    assert.ok(renders === 0, `commit ${index} re-rendered ${renders} old TurnRow components (expected 0)`);
  }
});
