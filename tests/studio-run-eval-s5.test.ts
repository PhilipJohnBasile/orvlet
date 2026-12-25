// Studio S-5 (specs/studio.md): the paired comparison needs more than two standard errors for a verdict; the runner asks the Engine for
// the base answer and the adapter's answer (by library id) for each held-out example and saves a record per adapter.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compareRunScores, describeRunEval, runEvalRequestSchemas, scoreAnswer } from "../packages/shared/src/train-and-export/index.ts";
import { RunEvals } from "../packages/desktop/src/main/training/studioRunEvalS5.ts";

test("a clear paired lead is better, a clear deficit is worse, small or noisy differences are not clear", () => {
  const strong = compareRunScores(Array.from({ length: 12 }, (_, i) => ({ base: 0.2 + (i % 3) * 0.01, adapter: 0.8 + (i % 3) * 0.01 })));
  assert.equal(strong.verdict, "better");
  assert.ok(strong.deltaPoints > 55 && strong.noisePoints < 5);
  assert.equal(compareRunScores(Array.from({ length: 12 }, () => ({ base: 0.7, adapter: 0.3 }))).verdict, "worse");
  const noisy = compareRunScores([{ base: 0.1, adapter: 0.9 }, { base: 0.9, adapter: 0.1 }, { base: 0.5, adapter: 0.55 }, { base: 0.4, adapter: 0.45 }]);
  assert.equal(noisy.verdict, "not-clear");
  assert.equal(compareRunScores([{ base: 0.5, adapter: 0.5 }, { base: 0.4, adapter: 0.4 }]).verdict, "not-clear", "no difference is not a win");
  assert.equal(scoreAnswer("the answer is 42", "the answer is 42"), 1);
  assert.equal(scoreAnswer("banana", "the answer is 42"), 0);
  assert.equal(runEvalRequestSchemas[0].safeParse({ op: "evaluateAgainstBase", adapterId: "a", rowsPath: "rel.jsonl" }).success, false);
});

test("the runner scores the base and the adapter on held-out examples and saves a record per adapter", async () => {
  const dir = await mkdtemp(join(tmpdir(), "run-eval-"));
  try {
    const adaptersRoot = join(dir, "adapters");
    await mkdir(join(adaptersRoot, "law-v1"), { recursive: true });
    await writeFile(join(adaptersRoot, "law-v1", ".orvlet-adapter.json"), JSON.stringify({ baseModel: "orvlet/tiny" }));
    const rows = Array.from({ length: 6 }, (_, i) => JSON.stringify({ prompt: `Say code ${i}`, completion: `The code is ${i}` }));
    await writeFile(join(dir, "rows.jsonl"), [...rows, "not json"].join("\n"));
    const calls: { lora?: unknown; model: string }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/lora-adapters")) return new Response(JSON.stringify([{ id: 7, path: "law-v1" }]), { status: 200 });
      const body = JSON.parse(String(init?.body)) as { model: string; lora?: unknown; messages: { content: string }[] };
      calls.push({ model: body.model, ...(body.lora ? { lora: body.lora } : {}) });
      const code = body.messages[0]!.content.replace("Say code ", "");
      return new Response(JSON.stringify({ choices: [{ message: { content: body.lora ? `The code is ${code}` : "no idea" } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const deps = { adaptersRoot, now: () => 9, resolveModel: async (base: string) => `engine:${base}`, engineEndpoint: async () => ({ baseUrl: "http://127.0.0.1:4000/v1", token: "t".repeat(32), generation: 1 }) as never, fetch: fetchImpl };
    const evals = new RunEvals(join(dir, "studio", "run-evals.json"));
    const request = runEvalRequestSchemas[0].parse({ op: "evaluateAgainstBase", adapterId: "law-v1", rowsPath: join(dir, "rows.jsonl"), count: 5 });
    const record = await evals.run(request, deps, new AbortController().signal);
    assert.equal(record.rows, 5);
    assert.equal(calls.length, 10);
    assert.ok(calls.every((call) => call.model === "engine:orvlet/tiny"));
    assert.equal(calls.filter((call) => call.lora).length, 5);
    assert.equal(record.verdict, "better");
    assert.ok(record.adapterScore > record.baseScore);
    assert.equal(record.examples.length, 5);
    assert.match(describeRunEval(record).join(" "), /better than the base model/u);
    assert.equal((await evals.list("law-v1")).length, 1);
    assert.equal((await evals.list("other")).length, 0);
    await assert.rejects(evals.run({ ...request, adapterId: "missing" }, deps, new AbortController().signal), /not in the library/u);
    await writeFile(join(dir, "one.jsonl"), rows[0]!);
    await assert.rejects(evals.run({ ...request, rowsPath: join(dir, "one.jsonl") }, deps, new AbortController().signal), /at least two/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
