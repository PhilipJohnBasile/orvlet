import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTaskPresetStore } from "../src/task-tuning/taskPresetStore.js";

const preset = (over: Record<string, unknown> = {}) => ({
  version: 1 as const, modelKey: "/models/a", task: "reasoning" as const, knobs: { temperature: 0.6 }, reason: "speed" as const,
  baselinePassRate: 0.8, presetPassRate: 0.9, baselineTokensPerSecond: 40, presetTokensPerSecond: 52, budgetSeconds: 900,
  engineVersion: "1", modelSignature: "sig", createdAt: 1, ...over,
});
const current = { engineVersion: "1", modelSignature: "sig" };

test("save, load, list and remove with private files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-presets-"));
  const store = createTaskPresetStore(join(dir, "presets"));
  await store.save(preset());
  await store.save(preset({ task: "coding", knobs: { topK: 20 } }));
  assert.equal((await store.load("/models/a", "reasoning"))?.knobs.temperature, 0.6);
  assert.equal((await store.list("/models/a")).length, 2);
  assert.equal(await store.load("/models/b", "reasoning"), undefined);
  const files = await readdir(join(dir, "presets"));
  assert.equal(files.length, 2);
  assert.equal((await stat(join(dir, "presets", files[0]!))).mode & 0o777, 0o600);
  await store.remove("/models/a", "coding");
  assert.equal((await store.list("/models/a")).length, 1);
  await rm(dir, { recursive: true });
});

test("resolve skips stale presets, empty presets and corrupt files; save rejects invalid ones", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-presets-"));
  const store = createTaskPresetStore(dir);
  await store.save(preset());
  assert.ok(await store.resolve("/models/a", "reasoning", current));
  assert.equal(await store.resolve("/models/a", "reasoning", { ...current, engineVersion: "2" }), undefined, "engine changed");
  assert.equal(await store.resolve("/models/a", "reasoning", { ...current, modelSignature: "other" }), undefined, "model files changed");
  await store.save(preset({ task: "chat", knobs: {}, reason: "defaults" }));
  assert.equal(await store.resolve("/models/a", "chat", current), undefined, "defaults preset applies nothing");
  const [file] = (await readdir(dir)).filter((name) => name.endsWith("reasoning.json"));
  await writeFile(join(dir, file!), "{not json");
  assert.equal(await store.load("/models/a", "reasoning"), undefined);
  await assert.rejects(store.save(preset({ knobs: { temperature: 9 } })));
  await rm(dir, { recursive: true });
});
