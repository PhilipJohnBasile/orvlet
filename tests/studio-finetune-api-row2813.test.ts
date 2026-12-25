// Row 2813: status and parameter mapping (the server is covered in tests/studio-finetune-api-server-row2813.test.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { mapOpenAiHyperparameters, openAiError, openAiStatus } from "../packages/shared/src/train-and-export/index.ts";

test("states map to OpenAI statuses", () => {
  assert.deepEqual(["queued", "running", "paused", "completed", "stopped", "failed", "interrupted"].map(openAiStatus), ["queued", "running", "running", "succeeded", "cancelled", "failed", "failed"]);
});

test("epochs over the file's examples, batch size and a multiplier on 1e-4", () => {
  assert.deepEqual(mapOpenAiHyperparameters(undefined, 40), { iterations: 30, batchSize: 4, learningRate: 1e-4, epochs: 3 });
  assert.deepEqual(mapOpenAiHyperparameters({ n_epochs: 2, batch_size: 8, learning_rate_multiplier: 2 }, 80), { iterations: 20, batchSize: 8, learningRate: 2e-4, epochs: 2 });
  assert.equal(mapOpenAiHyperparameters({ n_epochs: "auto", batch_size: 999, learning_rate_multiplier: 1000 }, 10).learningRate, 0.0005);
  assert.equal(mapOpenAiHyperparameters({ batch_size: 999 }, 10).batchSize, 16);
});

test("errors have OpenAI's shape", () => {
  assert.deepEqual(openAiError("No such file", "invalid_request_error", "file_not_found"), { error: { message: "No such file", type: "invalid_request_error", param: null, code: "file_not_found" } });
});
