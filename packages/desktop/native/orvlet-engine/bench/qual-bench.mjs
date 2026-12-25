#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Matched qualification benchmark for one OpenAI-compatible local server (specs/orvlet-engine.md,
// "Benchmarks"). Every engine gets byte-identical requests: the same prompts (a fixed corpus plus
// a per-request nonce that does not depend on the engine), greedy decoding (temperature 0),
// the same max tokens, streaming with usage. Every request is kept raw; nothing is averaged away.
// A memory sampler (bench/memsample.c) records the server's physical footprint, lifetime peak,
// resident size and the system's VM counters once a second.
//
//   node qual-bench.mjs --engine <orvlet-engine> --models-dir <dir> --model <id> --out <dir> ...
//   node qual-bench.mjs --base-url http://127.0.0.1:1337/v1 --pid <pid> --api-key-file <file> \
//     --model <id> --out <dir> ...
// Options: --sizes 128,4400 --runs 5 --max-tokens 128 --round <n> --label <name>
//   --context 20480 --prefill-chunk 2048 (engine mode) --sampler <memsample binary>
//   --allow-ssd 1 (measure a load that fell back to SSD streaming instead of refusing it; labeled)
//   --answer detailed (ask for several paragraphs so greedy output runs past 64 tokens)
//   --gap-ms 10000 (pause before every request) --min-free-gb 30 (abort below this free disk)
//
// Load time: with --engine it is the control `load` duration. With --base-url the server loads on
// the first request, so the first request (a fixed 1-token warm-up) is recorded with its full
// latency as `loadRequest`; the steady-state 1-token latency is measured afterwards for subtraction.
// The API key file is read, never printed or written to the receipt.
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, createWriteStream, statfsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = new Map();
for (let index = 2; index < process.argv.length; index += 2) args.set(process.argv[index].replace(/^--/u, ""), process.argv[index + 1]);
const model = args.get("model");
const out = args.get("out");
if (!model || !out) throw new Error("--model and --out are required");
const sizes = (args.get("sizes") ?? "128,4400").split(",").map(Number);
const runs = Number(args.get("runs") ?? 5);
const maxTokens = Number(args.get("max-tokens") ?? 128);
const round = args.get("round") ?? "0";
const label = args.get("label") ?? "engine";
const answer = args.get("answer") === "detailed" ? "in three detailed paragraphs" : "in one short paragraph";
const gapMs = Number(args.get("gap-ms") ?? 10_000);
const minFreeBytes = Number(args.get("min-free-gb") ?? 30) * 1e9;
const freeDiskBytes = () => { const s = statfsSync("/"); return s.bavail * s.bsize; };
mkdirSync(out, { recursive: true });
const prefix = join(out, `${label}-round${round}`);

const CORPUS = `The engine keeps one model resident and admits each request against a memory budget. \
Requests take turns in arrival order, and the key value cache grows with the tokens a turn holds. \
A model that is not loaded is loaded when a request names it, and idle models are unloaded later. `;

/// The same text for the same (size, nonce) on every engine; about 4 characters per token.
function promptOfTokens(tokens, nonce) {
  const characters = Math.max(16, tokens * 4 - 80);
  let text = `Request ${nonce}. Read the notes, then answer ${answer} what they describe.\n\n`;
  let counter = 0;
  while (text.length < characters) text += `Note ${++counter}: ${CORPUS}`;
  return text.slice(0, characters);
}

let engine;
let engineLog = "";
// The governor falls back to streaming routed experts from SSD when free memory is short at load;
// such a round measures the SSD, not the engine, so it is refused.
const SSD_STREAMING = "streaming routed experts from SSD";
let baseUrl = args.get("base-url");
let apiKey = args.get("api-key-file") ? readFileSync(args.get("api-key-file"), "utf8").trim() : "";
let pid = args.get("pid") ? Number(args.get("pid")) : undefined;

async function startEngine(binary) {
  const token = randomBytes(32).toString("hex");
  const child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.pipe(createWriteStream(`${prefix}-engine-stderr.log`));
  child.stderr.on("data", (chunk) => (engineLog += chunk));
  const lines = createInterface({ input: child.stdout });
  const waiting = new Map();
  let readyResolve;
  const ready = new Promise((resolve) => (readyResolve = resolve));
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    if (message.type === "ready") readyResolve(message);
    if (message.type === "response") waiting.get(message.id)?.(message);
  });
  let next = 0;
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = String(++next);
      waiting.set(id, (message) => (message.ok ? resolve(message.result) : reject(new Error(message.error.message))));
      child.stdin.write(`${JSON.stringify({ type: "request", id, method, params })}\n`);
    });
  const options = { idleUnloadSeconds: 0, promptReuse: true };
  if (args.get("models-dir")) options.modelsDirectory = args.get("models-dir");
  child.stdin.write(`${JSON.stringify({ type: "hello", protocol: 1, token, options })}\n`);
  const announced = await ready;
  return { child, request, token, port: announced.port, pid: announced.pid };
}

let sampler;
const samplerStart = (processId) => {
  if (!args.get("sampler")) return;
  sampler = spawn(args.get("sampler"), [String(processId), "1000"], { stdio: ["ignore", "pipe", "inherit"] });
  sampler.stdout.pipe(createWriteStream(`${prefix}-memory.jsonl`));
};
const marks = [];
const mark = (event, extra = {}) => marks.push({ t: Date.now() / 1000, event, ...extra });

async function chat(messages, max = maxTokens) {
  await new Promise((resolve) => setTimeout(resolve, gapMs));
  const diskBefore = freeDiskBytes();
  if (diskBefore < minFreeBytes) throw new Error(`free disk ${(diskBefore / 1e9).toFixed(1)} GB is below the guard`);
  const started = performance.now();
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify({ model, messages, max_tokens: max, temperature: 0, stream: true,
      stream_options: { include_usage: true }, chat_template_kwargs: { enable_thinking: false } }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  let first, last, text = "", reasoning = "", usage, chunks = 0, finish;
  const gaps = [];
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      const event = JSON.parse(data);
      const choice = event.choices?.[0];
      const delta = choice?.delta;
      const content = delta?.content ?? "";
      const thought = delta?.reasoning ?? delta?.reasoning_content ?? "";
      if (content || thought) {
        const now = performance.now();
        if (last !== undefined) gaps.push(now - last);
        first ??= now;
        last = now;
        text += content;
        reasoning += thought;
        chunks++;
      }
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (event.usage) usage = event.usage;
    }
  }
  const ended = performance.now();
  const ttft = (first ?? ended) - started;
  const promptTokens = usage?.prompt_tokens;
  const outputTokens = usage?.completion_tokens ?? chunks;
  return {
    ttftMs: Number(ttft.toFixed(1)),
    totalMs: Number((ended - started).toFixed(1)),
    promptTokens,
    cachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
    outputTokens,
    streamedChunks: chunks,
    finishReason: finish,
    promptTokensPerSecond: promptTokens ? Number(((promptTokens / ttft) * 1000).toFixed(1)) : undefined,
    generationTokensPerSecond:
      first && last && outputTokens > 1 && last > first ? Number(((outputTokens - 1) / ((last - first) / 1000)).toFixed(2)) : undefined,
    // Decode stalls: inter-token gaps over 300 ms (count and seconds), and the largest gap.
    stallCount: gaps.filter((gap) => gap > 300).length,
    stallSeconds: Number((gaps.filter((gap) => gap > 300).reduce((a, b) => a + b, 0) / 1000).toFixed(2)),
    maxGapMs: gaps.length ? Number(Math.max(...gaps).toFixed(1)) : undefined,
    // Every streamed-chunk gap (ms), so decode can be compared over a matched token window.
    gapsMs: gaps.map((gap) => Number(gap.toFixed(1))),
    freeDiskBeforeBytes: diskBefore,
    freeDiskAfterBytes: freeDiskBytes(),
    textSha256: createHash("sha256").update(text).digest("hex").slice(0, 16),
    text,
    reasoning: reasoning || undefined,
  };
}

let topSnapshot;
try { topSnapshot = execFileSync("/usr/bin/top", ["-l", "1", "-o", "mem", "-n", "15", "-stats", "pid,command,mem,cpu"], { encoding: "utf8" }); } catch {}
const results = { topAtStart: topSnapshot, label, model, round, maxTokens, runs, sizes, gapMs, freeDiskStartBytes: freeDiskBytes(), startedAt: new Date().toISOString(), requests: [] };
// A lane time limit ends the run with SIGTERM: keep what was measured, mark it, and stop the
// engine and the sampler instead of leaving them running.
process.on("SIGTERM", () => {
  results.error = "stopped by SIGTERM (time limit)";
  results.marks = marks;
  results.endedAt = new Date().toISOString();
  writeFileSync(`${prefix}.json`, JSON.stringify(results, null, 1));
  engine?.child.kill("SIGKILL");
  sampler?.kill();
  process.exit(143);
});
try {
  if (args.get("engine")) {
    engine = await startEngine(args.get("engine"));
    baseUrl = `http://127.0.0.1:${engine.port}/v1`;
    apiKey = engine.token;
    pid = engine.pid;
    samplerStart(pid);
    const params = { model };
    if (args.get("context")) params.contextTokens = Number(args.get("context"));
    if (args.get("prefill-chunk")) params.prefillChunk = Number(args.get("prefill-chunk"));
    mark("load-start");
    const started = performance.now();
    await engine.request("load", params);
    results.loadSeconds = Number(((performance.now() - started) / 1000).toFixed(2));
    mark("load-end");
    if (engineLog.includes(SSD_STREAMING) && args.get("allow-ssd") !== "1") {
      results.ssdStreaming = true;
      throw new Error(`refused: the engine loaded with ${SSD_STREAMING}`);
    }
  } else {
    samplerStart(pid);
  }
  // Fixed warm-up: the request that loads the model on servers that load on demand.
  mark("load-request-start");
  results.loadRequest = await chat([{ role: "user", content: "Say OK." }], 1);
  mark("load-request-end");
  results.steadyOneToken = await chat([{ role: "user", content: "Say OK." }], 1);
  for (const size of sizes) {
    for (let run = 0; run <= runs; run++) {
      // run 0 is the first request of this size after load; it is kept and flagged, not mixed in.
      const nonce = `s${size}-r${run}-round${round}`;
      mark("request-start", { size, run });
      const sample = await chat([{ role: "user", content: promptOfTokens(size, nonce) }]);
      mark("request-end", { size, run });
      results.requests.push({ size, run, firstOfSize: run === 0, nonce, ...sample });
      console.error(`${label} round ${round} size ${size} run ${run}: prompt ${sample.promptTokens} ttft ${sample.ttftMs} ms ` +
        `prefill ${sample.promptTokensPerSecond} tok/s decode ${sample.generationTokensPerSecond} tok/s out ${sample.outputTokens}`);
    }
  }
  if (engine) {
    const status = await engine.request("status");
    results.engineStatus = { mlxPeakBytes: status.memory?.mlxPeakBytes, processFootprintBytes: status.memory?.processFootprintBytes };
  }
} catch (error) {
  results.error = String(error?.message ?? error);
  console.error(`${label} round ${round} failed: ${results.error}`);
  process.exitCode = 1;
} finally {
  if (engineLog.includes(SSD_STREAMING)) results.ssdStreaming = true;
  results.marks = marks;
  results.freeDiskEndBytes = freeDiskBytes();
  results.endedAt = new Date().toISOString();
  writeFileSync(`${prefix}.json`, JSON.stringify(results, null, 1));
  if (engine) {
    try { await engine.request("unload"); } catch {}
    engine.child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => { engine.child.kill("SIGKILL"); resolve(); }, 30_000);
      engine.child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
  }
  // A few seconds after unload so the receipt shows memory being returned.
  await new Promise((resolve) => setTimeout(resolve, 3000));
  sampler?.kill();
}
