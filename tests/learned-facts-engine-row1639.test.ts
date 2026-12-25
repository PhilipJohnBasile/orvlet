// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Learned facts (row 1639) served by the REAL native Orvlet Engine: the composed learned-facts adapter
// written by `orvlet_train.py facts learn` loads through the engine's ordinary adapter load setting and
// answers a fact's check questions over /v1/chat/completions; the base model (no adapter) does not.
// Opt-in, nothing is downloaded:
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home holding the model> ORVLET_ROW1639_ADAPTERS=<adapters folder> \
//   ORVLET_ROW1639_ADAPTER=learned-facts ORVLET_ROW1639_CASES=<cases.json> \
//   [ORVLET_ENGINE_TEST_BINARY=<orvlet-engine>] pnpm exec tsx --test tests/learned-facts-engine-row1639.test.ts
// cases.json: {"model": "<catalog id>", "recall": [{"question", "answer"}], "probes": [{"question", "baseAnswer"}]}
// Results are printed as one `[row1639]` JSON line per check.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const home = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
const adapters = process.env.ORVLET_ROW1639_ADAPTERS;
const adapter = process.env.ORVLET_ROW1639_ADAPTER ?? "learned-facts";
const casesPath = process.env.ORVLET_ROW1639_CASES;
const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/resources/orvlet-engine/orvlet-engine");
const TOKEN = "c4".repeat(32);
const skip = !home || !adapters || !casesPath ? "set ORVLET_ENGINE_TEST_MODEL_HOME, ORVLET_ROW1639_ADAPTERS and ORVLET_ROW1639_CASES"
  : !existsSync(binary) ? `no engine binary at ${binary}` : false;

/** The worker's normalisation: first line, NFKC, case folded, punctuation removed, spaces collapsed. */
function normalize(text: string): string {
  const first = text.trim().split("\n", 1)[0] ?? "";
  return first.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/u).filter(Boolean).join(" ");
}
const contains = (response: string, answer: string) => ` ${normalize(response)} `.includes(` ${normalize(answer)} `);
/** The worker's probe rule: the first word, ignoring articles, is the answer; the rest is phrasing. */
function sameAnswer(response: string, base: string): boolean {
  const words = (text: string) => normalize(text).split(" ").filter((word) => word && !["the", "a", "an"].includes(word));
  const [first] = words(response);
  const [expected] = words(base);
  return first !== undefined && first === expected;
}

type Engine = Awaited<ReturnType<typeof startOrvletEngineProcess>>;

async function chat(engine: Engine, model: string, content: string): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 24, temperature: 0, messages: [{ role: "user", content }] }),
  });
  const json = (await response.json()) as { choices?: { message?: { content?: string } }[] };
  assert.equal(response.status, 200, JSON.stringify(json));
  return json.choices?.[0]?.message?.content ?? "";
}

const log = (value: unknown) => console.log("[row1639] " + JSON.stringify(value));

test("the composed learned-facts adapter is served by the real engine and the base model is unchanged", { skip, timeout: 900_000 }, async (t) => {
  const cases = JSON.parse(readFileSync(casesPath!, "utf8")) as {
    model: string; recall: { question: string; answer: string }[]; probes: { question: string; baseAnswer: string }[];
  };
  const state = await mkdtemp(join(tmpdir(), "orvlet-row1639-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const engine = await startOrvletEngineProcess({
    executablePath: binary, token: TOKEN,
    engineOptions: { home: home!, stateDirectory: state, adaptersDirectory: adapters!, promptReuse: false, idleUnloadSeconds: 0, presets: [] },
    logger: { info() {}, warn() {} }, startTimeoutMs: 60_000,
  });
  t.after(() => engine.stop());
  const listing = (await engine.request("listModels", { refresh: true }, { timeoutMs: 120_000 })) as { id: string }[];
  assert.ok(listing.some((model) => model.id === cases.model), `the engine lists ${cases.model}`);

  await engine.request("load", { model: cases.model }, { timeoutMs: 300_000 });
  const base = { recalled: 0, probesEqual: 0 };
  for (const item of cases.recall) {
    const answer = await chat(engine, cases.model, item.question);
    if (contains(answer, item.answer)) base.recalled += 1;
    log({ check: "base-recall", recalled: contains(answer, item.answer), answer });
  }
  await engine.request("load", { model: cases.model, adapter }, { timeoutMs: 300_000 });
  const adapted = { recalled: 0, probesEqual: 0 };
  for (const item of cases.recall) {
    const answer = await chat(engine, cases.model, item.question);
    if (contains(answer, item.answer)) adapted.recalled += 1;
    log({ check: "adapter-recall", recalled: contains(answer, item.answer), answer });
  }
  for (const probe of cases.probes) {
    const answer = await chat(engine, cases.model, probe.question);
    if (sameAnswer(answer, probe.baseAnswer)) adapted.probesEqual += 1;
    log({ check: "adapter-probe", equal: sameAnswer(answer, probe.baseAnswer), answer, baseAnswer: probe.baseAnswer });
  }
  log({ check: "summary", recallQuestions: cases.recall.length, probes: cases.probes.length, base, adapted });
  assert.equal(adapted.recalled, cases.recall.length, "every check question is recalled through the engine with the adapter");
  assert.ok(base.recalled < cases.recall.length, "the base model does not already know the facts");
});
