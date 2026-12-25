// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 1635: the GRPO-trained vision-language adapter, fused into a copy of its base model
// (packages/desktop/native/train-worker/tests/fuse_vlm_grpo_row1635.py), answers image questions in a
// real chat request to the REAL native Orvlet Engine (/v1/chat/completions with an image), next to the
// unchanged base model. Opt-in, nothing is downloaded:
//   ORVLET_ROW1635_MODELS=<folder holding the base and the fused model folders> ORVLET_ROW1635_BASE=<base folder name>
//   ORVLET_ROW1635_FUSED=<fused folder name> ORVLET_ROW1635_DATA=<fixture folder> [ORVLET_ENGINE_TEST_BINARY=<orvlet-engine>]
//   pnpm exec tsx --test tests/vlm-grpo-engine-chat-row1635.test.ts
// Results are printed as one `[row1635]` JSON line per question.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const models = process.env.ORVLET_ROW1635_MODELS;
const baseName = process.env.ORVLET_ROW1635_BASE;
const fusedName = process.env.ORVLET_ROW1635_FUSED;
const data = process.env.ORVLET_ROW1635_DATA;
const limit = Number(process.env.ORVLET_ROW1635_LIMIT ?? 30);
const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/resources/orvlet-engine/orvlet-engine");
const TOKEN = "d5".repeat(32);
const skip = !models || !baseName || !fusedName || !data ? "set ORVLET_ROW1635_MODELS, _BASE, _FUSED and _DATA" : !existsSync(binary) ? `no engine binary at ${binary}` : false;

type Engine = Awaited<ReturnType<typeof startOrvletEngineProcess>>;
const normalize = (text: string) => text.normalize("NFKC").toLowerCase().split(/\s+/u).filter(Boolean).join(" ");

async function ask(engine: Engine, model: string, question: string, png: Buffer): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({
      model, max_tokens: 8, temperature: 0,
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }, { type: "text", text: question }] }],
    }),
  });
  const json = (await response.json()) as { choices?: { message?: { content?: string } }[] };
  assert.equal(response.status, 200, JSON.stringify(json));
  return json.choices?.[0]?.message?.content ?? "";
}

test("the GRPO-trained model answers image questions in a real engine chat next to its base model", { skip, timeout: 1_200_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-row1635-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const engine = await startOrvletEngineProcess({
    executablePath: binary, token: TOKEN,
    engineOptions: { modelsDirectory: models!, stateDirectory: state, promptReuse: false, idleUnloadSeconds: 0, presets: [] },
    logger: { info() {}, warn() {} }, startTimeoutMs: 60_000,
  });
  t.after(() => engine.stop());
  const listing = (await engine.request("listModels", { refresh: true }, { timeoutMs: 120_000 })) as { id: string; path?: string }[];
  const find = (name: string) => listing.find((model) => model.path?.endsWith(`/${name}`) || model.id.endsWith(name))?.id;
  const base = find(baseName!);
  const fused = find(fusedName!);
  console.log("[row1635] " + JSON.stringify({ check: "listing", base, fused, ids: listing.map((model) => model.id) }));
  assert.ok(base && fused, "the engine lists both model folders");
  const rows = readFileSync(join(data!, "eval.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { id: string; image: string; prompt: string; answer: string }).slice(0, limit);
  const score: Record<string, number> = { base: 0, fused: 0 };
  for (const [label, model] of [["base", base], ["fused", fused]] as const) {
    await engine.request("load", { model }, { timeoutMs: 300_000 });
    for (const row of rows) {
      const answer = await ask(engine, model, row.prompt, readFileSync(join(data!, row.image)));
      const correct = normalize(answer) === normalize(row.answer);
      if (correct) score[label]! += 1;
      console.log("[row1635] " + JSON.stringify({ check: "chat", model: label, id: row.id, expected: row.answer, answer, correct }));
    }
  }
  console.log("[row1635] " + JSON.stringify({ check: "summary", questions: rows.length, base: score.base, fused: score.fused }));
  assert.ok(score.fused! > 0, "the trained model answers image questions in chat");
});
