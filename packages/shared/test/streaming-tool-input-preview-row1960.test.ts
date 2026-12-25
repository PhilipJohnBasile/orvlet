// Run with: pnpm exec tsx --test packages/shared/test/streaming-tool-input-preview-row1960.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { buildOrvletStreamingToolInputPreview } from "../src/streaming-tool-input-preview.ts";

test("a partial MCP App tool argument with a custom name grows in the preview (row 1960)", () => {
  const full = JSON.stringify({ board: "alpha bravo charlie", note: "x\"y", n: 3, nested: { board: "no" } });
  const first = buildOrvletStreamingToolInputPreview(full.slice(0, 16));
  assert.deepEqual(first.input, { board: "alpha " });
  assert.equal(first.complete, false);
  const second = buildOrvletStreamingToolInputPreview(full.slice(0, 40));
  assert.equal((second.input as { board: string }).board, "alpha bravo charlie");
  const third = buildOrvletStreamingToolInputPreview(full.slice(0, full.indexOf("x") + 5)) as { input: Record<string, string> };
  assert.equal(third.input.note, "x\"y");
  assert.equal("nested" in third.input, false);
  assert.equal(buildOrvletStreamingToolInputPreview("{").input && Object.keys(buildOrvletStreamingToolInputPreview("{").input as object).length, 0);
});
