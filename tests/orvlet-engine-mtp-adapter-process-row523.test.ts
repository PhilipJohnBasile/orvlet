// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A trained MTP-head adapter (row 523) reloaded in the REAL native engine process: control loads, the
// loopback HTTP API and the status channel. Opt-in: needs a built engine, a model home holding (links
// to) `Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed`, an adapters folder holding the adapter trained by
// `orvlet_train.py mtp-train`, and a JSON file of held-out prompts. Nothing is downloaded.
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home> ORVLET_ROW523_ADAPTERS=<folder> ORVLET_ROW523_ADAPTER=<id> \
//   ORVLET_ROW523_HELDOUT=<prompts.json> pnpm exec tsx --tsconfig packages/ui/tsconfig.json \
//   --test tests/orvlet-engine-mtp-adapter-process-row523.test.ts
// Measurements (no prompt or answer text) are printed as `[row523]` JSON lines.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { orvletEngineStatusSchema } from "../packages/shared/src/orvlet-engine.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const home = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
const adapters = process.env.ORVLET_ROW523_ADAPTERS;
const adapter = process.env.ORVLET_ROW523_ADAPTER ?? "mtp-qwen35-4b-fc";
const heldoutPath = process.env.ORVLET_ROW523_HELDOUT;
const depth = Number(process.env.ORVLET_ROW523_DEPTH ?? 2);
const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const TOKEN = "fa".repeat(32);
const MTPLX = "Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed";
const skip = !home || !adapters || !heldoutPath ? "set ORVLET_ENGINE_TEST_MODEL_HOME, ORVLET_ROW523_ADAPTERS and ORVLET_ROW523_HELDOUT"
  : !existsSync(binary) ? `no engine binary at ${binary}` : false;

type Engine = Awaited<ReturnType<typeof startOrvletEngineProcess>>;

async function chat(engine: Engine, model: string, content: string, maxTokens: number, temperature = 0, seed?: number):
  Promise<{ text: string; tokens: number; seconds: number; json: any }> {
  const started = performance.now();
  const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: maxTokens, temperature, ...(seed === undefined ? {} : { seed }),
      messages: [{ role: "user", content }] }),
  });
  const json = await response.json() as any;
  assert.equal(response.status, 200, JSON.stringify(json));
  return { text: json.choices[0].message.content ?? "", tokens: json.usage?.completion_tokens ?? 0,
    seconds: (performance.now() - started) / 1000, json };
}

/** One streamed greedy request. Decode rate counts only the tokens after the first one, over the time
 *  from the first to the last streamed content delta, so prefill and time to first token are excluded.
 *  The server's own `timings.predicted_per_second` is kept alongside. */
async function streamedDecode(engine: Engine, model: string, content: string, maxTokens: number):
  Promise<{ tokens: number; decodeSeconds: number; decodeTokensPerSecond: number; serverPredictedPerSecond: number | null;
    wallSeconds: number }> {
  const started = performance.now();
  const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: maxTokens, temperature: 0, stream: true,
      stream_options: { include_usage: true }, messages: [{ role: "user", content }] }),
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "", first: number | undefined, last: number | undefined, tokens = 0;
  let predicted: number | null = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const now = performance.now();
    buffer += decoder.decode(value, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const chunk = JSON.parse(line.slice(6));
      if (chunk.choices?.[0]?.delta?.content) { first ??= now; last = now; }
      if (chunk.timings?.predicted_per_second !== undefined) predicted = chunk.timings.predicted_per_second;
      if (chunk.usage?.completion_tokens !== undefined) tokens = chunk.usage.completion_tokens;
    }
  }
  assert.ok(first !== undefined && last !== undefined && last > first, "the stream delivered more than one content delta");
  assert.ok(tokens > 1, "the stream reported its completion tokens");
  const decodeSeconds = (last - first) / 1000;
  return { tokens, decodeSeconds, decodeTokensPerSecond: (tokens - 1) / decodeSeconds, serverPredictedPerSecond: predicted,
    wallSeconds: (performance.now() - started) / 1000 };
}

async function status(engine: Engine) {
  return orvletEngineStatusSchema.parse(await engine.request("status", undefined, { timeoutMs: 10_000 }));
}

function log(value: unknown) { console.log("[row523] " + JSON.stringify(value)); }

test("a trained MTP-head adapter reloads onto its own checkpoint, keeps output exact and is measured against the base head", { skip, timeout: 1_500_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-row523-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const engine = await startOrvletEngineProcess({
    executablePath: binary, token: TOKEN,
    engineOptions: { home: home!, stateDirectory: state, adaptersDirectory: adapters!, promptReuse: false, idleUnloadSeconds: 0, presets: [] },
    logger: { info() {}, warn() {} }, startTimeoutMs: 60_000,
  });
  t.after(() => engine.stop());
  const listing = (await engine.request("listModels", { refresh: true }, { timeoutMs: 120_000 })) as { id: string }[];
  const id = listing.find((model) => model.id === MTPLX || model.id.startsWith(MTPLX + "/"))?.id;
  assert.ok(id, "the MTPLX snapshot is required");
  const manifest = JSON.parse(readFileSync(join(adapters!, adapter, "orvlet-mtp-adapter.json"), "utf8"));
  assert.equal(manifest.baseModel, id, "the adapter was trained for this catalog entry");
  const heldout = JSON.parse(readFileSync(heldoutPath!, "utf8")) as string[];

  // A wrong adapter id and an adapter without a depth are refused before serving.
  await assert.rejects(engine.request("load", { model: id, mtpDepth: depth, mtpAdapter: "missing-adapter" }, { timeoutMs: 300_000 }));
  await assert.rejects(engine.request("load", { model: id, mtpAdapter: adapter }, { timeoutMs: 60_000 }));

  const runs: Record<string, { texts: string[]; proposed: number; accepted: number }> = {};
  for (const [mode, params] of [["plain", { model: id }], ["base", { model: id, mtpDepth: depth }],
    ["adapted", { model: id, mtpDepth: depth, mtpAdapter: adapter }]] as const) {
    await engine.request("load", params, { timeoutMs: 300_000 });
    const loaded = await status(engine);
    log({ check: "loaded", mode, mtpDepth: loaded.model?.mtpDepth ?? null });
    const run = { texts: [] as string[], proposed: 0, accepted: 0 };
    for (const prompt of heldout) {
      const reply = await chat(engine, id, prompt, 128);
      run.texts.push(reply.text);
      if (mode !== "plain") {
        const verification = (await status(engine)).model?.speculativeVerification as any;
        run.proposed += verification.draftTokenCount;
        run.accepted += verification.acceptedDraftTokenCount;
      }
    }
    runs[mode] = run;
  }
  const identical = (mode: string) => runs[mode]!.texts.filter((text, index) => text === runs.plain!.texts[index]).length;
  log({ check: "heldout", prompts: heldout.length, depth, baseIdentical: identical("base"), adaptedIdentical: identical("adapted"),
    baseAcceptance: runs.base!.accepted / runs.base!.proposed, adaptedAcceptance: runs.adapted!.accepted / runs.adapted!.proposed,
    base: { proposed: runs.base!.proposed, accepted: runs.base!.accepted },
    adapted: { proposed: runs.adapted!.proposed, accepted: runs.adapted!.accepted } });
  assert.equal(identical("base"), heldout.length, "the base head keeps held-out output exact");
  assert.equal(identical("adapted"), heldout.length, "the adapted head keeps held-out output exact");

  // Same-hardware decode speed, base head and adapted head alternating, 256 greedy tokens.
  const count = Number(process.env.ORVLET_ROW523_THROUGHPUT_RUNS ?? 5);
  const decode: Record<string, number[]> = { base: [], adapted: [] };
  for (let run = 0; run < count; run += 1)
    for (const [mode, params] of [["base", { model: id, mtpDepth: depth }], ["adapted", { model: id, mtpDepth: depth, mtpAdapter: adapter }]] as const) {
      await engine.request("load", params, { timeoutMs: 300_000 });
      const result = await streamedDecode(engine, id, heldout[run % heldout.length]!, 256);
      decode[mode]!.push(result.decodeTokensPerSecond);
    }
  const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)]!; };
  log({ check: "throughput", depth, runs: count, decodeTokensPerSecond: decode, medianBase: median(decode.base!),
    medianAdapted: median(decode.adapted!), adaptedOverBase: median(decode.adapted!) / median(decode.base!) });
});
