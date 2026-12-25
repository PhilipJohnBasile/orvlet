import assert from "node:assert/strict";
import { test } from "node:test";
import { timelineMarkerPayloadSchema } from "../src/orvlet-protocol-v4/rows.js";
import { OUTPUT_LIMIT_CONTINUE_PROMPT, isOutputLimitFinish } from "../src/task-routing.js";

test("output-limit finish reasons are classified", () => {
  for (const reason of ["length", "max_tokens", "MAX-TOKENS", "max_output_tokens", " model_length "]) {
    assert.equal(isOutputLimitFinish(reason), true, reason);
  }
  for (const reason of [undefined, "stop", "tool-calls", "content-filter", "refusal"]) {
    assert.equal(isOutputLimitFinish(reason), false, String(reason));
  }
});

test("outputLimit marker parses and rejects bad token counts", () => {
  assert.deepEqual(timelineMarkerPayloadSchema.parse({ type: "outputLimit", outputTokens: 4096 }), { type: "outputLimit", outputTokens: 4096 });
  assert.equal(timelineMarkerPayloadSchema.safeParse({ type: "outputLimit", outputTokens: -1 }).success, false);
  assert.equal(OUTPUT_LIMIT_CONTINUE_PROMPT, "Continue from where you stopped.");
});
