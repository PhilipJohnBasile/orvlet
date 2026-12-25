#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Cross-runtime performance cell (specs/orvlet-engine-performance-qualification.md, "Popular-model
// matrix"): starts ONE runtime on ONE model, measures it over streamed OpenAI-compatible Chat
// Completions exactly like every other runtime, stops it, and writes a JSON receipt.
//
//   node perf-matrix.mjs --runtime orvlet --engine <orvlet-engine> --models-dir <dir> --model <org/name> --out <file>
//   node perf-matrix.mjs --runtime mlx-lm --python <venv python> --model-path <dir> --out <file>
//   node perf-matrix.mjs --runtime llama-server --server <llama-server> --model-path <file.gguf> --out <file>
//   node perf-matrix.mjs --runtime ollama --ollama <ollama> --model-path <file.gguf> --scratch <dir> --out <file>
// Options: --sizes 512,4096,32000 --runs 3 --max-tokens 128 --batch 4 --context 40960 --procpeak <bin>
//   --think off|on (chat_template_kwargs.enable_thinking; default off) --label <text>
//   --library-folder <model dir> [--library-id <id>] (engine only: serve one folder as library/<id>/_root)
//   --engine-load '<json>' (extra engine load params, e.g. {"prefillChunk":4096}) --min-free-gb 60
//   --model auto[:<substring>] (engine only: the first listed model whose id contains the substring)
//   --engine-env '<json>' (engine only: extra environment) --peak-pid-file <file> (extra PIDs for peak memory)
//
// Every request: temperature 0, the same max_tokens, a per-request nonce first so no runtime can
// reuse an earlier request's prefix, streaming with usage. Each runtime is started cold by this
// script, so "cold start to first token" (process start → load → one-token answer) is comparable
// across runtimes; runtime-specific load phases are recorded beside it. Nothing is downloaded.
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, statfsSync, createWriteStream } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { createServer } from "node:net";

const args = new Map();
for (let index = 2; index < process.argv.length; index += 2) args.set(process.argv[index].replace(/^--/u, ""), process.argv[index + 1]);
const runtime = args.get("runtime");
const out = args.get("out");
if (!runtime || !out) throw new Error("--runtime and --out are required");
const sizes = (args.get("sizes") ?? "512,4096,32000").split(",").filter(Boolean).map(Number);
const runs = Number(args.get("runs") ?? 3);
const maxTokens = Number(args.get("max-tokens") ?? 128);
const batch = Number(args.get("batch") ?? 4);
const context = Number(args.get("context") ?? 40960);
const think = args.get("think") === "on";
const minFreeBytes = Number(args.get("min-free-gb") ?? 60) * 1e9;
mkdirSync(dirname(out), { recursive: true });
const logStream = createWriteStream(`${out.replace(/\.json$/u, "")}-server.log`);

const CORPUS = `The engine keeps one model resident and admits each request against a memory budget. \
Requests take turns in arrival order, and the key value cache grows with the tokens a turn holds. \
A model that is not loaded is loaded when a request names it, and idle models are unloaded later. `;
/// The same text for the same (size, nonce) on every runtime; about 4 characters per token.
function promptOfTokens(tokens, nonce) {
  const characters = Math.max(16, tokens * 4 - 80);
  let text = `Request ${nonce}. Read the notes, then explain in three detailed paragraphs what they describe.\n\n`;
  let counter = 0;
  while (text.length < characters) text += `Note ${++counter}: ${CORPUS}`;
  return text.slice(0, characters);
}
const freeDisk = () => { const s = statfsSync("/"); return s.bavail * s.bsize; };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const childrenOf = (pid) => { try { return execFileSync("/usr/bin/pgrep", ["-P", String(pid)], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number); } catch { return []; } };
function treeOf(pid) { const all = [pid]; for (let i = 0; i < all.length; i++) all.push(...childrenOf(all[i])); return all; }
function peak(pids) {
  const binary = args.get("procpeak");
  if (!binary || !pids.length) return undefined;
  try { return JSON.parse(execFileSync(binary, pids.map(String), { encoding: "utf8" })); } catch { return undefined; }
}
const sha = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
/// The runtime's process tree, plus the trees of the PIDs a wrapper wrote to --peak-pid-file (one per line): a runtime whose
/// model process is not a child of the command this script started (LM Studio's service).
function peakPids() {
  const roots = [server.pid];
  if (args.get("peak-pid-file")) {
    try { roots.push(...readFileSync(args.get("peak-pid-file"), "utf8").split(/\s+/u).filter(Boolean).map(Number).filter(Number.isInteger)); } catch {}
  }
  return [...new Set(roots.flatMap((pid) => treeOf(pid)))];
}

// ---------- runtimes ----------
let server; // { pid, baseUrl, apiKey, model, stop(), loadPhase }
async function waitHttp(url, headers = {}, timeoutMs = 900_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try { const r = await fetch(url, { headers }); if (r.ok) return; } catch {}
    if (server?.exited) throw new Error(`server exited early (${server.exited})`);
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${url}`);
}
function track(child) {
  child.stdout?.on("data", (c) => logStream.write(c));
  child.stderr?.on("data", (c) => logStream.write(c));
  child.on("exit", (code, signal) => { if (server) server.exited = `code ${code} signal ${signal}`; });
}
async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode) return;
  child.kill("SIGTERM");
  const exited = await Promise.race([new Promise((r) => child.once("exit", () => r(true))), sleep(20_000).then(() => false)]);
  if (!exited) child.kill("SIGKILL");
}

async function startOrvlet(extraLoad = {}) {
  const token = randomBytes(32).toString("hex");
  // --engine-env '<json>': extra environment for the engine only (for example ORVLET_SIMULATED_CHIP for the older-chip path).
  const engineEnv = JSON.parse(args.get("engine-env") ?? "{}");
  const child = spawn(args.get("engine"), [], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...engineEnv } });
  child.stderr.on("data", (c) => logStream.write(c));
  child.on("exit", (code, signal) => { if (server) server.exited = `code ${code} signal ${signal}`; });
  const lines = createInterface({ input: child.stdout });
  const waiting = new Map();
  let readyResolve;
  const ready = new Promise((resolve) => (readyResolve = resolve));
  lines.on("line", (line) => {
    let message; try { message = JSON.parse(line); } catch { return; }
    if (message.type === "ready") readyResolve(message);
    if (message.type === "response") waiting.get(message.id)?.(message);
  });
  let next = 0;
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = String(++next);
    waiting.set(id, (m) => (m.ok ? resolve(m.result) : reject(new Error(m.error?.message ?? "error"))));
    child.stdin.write(`${JSON.stringify({ type: "request", id, method, params })}\n`);
  });
  const options = { idleUnloadSeconds: 0, promptReuse: true, modelsDirectory: args.get("models-dir"),
    // A single model folder served as `library/<id>/_root` (--library-folder <dir> --library-id <id>), for checkpoints kept outside a hub cache.
    ...(args.get("library-folder") ? { libraryFolders: [{ id: args.get("library-id") ?? "bench", path: args.get("library-folder") }] } : {}) };
  child.stdin.write(`${JSON.stringify({ type: "hello", protocol: 1, token, options })}\n`);
  const announced = await ready;
  // --model auto[:<substring>]: the first model the engine lists (whose id contains the substring), for a library folder
  // that holds one checkpoint or several GGUF quantizations.
  let modelId = args.get("model");
  if (modelId === "auto" || modelId?.startsWith("auto:")) {
    const wanted = modelId.slice(5);
    const listed = (await request("listModels")).map((entry) => entry.id).filter(Boolean);
    modelId = listed.find((id) => id.includes(wanted));
    if (!modelId) throw new Error(`the engine lists no model matching "${wanted}" (listed: ${listed.slice(0, 8).join(", ") || "none"})`);
  }
  const params = { model: modelId, contextTokens: context, ...JSON.parse(args.get("engine-load") ?? "{}"), ...extraLoad };
  const loadStarted = performance.now();
  const loaded = await request("load", params);
  const loadSeconds = (performance.now() - loadStarted) / 1000;
  return {
    pid: announced.pid ?? child.pid, child, request, baseUrl: `http://127.0.0.1:${announced.port}/v1`, apiKey: token, model: modelId,
    loadPhase: { kind: "engine control load", seconds: Number(loadSeconds.toFixed(3)), params, loaded },
    async stop() { try { await request("unload"); } catch {} child.stdin.end(); await stopChild(child); },
  };
}

async function startMlxLm({ concurrency } = {}) {
  const port = await freePort();
  const argv = ["-I", "-m", "mlx_lm", "server", "--model", args.get("model-path"), "--port", String(port), "--max-tokens", String(maxTokens),
    "--chat-template-args", JSON.stringify({ enable_thinking: think })];
  if (concurrency) argv.push("--decode-concurrency", String(concurrency), "--prompt-concurrency", String(concurrency));
  const child = spawn(args.get("python"), argv, { stdio: ["ignore", "pipe", "pipe"] });
  const s = { pid: child.pid, child, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "", model: args.get("model-path"), async stop() { await stopChild(child); } };
  server = s; track(child);
  const started = performance.now();
  await waitHttp(`http://127.0.0.1:${port}/v1/models`);
  s.loadPhase = { kind: "process start to /v1/models (mlx_lm loads the model on the first request)", seconds: Number(((performance.now() - started) / 1000).toFixed(3)) };
  return s;
}

async function startLlamaServer({ parallel = 1 } = {}) {
  const port = await freePort();
  const argv = ["-m", args.get("model-path"), "--port", String(port), "--host", "127.0.0.1", "-c", String(context * parallel), "-np", String(parallel),
    "--kv-unified", "-ngl", "999", "-fa", "on", "--jinja", "--no-webui", "--chat-template-kwargs", JSON.stringify({ enable_thinking: think }), "-n", String(maxTokens)];
  const child = spawn(args.get("server"), argv, { stdio: ["ignore", "pipe", "pipe"] });
  const s = { pid: child.pid, child, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "", model: "model", async stop() { await stopChild(child); } };
  server = s; track(child);
  const started = performance.now();
  await waitHttp(`http://127.0.0.1:${port}/health`);
  s.loadPhase = { kind: "process start to /health ok (model loaded)", seconds: Number(((performance.now() - started) / 1000).toFixed(3)), argv };
  return s;
}

async function startOllama({ parallel = 1 } = {}) {
  const port = await freePort();
  const scratch = args.get("scratch");
  mkdirSync(`${scratch}/models`, { recursive: true });
  const env = { ...process.env, HOME: scratch, OLLAMA_HOST: `127.0.0.1:${port}`, OLLAMA_MODELS: `${scratch}/models`, OLLAMA_NUM_PARALLEL: String(parallel),
    OLLAMA_CONTEXT_LENGTH: String(context), OLLAMA_FLASH_ATTENTION: "1", OLLAMA_KEEP_ALIVE: "-1", OLLAMA_NOPRUNE: "1", OLLAMA_MAX_LOADED_MODELS: "1" };
  const child = spawn(args.get("ollama"), ["serve"], { stdio: ["ignore", "pipe", "pipe"], env });
  const s = { pid: child.pid, child, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "", model: "engperf", async stop() { await stopChild(child); } };
  server = s; track(child);
  const started = performance.now();
  await waitHttp(`http://127.0.0.1:${port}/api/version`);
  // Import the same GGUF file (Ollama copies it into its own scratch blob store) with its embedded template.
  writeFileSync(`${scratch}/Modelfile`, `FROM ${args.get("model-path")}\nPARAMETER num_ctx ${context}\nPARAMETER temperature 0\n`);
  execFileSync(args.get("ollama"), ["create", "engperf", "-f", `${scratch}/Modelfile`], { env, stdio: "ignore", timeout: 900_000 });
  s.loadPhase = { kind: "serve start + ollama create (blob import); model loads on the first request", seconds: Number(((performance.now() - started) / 1000).toFixed(3)) };
  return s;
}

// Any other OpenAI-compatible server (emerging engines): --command '<JSON argv>' where "{port}" is
// replaced by a free loopback port, --ready-path (default /v1/models), --served-model (the model
// name the server expects), optional --env '<JSON>' and --api-key. --parallel-arg '<JSON argv>'
// is appended for the batch phase ("{parallel}" replaced); without it the batch phase reuses the
// server as started.
async function startOpenAI({ parallel } = {}) {
  const port = await freePort();
  const fill = (part) => String(part).replaceAll("{port}", String(port)).replaceAll("{parallel}", String(parallel ?? 1));
  const argv = JSON.parse(args.get("command")).map(fill);
  if (parallel && args.get("parallel-arg")) argv.push(...JSON.parse(args.get("parallel-arg")).map(fill));
  const env = { ...process.env, ...Object.fromEntries(Object.entries(JSON.parse(args.get("env") ?? "{}")).map(([k, v]) => [k, fill(v)])) };
  const child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], env, detached: true });
  const apiKey = args.get("api-key") ?? "";
  const s = { pid: child.pid, child, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey, model: args.get("served-model") ?? "model",
    async stop() {
      // Detached group: stop the whole tree this script started (servers that fork workers).
      try { process.kill(-child.pid, "SIGTERM"); } catch {}
      const exited = await Promise.race([new Promise((r) => (child.exitCode !== null || child.signalCode ? r(true) : child.once("exit", () => r(true)))), sleep(20_000).then(() => false)]);
      if (!exited) { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
    } };
  server = s; track(child);
  const started = performance.now();
  const readyPath = args.get("ready-path") ?? "/v1/models";
  await waitHttp(`http://127.0.0.1:${port}${readyPath}`, apiKey ? { authorization: `Bearer ${apiKey}` } : {}, Number(args.get("ready-timeout-ms") ?? 900_000));
  s.loadPhase = { kind: `process start to ${readyPath} ok`, seconds: Number(((performance.now() - started) / 1000).toFixed(3)), argv };
  if (s.model === "auto") {
    // The first id the server lists (servers that name the model after its folder or repo).
    const listed = await (await fetch(`${s.baseUrl}/models`, { headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} })).json();
    s.model = listed.data?.[0]?.id ?? "model";
    s.loadPhase.servedModel = s.model;
  }
  return s;
}

const starters = { orvlet: startOrvlet, "mlx-lm": startMlxLm, "llama-server": startLlamaServer, ollama: startOllama, openai: startOpenAI };

// ---------- one streamed chat request ----------
async function chat(content, max = maxTokens) {
  if (freeDisk() < minFreeBytes) throw new Error(`free disk ${(freeDisk() / 1e9).toFixed(1)} GB is below the guard`);
  const started = performance.now();
  const body = { model: server.model, messages: [{ role: "user", content }], max_tokens: max, temperature: 0, stream: true,
    stream_options: { include_usage: true }, ...(args.get("no-template-kwargs") ? {} : { chat_template_kwargs: { enable_thinking: think } }),
    ...JSON.parse(args.get("extra-body") ?? "{}") };
  const response = await fetch(`${server.baseUrl}/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json", ...(server.apiKey ? { authorization: `Bearer ${server.apiKey}` } : {}) },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  let first, last, text = "", reasoning = "", usage, chunks = 0, finish, buffer = "";
  const decoder = new TextDecoder();
  for await (const piece of response.body) {
    buffer += decoder.decode(piece, { stream: true });
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      let event; try { event = JSON.parse(data); } catch { continue; }
      const choice = event.choices?.[0];
      const delta = choice?.delta ?? {};
      const piece2 = delta.content ?? "";
      const thought = delta.reasoning ?? delta.reasoning_content ?? "";
      if (piece2 || thought) { const now = performance.now(); first ??= now; last = now; text += piece2; reasoning += thought; chunks++; }
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (event.usage) usage = event.usage;
    }
  }
  const ended = performance.now();
  const ttft = (first ?? ended) - started;
  const outputTokens = usage?.completion_tokens ?? chunks;
  return {
    ttftMs: Number(ttft.toFixed(1)), totalMs: Number((ended - started).toFixed(1)), promptTokens: usage?.prompt_tokens,
    cachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0, outputTokens, streamedChunks: chunks, finishReason: finish,
    prefillTokensPerSecond: usage?.prompt_tokens ? Number((usage.prompt_tokens / (ttft / 1000)).toFixed(1)) : undefined,
    decodeTokensPerSecond: first && last > first && outputTokens > 1 ? Number(((outputTokens - 1) / ((last - first) / 1000)).toFixed(2)) : undefined,
    firstMs: first, lastMs: last, startedMs: started, endedMs: ended,
    speculative: usage?.speculative_decoding, completionDetails: usage?.completion_tokens_details,
    textSha256: sha(text + "\u0000" + reasoning), text: text.slice(0, 4000), reasoning: reasoning ? reasoning.slice(0, 4000) : undefined,
  };
}
const median = (values) => { const v = values.filter((x) => typeof x === "number").sort((a, b) => a - b); if (!v.length) return undefined; const m = Math.floor(v.length / 2); return v.length % 2 ? v[m] : Number(((v[m - 1] + v[m]) / 2).toFixed(2)); };

async function batchRound(round) {
  const prompts = Array.from({ length: batch }, (_, i) => promptOfTokens(512, `batch${batch}-r${round}-q${i}`));
  const started = performance.now();
  const results = await Promise.all(prompts.map((p) => chat(p)));
  const ended = performance.now();
  const tokens = results.reduce((sum, r) => sum + (r.outputTokens ?? 0), 0);
  const firstAll = Math.max(...results.map((r) => r.firstMs ?? ended));
  const lastAll = Math.max(...results.map((r) => r.lastMs ?? ended));
  return {
    round, wallMs: Number((ended - started).toFixed(1)), outputTokens: tokens,
    aggregateTokensPerSecond: Number((tokens / ((ended - started) / 1000)).toFixed(2)),
    // Decode-phase aggregate: tokens emitted after every request has started streaming.
    perRequestDecode: results.map((r) => r.decodeTokensPerSecond), perRequestTtftMs: results.map((r) => r.ttftMs),
    allStreamingSpanMs: Number((lastAll - firstAll).toFixed(1)), textSha256: results.map((r) => r.textSha256),
  };
}

// ---------- main ----------
const receipt = {
  schema: "orvlet.perf-matrix-cell.v1", runtime, label: args.get("label"), model: args.get("model") ?? args.get("model-path"),
  modelPath: args.get("model-path"), sizes, runs, maxTokens, batch, context, think, startedAt: new Date().toISOString(),
  host: { freeDiskStart: freeDisk() }, requests: [], batchRounds: [],
  ...(args.get("engine-env") ? { engineEnv: JSON.parse(args.get("engine-env")) } : {}),
};
let thermal; try { thermal = execFileSync("/usr/bin/pmset", ["-g", "therm"], { encoding: "utf8" }).trim(); } catch {}
receipt.host.pmsetThermStart = thermal;
const save = () => writeFileSync(out, `${JSON.stringify(receipt, null, 1)}\n`);
process.on("SIGTERM", async () => { receipt.error = "SIGTERM (time limit)"; save(); try { await server?.stop(); } catch {} process.exit(143); });
try {
  const coldStart = performance.now();
  server = await starters[runtime]();
  receipt.loadPhase = server.loadPhase;
  receipt.servedModel = server.model;
  const firstAnswer = await chat("Say OK.", 1);
  receipt.coldStartToFirstTokenSeconds = Number(((performance.now() - coldStart) / 1000).toFixed(3));
  receipt.firstRequest = firstAnswer;
  receipt.steadyOneToken = await chat("Say OK.", 1);
  for (const size of sizes) {
    for (let run = 0; run <= runs; run++) {
      // run 0 is a warm-up of this size (shader/graph compile for the shape); kept but not in medians.
      const sample = await chat(promptOfTokens(size, `s${size}-r${run}`));
      receipt.requests.push({ size, run, warmup: run === 0, ...sample });
      console.error(`${runtime} size ${size} run ${run}: prompt ${sample.promptTokens} ttft ${sample.ttftMs} ms prefill ${sample.prefillTokensPerSecond} decode ${sample.decodeTokensPerSecond} out ${sample.outputTokens}`);
      save();
    }
  }
  receipt.peakAfterSingle = peak(peakPids());
  if (server.loadPhase?.kind === "engine control load") {
    try { const status = await server.request("status"); receipt.engineStatus = { memory: status.memory, model: status.model }; } catch (e) { receipt.engineStatusError = String(e.message); }
  }
  if (batch > 1) {
    // Batch phase: restart with the runtime's own parallel setting where it needs one.
    if (runtime !== "mlx-lm") {
      await server.stop();
      await sleep(2000);
      try {
        server = runtime === "orvlet" ? await startOrvlet({ parallel: batch }) : await starters[runtime]({ parallel: batch });
        receipt.batchLoadPhase = server.loadPhase;
      } catch (error) {
        receipt.batchError = `parallel ${batch} load refused: ${String(error.message ?? error)}`;
        server = runtime === "orvlet" ? await startOrvlet() : await starters[runtime]();
        receipt.batchLoadPhase = { ...server.loadPhase, note: "serial fallback after the refusal above" };
      }
      await chat("Say OK.", 1);
    }
    for (let round = 0; round <= runs; round++) {
      const result = await batchRound(round);
      receipt.batchRounds.push({ warmup: round === 0, ...result });
      console.error(`${runtime} batch ${batch} round ${round}: aggregate ${result.aggregateTokensPerSecond} tok/s`);
      save();
    }
  }
  receipt.peakEnd = peak(peakPids());
} catch (error) {
  receipt.error = String(error?.stack ?? error);
  console.error(`${runtime} failed: ${receipt.error}`);
  process.exitCode = 1;
} finally {
  try { await server?.stop(); } catch {}
  // Summary medians over measured (non-warm-up) runs.
  receipt.summary = {};
  for (const size of sizes) {
    const rows = receipt.requests.filter((r) => r.size === size && !r.warmup);
    receipt.summary[size] = rows.length ? {
      promptTokens: median(rows.map((r) => r.promptTokens)), ttftMs: median(rows.map((r) => r.ttftMs)),
      prefillTokensPerSecond: median(rows.map((r) => r.prefillTokensPerSecond)), decodeTokensPerSecond: median(rows.map((r) => r.decodeTokensPerSecond)),
      outputTokens: median(rows.map((r) => r.outputTokens)), deterministic: new Set(rows.map((r) => r.textSha256)).size === 1 ? "same text every run" : "text differs across runs",
    } : undefined;
  }
  const rounds = receipt.batchRounds.filter((r) => !r.warmup);
  if (rounds.length) receipt.summary.batch = { aggregateTokensPerSecond: median(rounds.map((r) => r.aggregateTokensPerSecond)), perRequestDecode: median(rounds.flatMap((r) => r.perRequestDecode)) };
  // Lifetime-peak footprint summed over the runtime's process tree, per phase (the batch phase
  // restarts most runtimes with a larger context, so its peak is reported separately).
  const treePeak = (p) => (p ? Object.values(p).reduce((sum, v) => sum + (v.peakFootprint ?? 0), 0) : undefined);
  receipt.summary.peakFootprintSingleBytes = treePeak(receipt.peakAfterSingle);
  receipt.summary.peakFootprintBatchBytes = treePeak(receipt.peakEnd);
  receipt.endedAt = new Date().toISOString();
  receipt.host.freeDiskEnd = freeDisk();
  save();
  logStream.end();
}
