// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/eval-profile-bench.row1983.test.ts
// Pure parts of the measured tool-profile comparison (row 1983): schema sizes, the measured choice
// rule and writing the winner into the saved model config.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chooseMeasuredProfile, profileSchemaBytes, runToolProfileBench } from "../src/eval-profile-bench/runner.ts";
import { PROFILE_BENCH_TASKS } from "../src/eval-profile-bench/tasks.ts";
import { applyMeasuredToolProfile } from "../src/eval-profile-command.ts";

const cell = (profile: "bash-only" | "coding-agent", passed: number, promptTokens: number, schemaTokens = 100) => ({
  profile, schemaBytes: schemaTokens * 4, schemaTokens, tasks: 4, passed, successRate: passed / 4,
  promptTokens, completionTokens: 0, toolCalls: 0, requests: 0, elapsedMs: 0, perTask: [],
});

test("bash-only schema is far smaller and the task set is fixed", () => {
  assert.ok(profileSchemaBytes("bash-only") < profileSchemaBytes("coding-agent"));
  assert.deepEqual(PROFILE_BENCH_TASKS.map((task) => task.id), ["slugify", "cart", "ranges", "wordcount"]);
  for (const task of PROFILE_BENCH_TASKS) assert.equal(task.turns.length, 1);
});

test("the measured winner is higher success, then fewer total tokens", () => {
  assert.equal(chooseMeasuredProfile([cell("bash-only", 2, 1_000), cell("coding-agent", 3, 9_000)]).profile, "coding-agent");
  assert.equal(chooseMeasuredProfile([cell("bash-only", 3, 9_000), cell("coding-agent", 3, 1_000)]).profile, "coding-agent");
  assert.equal(chooseMeasuredProfile([cell("bash-only", 3, 1_000), cell("coding-agent", 3, 9_000)]).profile, "bash-only");
});

test("the winner is stored in the model config the editor reads", async () => {
  const home = await mkdtemp(join(tmpdir(), "profile-apply-"));
  const path = join(home, "v2", "provider_config.json");
  try {
    await (await import("node:fs/promises")).mkdir(join(home, "v2"), { recursive: true });
    await writeFile(path, JSON.stringify({ config: { modelConfigRules: { providerModelRules: [{ providerId: "local", modelId: "m", config: { properties: { contextWindow: 8192 } } }] } } }));
    const report = { format: "orvlet.tool-profile-bench" as const, version: 1 as const, model: "m", toolProfiles: [], chosen: "bash-only" as const, reason: "measured" };
    await applyMeasuredToolProfile({ report, providerId: "local", storageRoot: home });
    const stored = JSON.parse(await readFile(path, "utf8"));
    assert.equal(stored.config.modelConfigRules.providerModelRules[0].config.properties.toolProfile, "bash-only");
    assert.equal(stored.config.modelConfigRules.providerModelRules[0].config.properties.contextWindow, 8192);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the bench refuses a non-loopback endpoint", async () => {
  await assert.rejects(() => runToolProfileBench({ endpoint: "https://example.com/v1" }), /loopback/u);
});
