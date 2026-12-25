// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 1635: the GRPO-trained vision-language adapter is applied by the REAL native Orvlet Engine as a
// load setting (`load {model, adapter}`) for image chat, with no fused copy: the base model folder is
// the only model, the adapter stays mlx-vlm's bundle with Main's `.orvlet-vlm-adapter.json` (written
// by Main's own `writeVisionAdapterRecord`), and the same held-out image questions are asked through
// /v1/chat/completions with and without it. Opt-in, nothing is downloaded:
//   ORVLET_ROW1635_MODELS=<folder holding the base model folder> ORVLET_ROW1635_BASE=<base folder name>
//   ORVLET_ROW1635_ADAPTER=<trained adapter folder: adapters.safetensors + adapter_config.json>
//   ORVLET_ROW1635_DATA=<fixture folder> [ORVLET_ENGINE_TEST_BINARY=<orvlet-engine>] [ORVLET_ROW1635_OUT=<json>]
//   pnpm exec tsx --test tests/vlm-adapter-engine-chat-row1635.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { writeVisionAdapterRecord } from "../packages/desktop/src/main/training/trainingVisionAdapterRecord.ts";

const models = process.env.ORVLET_ROW1635_MODELS;
const baseName = process.env.ORVLET_ROW1635_BASE;
const adapterSource = process.env.ORVLET_ROW1635_ADAPTER;
const data = process.env.ORVLET_ROW1635_DATA;
const out = process.env.ORVLET_ROW1635_OUT;
const limit = Number(process.env.ORVLET_ROW1635_LIMIT ?? 30);
const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/resources/orvlet-engine/orvlet-engine");
const TOKEN = "d6".repeat(32);
const ADAPTER_ID = "counting-grpo-row1635";
const skip = !models || !baseName || !adapterSource || !data ? "set ORVLET_ROW1635_MODELS, _BASE, _ADAPTER and _DATA" : !existsSync(binary) ? `no engine binary at ${binary}` : false;

type Engine = Awaited<ReturnType<typeof startOrvletEngineProcess>>;
const normalize = (text: string) => text.normalize("NFKC").toLowerCase().split(/\s+/u).filter(Boolean).join(" ");
const log = (value: unknown) => console.log("[row1635-adapter] " + JSON.stringify(value));

async function ask(engine: Engine, model: string, question: string, png: Buffer): Promise<{ status: number; answer: string; error?: string }> {
  const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({
      model, max_tokens: 8, temperature: 0,
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }, { type: "text", text: question }] }],
    }),
  });
  const json = (await response.json()) as { choices?: { message?: { content?: string } }[]; error?: { message?: string } };
  return { status: response.status, answer: json.choices?.[0]?.message?.content ?? "", ...(json.error?.message ? { error: json.error.message } : {}) };
}

test("the real engine applies a vision-language LoRA adapter for image chat without a fused copy", { skip, timeout: 1_200_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-row1635-adapter-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const adaptersDirectory = join(state, "adapters");
  const adapterFolder = join(adaptersDirectory, ADAPTER_ID);
  await cp(adapterSource!, adapterFolder, { recursive: true });
  const engine = await startOrvletEngineProcess({
    executablePath: binary, token: TOKEN,
    engineOptions: { modelsDirectory: models!, stateDirectory: join(state, "engine"), adaptersDirectory, promptReuse: false, idleUnloadSeconds: 0, presets: [] },
    logger: { info() {}, warn() {} }, startTimeoutMs: 60_000,
  });
  t.after(() => engine.stop());
  const listing = (await engine.request("listModels", { refresh: true }, { timeoutMs: 120_000 })) as { id: string; path?: string }[];
  const base = listing.find((model) => model.path?.endsWith(`/${baseName}`) || model.id.endsWith(baseName!))?.id;
  assert.ok(base, "the engine lists the base model folder");
  const modelFolders = (await readdir(models!)).filter((name) => !name.startsWith("."));
  log({ check: "listing", base, modelFolders, adapter: ADAPTER_ID });

  // Main's record names the engine id of the base; the engine checks the weights' SHA-256 against it.
  const record = await writeVisionAdapterRecord(adapterFolder, { id: ADAPTER_ID, name: "Counting GRPO", baseModel: base, method: "grpo", evaluationPassed: true, createdAt: Date.now() });
  const weightsSHA256 = createHash("sha256").update(readFileSync(join(adapterFolder, "adapters.safetensors"))).digest("hex");
  assert.equal(record.adapterSHA256, weightsSHA256);
  log({ check: "record", record });

  const rows = readFileSync(join(data!, "eval.jsonl"), "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { id: string; image: string; prompt: string; answer: string }).slice(0, limit);
  const results: Record<string, { correct: number; answers: string[]; loadMs: number; status?: unknown }> = {};
  for (const [label, settings] of [["base", { model: base }], ["adapter", { model: base, adapter: ADAPTER_ID }]] as const) {
    const started = Date.now();
    await engine.request("load", settings, { timeoutMs: 300_000 });
    const loadMs = Date.now() - started;
    const status = (await engine.request("status", undefined, { timeoutMs: 30_000 })) as { model?: { id?: string; adapter?: unknown; adapters?: unknown } };
    log({ check: "loaded", label, loadMs, model: status.model?.id, adapter: status.model?.adapter ?? null, adapters: status.model?.adapters ?? null });
    if (label === "adapter") assert.equal(status.model?.adapter, ADAPTER_ID, "status names the applied adapter");
    else assert.ok(!status.model?.adapter, "the base load has no adapter");
    const tally = { correct: 0, answers: [] as string[], loadMs, status: status.model };
    for (const row of rows) {
      const reply = await ask(engine, base, row.prompt, readFileSync(join(data!, row.image)));
      assert.equal(reply.status, 200, reply.error);
      const correct = normalize(reply.answer) === normalize(row.answer);
      if (correct) tally.correct += 1;
      tally.answers.push(reply.answer);
      log({ check: "chat", model: label, id: row.id, expected: row.answer, answer: reply.answer, correct });
    }
    results[label] = tally;
  }

  // A changed adapter file is refused at the next load (checksum against Main's record). An identical
  // load of the resident model is a no-op, so the model is unloaded first.
  await engine.request("unload", undefined, { timeoutMs: 60_000 });
  await writeFile(join(adapterFolder, "adapters.safetensors"), Buffer.concat([readFileSync(join(adapterFolder, "adapters.safetensors")), Buffer.from([0])]));
  const tampered = await engine.request("load", { model: base, adapter: ADAPTER_ID }, { timeoutMs: 120_000 }).then(() => "loaded", (error: unknown) => String(error));
  log({ check: "tampered", result: tampered });
  assert.match(tampered, /changed after training|checksum/u);

  const changed = results.base!.answers.filter((answer, index) => answer !== results.adapter!.answers[index]).length;
  const summary = { check: "summary", questions: rows.length, base: results.base!.correct, adapter: results.adapter!.correct, answersThatChanged: changed, loadMs: { base: results.base!.loadMs, adapter: results.adapter!.loadMs } };
  log(summary);
  if (out) await writeFile(out, JSON.stringify({ ...summary, record, results }, null, 2));
  assert.ok(changed > 0, "the adapter changes the model's image answers (it is applied, not ignored)");
  assert.ok(results.adapter!.correct > results.base!.correct, "the adapted model answers more held-out image questions than its base");
});
