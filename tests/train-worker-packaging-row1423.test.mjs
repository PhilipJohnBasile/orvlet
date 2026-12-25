// The packaged app ships every Python module the Train and export worker imports
// (specs/train-and-export.md; row 1423's held-out evaluation lives in its own module).
// Run with: pnpm exec tsx --test tests/train-worker-packaging-row1423.test.mjs
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import builderConfig from "../packages/desktop/electron-builder.config.js";

const workerDirectory = new URL("../packages/desktop/native/train-worker/", import.meta.url).pathname;

function shipped(filter) {
  const patterns = filter.map((pattern) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, "[^/]*")}$`, "u"));
  return readdirSync(workerDirectory).filter((name) => patterns.some((pattern) => pattern.test(name)));
}

test("every orvlet_* module reachable from orvlet_train.py is in the packaged train-worker resource", () => {
  const entry = builderConfig.extraResources.find((item) => item.to === "train-worker");
  assert.ok(entry, "the train worker is packaged");
  const files = new Set(shipped(entry.filter));
  const pending = ["orvlet_train.py"];
  const reached = new Set();
  while (pending.length) {
    const name = pending.pop();
    if (reached.has(name)) continue;
    reached.add(name);
    const source = readFileSync(join(workerDirectory, name), "utf8");
    for (const match of source.matchAll(/^\s*(?:from|import)\s+(orvlet_[A-Za-z0-9_]+)/gmu)) pending.push(`${match[1]}.py`);
  }
  assert.ok(reached.has("orvlet_training_evaluation_v153_row1423.py"), "Fuse and GGUF export import the held-out evaluator");
  for (const name of reached) assert.ok(files.has(name), `${name} is packaged`);
  for (const name of files) assert.ok(!name.startsWith("test_"), `${name}: tests are not packaged`);
});

test("the distributed rank modules (row 1563) are packaged with the train worker, including the module the rank imports", () => {
  const entry = builderConfig.extraResources.find((item) => item.to === "train-worker");
  const files = new Set(shipped(entry.filter));
  const pending = ["orvlet_distributed_rank_row1563.py"];
  const reached = new Set();
  while (pending.length) {
    const name = pending.pop();
    if (reached.has(name)) continue;
    reached.add(name);
    const source = readFileSync(join(workerDirectory, name), "utf8");
    for (const match of source.matchAll(/^\s*(?:from|import)\s+(orvlet_[A-Za-z0-9_]+)/gmu)) pending.push(`${match[1]}.py`);
  }
  assert.ok(reached.has("orvlet_distributed_sft_row1563.py") && reached.has("orvlet_train.py"));
  for (const name of reached) assert.ok(files.has(name), `${name} is packaged`);
});

test("the runner-side files (rows 1554, 1559, 1562) are packaged: the supervisor, the teacher relay and client, and the image trainer", () => {
  const entry = builderConfig.extraResources.find((item) => item.to === "train-worker");
  const files = new Set(shipped(entry.filter));
  for (const name of ["orvlet_runner_job.py", "orvlet_teacher_relay.py", "orvlet_teacher_endpoint.py", "orvlet_diffusion_lora_torch.py"]) assert.ok(files.has(name), `${name} is packaged`);
});
