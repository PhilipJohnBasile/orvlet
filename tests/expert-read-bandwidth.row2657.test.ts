// Run with: pnpm exec tsx --test tests/expert-read-bandwidth.row2657.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
// @ts-expect-error plain ESM script
import { classifyTurn, measure } from "../scripts/measure-expert-read-bandwidth.mjs";

test("the earlier prefill study numbers classify as compute-bound, not disk-bound", () => {
  const turn = classifyTurn({ missGB: 284.5, turnSeconds: 821, gbPerSecond: 13.5 });
  assert.equal(turn.verdict, "compute-bound");
  assert.ok(turn.diskSeconds > 20 && turn.diskSeconds < 22, `~21 s of disk, got ${turn.diskSeconds}`);
  assert.ok(turn.impliedGBPerSecond < 0.4, "the implied 347 MB/s is far below the raw disk");
  assert.equal(classifyTurn({ missGB: 100, turnSeconds: 40, gbPerSecond: 3 }).verdict, "disk-bound");
  assert.equal(classifyTurn({ missGB: 100, turnSeconds: 120, gbPerSecond: 3 }).verdict, "mixed");
  assert.throws(() => classifyTurn({ missGB: 1, turnSeconds: 0, gbPerSecond: 1 }), RangeError);
});

test("a real cold random-read run on a temporary shard reports bandwidth with the cache bypassed", { skip: process.platform !== "darwin" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-readbench-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "model-00001.safetensors"), Buffer.alloc(64 * 1024 * 1024, 7));
  const report = measure(dir, { blockMB: 4, reads: 16, threads: 4, shards: 2 });
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0].cold, true);
  assert.equal(report.results[0].bytes, 16 * 4 * 1024 * 1024);
  assert.ok(report.medianGBPerSecond > 0);
});
