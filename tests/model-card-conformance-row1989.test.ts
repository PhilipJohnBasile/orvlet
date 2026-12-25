// Row 1989 (specs/engine-model-tuning.md, "Model-card conformance check"): fixture model folders only.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readModelCardFromFolder } from "../packages/desktop/src/main/orvletEngineModelCard.ts";
import { checkModelCardConformance } from "../packages/shared/src/model-card-conformance.ts";

async function folder(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "card-"));
  await mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
  return dir;
}

const QWEN = {
  "generation_config.json": JSON.stringify({ temperature: 0.6, top_p: 0.95, top_k: 20, do_sample: true }),
  "config.json": JSON.stringify({ model_type: "qwen3" }),
  "tokenizer_config.json": JSON.stringify({ chat_template: "{{ a }}  {{ b }}" }),
};

test("reads card values from a fixture folder and drops bad values", async () => {
  const dir = await folder(QWEN);
  const bad = await folder({ "generation_config.json": JSON.stringify({ temperature: 9, top_p: "x", top_k: 1.5 }), "config.json": "{" });
  const empty = await folder({});
  try {
    assert.deepEqual(await readModelCardFromFolder(dir), {
      temperature: 0.6, topP: 0.95, topK: 20, modelType: "qwen3", chatTemplate: "{{ a }}  {{ b }}",
    });
    assert.deepEqual(await readModelCardFromFolder(bad), {});
    assert.deepEqual(await readModelCardFromFolder(empty), {});
  } finally {
    await Promise.all([dir, bad, empty].map((d) => rm(d, { recursive: true, force: true })));
  }
});

test("a Qwen3 thinking model with low temperature warns and offers the card defaults", async () => {
  const dir = await folder(QWEN);
  try {
    const card = await readModelCardFromFolder(dir);
    const result = checkModelCardConformance({ modelName: "Qwen3-8B", card, effective: { temperature: 0.1, topP: 0.95, topK: 20 } });
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0]?.id, "thinking-low-temperature");
    assert.equal(result.findings[0]?.severity, "warning");
    assert.deepEqual(result.applicable, { temperature: 0.6 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("matching values and cards without values stay silent; non-thinking differences are information", () => {
  const card = { temperature: 0.6, topP: 0.95, topK: 20, modelType: "qwen3" };
  assert.deepEqual(checkModelCardConformance({ modelName: "Qwen3-8B", card, effective: { temperature: 0.6, topP: 0.95, topK: 20 } }), { findings: [] });
  assert.deepEqual(checkModelCardConformance({ modelName: "Qwen3-8B", card: {}, effective: { temperature: 0.1 } }), { findings: [] });
  const other = checkModelCardConformance({ modelName: "llama-3", card: { temperature: 0.6 }, effective: { temperature: 0.1 } });
  assert.equal(other.findings[0]?.severity, "info");
});

test("a differing chat template is reported as information, whitespace ignored", () => {
  const card = { chatTemplate: "{{ a }}  {{ b }}" };
  assert.deepEqual(checkModelCardConformance({ modelName: "m", card, effective: {}, effectiveChatTemplate: "{{ a }} {{ b }}" }).findings, []);
  const result = checkModelCardConformance({ modelName: "m", card, effective: {}, effectiveChatTemplate: "other" });
  assert.equal(result.findings[0]?.id, "chat-template");
});
