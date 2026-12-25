// Row 2743: stop and resume yields identical output to an uninterrupted run.
import assert from "node:assert/strict";
import test from "node:test";
import { runExtraction, splitWindows, type ExtractionCheckpoint } from "../src/windowed-extraction.js";

const windows = [...splitWindows("docA", "aaaa bbbb cccc dddd", 5), ...splitWindows("docB", "x1 x2 x3", 3)];
const generate = async (batch: { text: string }[]) => batch.map((w) => (w.text.trim() ? [`rec:${w.text.trim()}`] : []));

test("interrupted then resumed run equals uninterrupted run", async () => {
  const full = await runExtraction({ windows, batchSize: 2, generate, save: () => undefined });
  assert.equal(full.complete, true);
  let saved: ExtractionCheckpoint | undefined;
  const part = await runExtraction({ windows, batchSize: 2, generate, save: (c) => { saved = structuredClone(c); }, stopAfterBatches: 2 });
  assert.equal(part.complete, false);
  assert.equal(saved!.nextWindow, 4, "completed batches are checkpointed");
  const resumed = await runExtraction({ windows, batchSize: 2, generate, checkpoint: saved, save: () => undefined });
  assert.deepEqual(resumed.checkpoint, full.checkpoint);
  assert.ok(full.checkpoint.yieldBySource.docA! > 0 && full.checkpoint.yieldBySource.docB! > 0);
});
