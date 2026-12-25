// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/prompt-progress.test.ts
// specs/provider-neutral-models.md "Waiting for the first token": prompt_progress chunks are read and
// throttled for the waiting row.
import assert from "node:assert/strict";
import test from "node:test";
import { createPromptProgressThrottle, readPromptProgress } from "../src/model/prompt-progress.ts";

test("prompt_progress chunks are read and malformed ones ignored", () => {
  assert.deepEqual(readPromptProgress({ choices: [], prompt_progress: { total: 2048, cache: 512, processed: 1024, time_ms: 40 } }), {
    processed: 1024,
    total: 2048,
    cached: 512,
  });
  assert.equal(readPromptProgress({ choices: [{ delta: { content: "hi" } }] }), undefined);
  assert.equal(readPromptProgress({ prompt_progress: { total: 0, processed: 0 } }), undefined);
  assert.equal(readPromptProgress({ prompt_progress: { total: 10, processed: 11 } }), undefined);
  assert.equal(readPromptProgress({ prompt_progress: { total: "10", processed: 1 } }), undefined);
  assert.equal(readPromptProgress(null), undefined);
});

test("the throttle passes the first, the complete and one report per interval", () => {
  const allow = createPromptProgressThrottle(250);
  assert.equal(allow({ processed: 0, total: 100, cached: 0 }, 0), true);
  assert.equal(allow({ processed: 10, total: 100, cached: 0 }, 100), false);
  assert.equal(allow({ processed: 20, total: 100, cached: 0 }, 260), true);
  assert.equal(allow({ processed: 100, total: 100, cached: 0 }, 270), true, "the complete report always passes");
});
