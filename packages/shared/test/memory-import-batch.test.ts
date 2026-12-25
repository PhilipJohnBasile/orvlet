// Row 2520: resumable batch memory import. Run: node --import tsx --test packages/shared/test/memory-import-batch.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createMemoryImportJob, memoryImportProgress, memoryImportView, parseMemoryImportJob, retryMemoryImportItems, runMemoryImportJob,
} from "../src/memory-import-batch.ts";

test("views: empty, building, running, needs-retry, done", async () => {
  assert.equal(memoryImportView(undefined), "empty");
  assert.equal(memoryImportView(createMemoryImportJob([]), true), "building");
  const job = createMemoryImportJob(["a", "b"], { maxAttempts: 1 });
  assert.equal(memoryImportView(job), "running");
  await runMemoryImportJob(job, async (t) => { if (t === "b") throw new Error("boom"); });
  assert.equal(memoryImportView(job), "needs-retry");
  retryMemoryImportItems(job, "m1");
  await runMemoryImportJob(job, async () => {});
  assert.equal(memoryImportView(job), "done");
});

test("batches, retries within an item, per-item failure, checkpoint to disk, resume after interruption", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "mi-")), "job.json");
  const texts = Array.from({ length: 7 }, (_, i) => `t${i}`);
  const job = createMemoryImportJob(texts, { batchSize: 3, maxAttempts: 2 });
  const saved: string[] = [];
  const flaky = new Map<string, number>([["t1", 1]]); // fails once, then succeeds
  const abort = { aborted: false };
  let checkpoints = 0;
  await runMemoryImportJob(job, async (t) => {
    if (t === "t4") throw new Error("always");
    const left = flaky.get(t) ?? 0;
    if (left > 0) { flaky.set(t, left - 1); throw new Error("flaky"); }
    saved.push(t);
  }, { signal: abort, onCheckpoint: (j) => { checkpoints++; writeFileSync(file, JSON.stringify(j)); abort.aborted = checkpoints === 1; } });
  assert.equal(checkpoints, 1); // interrupted after the first batch
  assert.deepEqual(memoryImportProgress(job), { saved: 3, failed: 0, pending: 4, total: 7 });
  const resumed = parseMemoryImportJob(readFileSync(file, "utf8"))!;
  await runMemoryImportJob(resumed, async (t) => { if (t === "t4") throw new Error("always"); saved.push(t); }, { onCheckpoint: (j) => writeFileSync(file, JSON.stringify(j)) });
  assert.equal(new Set(saved).size, saved.length); // nothing saved twice
  assert.deepEqual(memoryImportProgress(resumed), { saved: 6, failed: 1, pending: 0, total: 7 });
  assert.equal(resumed.items[4]!.error, "always");
  assert.equal(retryMemoryImportItems(resumed, "m4"), 1);
  await runMemoryImportJob(resumed, async (t) => { saved.push(t); });
  assert.equal(memoryImportView(resumed), "done");
});

test("malformed persisted state is rejected", () => {
  assert.equal(parseMemoryImportJob("{"), undefined);
  assert.equal(parseMemoryImportJob('{"version":2,"items":[]}'), undefined);
});
