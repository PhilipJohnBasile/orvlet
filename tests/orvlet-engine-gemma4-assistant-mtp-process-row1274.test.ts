// Gemma 4 assistant MTP for a vision-language target (row 1274) through the REAL native engine
// process: presets as the settings owner passes them, the loopback HTTP API and the control channel.
// Opt-in: needs a built engine and a models folder holding (symlinks to) the installed pair
//   mlx-community/gemma-4-e2b-it-4bit            (target, model_type gemma4, license: gemma)
//   mlx-community/gemma-4-E2B-it-assistant-bf16  (assistant, model_type gemma4_assistant, license: gemma)
// as `mlx-community--gemma-4-e2b-it-4bit` and `mlx-community--gemma-4-E2B-it-assistant-bf16`.
// Nothing is downloaded. Skipped otherwise.
//   ORVLET_ENGINE_TEST_MODELS_DIR=<folder> [ORVLET_ENGINE_TEST_BINARY=<orvlet-engine>] \
//   pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/orvlet-engine-gemma4-assistant-mtp-process-row1274.test.ts
// Measurements (no prompt or answer text beyond the colour words) are printed as `[row1274]` JSON lines.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";
import type { OrvletEnginePreset } from "../packages/shared/src/orvlet-engine-runtime.ts";
import { orvletEngineStatusSchema } from "../packages/shared/src/orvlet-engine.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const modelsDir = process.env.ORVLET_ENGINE_TEST_MODELS_DIR;
const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const TOKEN = "ab".repeat(32);
const TARGET = "orvlet/mlx-community--gemma-4-e2b-it-4bit";
const ASSISTANT = "orvlet/mlx-community--gemma-4-E2B-it-assistant-bf16";
const skip = !modelsDir ? "set ORVLET_ENGINE_TEST_MODELS_DIR" : !existsSync(binary) ? `no engine binary at ${binary}` : false;

type Engine = Awaited<ReturnType<typeof startOrvletEngineProcess>>;

async function start(home: string, presets: OrvletEnginePreset[]): Promise<Engine> {
  return startOrvletEngineProcess({
    executablePath: binary, token: TOKEN,
    engineOptions: { home, modelsDirectory: modelsDir!, stateDirectory: join(home, "state"), promptReuse: false, idleUnloadSeconds: 0, presets },
    logger: { info() {}, warn() {} }, startTimeoutMs: 60_000,
  });
}

/** A solid-colour PNG built here, so the run needs no fixture file and no network. */
function solidPng(width: number, height: number, [r, g, b]: [number, number, number]): Buffer {
  const crcTable = new Uint32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2; header[10] = 0; header[11] = 0; header[12] = 0;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) { row[1 + x * 3] = r; row[2 + x * 3] = g; row[3 + x * 3] = b; }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

const images = {
  red: "data:image/png;base64," + solidPng(96, 96, [220, 20, 20]).toString("base64"),
  blue: "data:image/png;base64," + solidPng(96, 96, [20, 40, 220]).toString("base64"),
};

async function chat(engine: Engine, model: string, text: string, maxTokens: number, image?: string, temperature = 0):
  Promise<{ text: string; tokens: number; seconds: number; json: any; status: number }> {
  const content = image ? [{ type: "text", text }, { type: "image_url", image_url: { url: image } }] : text;
  const started = performance.now();
  const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: maxTokens, temperature, messages: [{ role: "user", content }] }),
  });
  const json = await response.json() as any;
  return { text: json.choices?.[0]?.message?.content ?? "", tokens: json.usage?.completion_tokens ?? 0,
    seconds: (performance.now() - started) / 1000, json, status: response.status };
}

async function status(engine: Engine) {
  return orvletEngineStatusSchema.parse(await engine.request("status", undefined, { timeoutMs: 10_000 }));
}

function log(value: unknown) { console.log("[row1274] " + JSON.stringify(value)); }

// A one-sentence answer, not a single word: a one-token answer ends before the assistant drafts
// anything, so there would be no verification round to compare.
const colourQuestion = "What is the dominant color of this image? Answer in one short sentence that names the color.";
const describe = "Describe this image in detail: its colors, shapes, texture and what it could be used for.";

test("a Gemma 4 assistant drafts vision-conditioned turns the Gemma 4 target verifies, exactly, at depths 1 to 3", { skip, timeout: 1_800_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1274-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const engine = await start(home, [
    { alias: "plain", model: TARGET },
    { alias: "a1", model: TARGET, mtpDepth: 1, mtpAssistant: ASSISTANT },
    { alias: "a2", model: TARGET, mtpDepth: 2, mtpAssistant: ASSISTANT },
    { alias: "a3", model: TARGET, mtpDepth: 3, mtpAssistant: ASSISTANT },
  ]);
  t.after(() => engine.stop());

  const listing = (await engine.request("listModels", { refresh: true }, { timeoutMs: 120_000 })) as { id: string }[];
  assert.ok(listing.some((model) => model.id === TARGET), `target listed: ${listing.map((model) => model.id).join(", ")}`);
  assert.ok(listing.some((model) => model.id === ASSISTANT), "the assistant folder is listed as a local model");

  // Refusals before anything loads: an assistant without a depth, and a depth without the assistant
  // (a Gemma 4 target has no MTP sidecar of its own).
  for (const [check, params] of [
    ["assistant-without-depth", { model: TARGET, mtpAssistant: ASSISTANT }],
    ["depth-without-assistant", { model: TARGET, mtpDepth: 1 }],
    ["assistant-is-target", { model: TARGET, mtpDepth: 1, mtpAssistant: TARGET }],
  ] as const) {
    let error: string | null = null;
    try { await engine.request("load", params, { timeoutMs: 300_000 }); } catch (caught) { error = String((caught as Error).message); }
    log({ check, error });
    assert.ok(error, `${check} must be refused`);
  }

  // Load through the preset and verify the status names the assistant.
  const first = await chat(engine, "a1", "Say hello.", 8);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const loadedA1 = await status(engine);
  log({ check: "loaded", mtpDepth: loadedA1.model?.mtpDepth, mtpAssistant: loadedA1.model?.mtpAssistant,
    mtpUnavailable: loadedA1.model?.mtpUnavailable, memory: loadedA1.memory });
  assert.equal(loadedA1.model?.mtpDepth, 1);
  assert.equal(loadedA1.model?.mtpAssistant, ASSISTANT);
  await chat(engine, "plain", "Say hello.", 8);

  // Vision conditioning and greedy exactness: the answer depends on the image, names its colour, and
  // every assistant depth reproduces plain decoding token for token.
  const plain: Record<string, { text: string; tokens: number }> = {};
  for (const colour of ["red", "blue"] as const) {
    const answer = await chat(engine, "plain", colourQuestion, 32, images[colour]);
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
    plain[colour] = answer;
    log({ check: "plain-vision", colour, answer: answer.text.trim(), tokens: answer.tokens });
    assert.ok(answer.text.toLowerCase().includes(colour), `plain decoding names the ${colour} image's colour`);
  }
  assert.notEqual(plain.red!.text, plain.blue!.text, "answers are conditioned on the image");

  const memory: Record<string, unknown> = {};
  for (const alias of ["a1", "a2", "a3"] as const) {
    for (const colour of ["red", "blue"] as const) {
      const fast = await chat(engine, alias, colourQuestion, 32, images[colour]);
      assert.equal(fast.status, 200, `${alias}: ${JSON.stringify(fast.json)}`);
      const loaded = await status(engine);
      const verification = loaded.model?.speculativeVerification as any;
      log({ check: "assistant-vision", alias, colour, identical: fast.text === plain[colour]!.text, answer: fast.text.trim(),
        plainTokens: plain[colour]!.tokens, mtpTokens: fast.tokens, mtpDepth: loaded.model?.mtpDepth,
        mtpAssistant: loaded.model?.mtpAssistant, acceptance: loaded.model?.mtpAcceptance, verification,
        usage: fast.json.usage?.speculative_decoding ?? null });
      // Status reports the head's adaptive depth (specs/orvlet-engine-mtp-speculation.md): it starts at
      // the preset's depth and moves within 1-3 after eight proposals at >= 80% or <= 40% acceptance,
      // so after the first turn it need not equal the preset's.
      assert.ok([1, 2, 3].includes(loaded.model?.mtpDepth ?? 0), `${alias}: effective depth ${loaded.model?.mtpDepth}`);
      assert.equal(loaded.model?.mtpAssistant, ASSISTANT);
      assert.ok(verification, `${alias}: the assistant's latest verification counts are reported`);
      assert.ok(verification.draftTokenCount > 0 && verification.roundCount > 0,
        `${alias}: the assistant proposed candidates (${JSON.stringify(verification)})`);
      assert.equal(verification.acceptedDraftTokenCount + verification.rejectedDraftTokenCount, verification.draftTokenCount);
      assert.equal(fast.text, plain[colour]!.text, `${alias}/${colour}: assistant output equals ordinary decoding`);
      assert.equal(fast.tokens, plain[colour]!.tokens);
      memory[alias] = loaded.memory;
    }
  }

  // Text-only turns on the same loaded pair stay exact too.
  const textPlain = await chat(engine, "plain", "List three uses of a paper clip, one per line.", 48);
  const textFast = await chat(engine, "a3", "List three uses of a paper clip, one per line.", 48);
  log({ check: "text", identical: textFast.text === textPlain.text, plainTokens: textPlain.tokens, mtpTokens: textFast.tokens });
  assert.equal(textFast.text, textPlain.text);

  // Memory and decode throughput on an image-conditioned 160-token description: three runs per
  // mode, median of wall-clock completion tokens per second.
  const rates: Record<string, number[]> = { plain: [], a1: [], a2: [], a3: [] };
  const texts: Record<string, string[]> = { plain: [], a1: [], a2: [], a3: [] };
  for (let run = 0; run < 3; run += 1)
    for (const alias of ["plain", "a1", "a2", "a3"]) {
      const result = await chat(engine, alias, describe, 160, images.blue);
      assert.equal(result.status, 200, `${alias}: ${JSON.stringify(result.json)}`);
      rates[alias]!.push(result.tokens / result.seconds);
      texts[alias]!.push(result.text);
      const loaded = await status(engine);
      memory[`${alias}-describe`] = { mlxActiveBytes: loaded.memory.mlxActiveBytes, mlxPeakBytes: loaded.memory.mlxPeakBytes,
        reservedBytes: loaded.memory.reservedBytes, kvCacheBytes: loaded.memory.kvCacheBytes,
        verification: loaded.model?.speculativeVerification ?? null };
    }
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[1]!;
  for (const alias of ["a1", "a2", "a3"])
    assert.ok(texts[alias]!.every((text, index) => text === texts.plain![index]), `${alias}: description equals plain decoding`);
  log({ check: "throughput", wallTokensPerSecond: rates,
    median: Object.fromEntries(Object.entries(rates).map(([alias, values]) => [alias, median(values)])),
    speedup: Object.fromEntries(["a1", "a2", "a3"].map((alias) => [alias, median(rates[alias]!) / median(rates.plain!)])) });
  log({ check: "memory", memory });
  assert.ok(median(rates.plain!) > 0 && median(rates.a1!) > 0);
});
