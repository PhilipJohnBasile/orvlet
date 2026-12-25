#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Measures an OpenAI-compatible local server the same way for every runtime
// (specs/orvlet-engine.md, "Benchmarks"): time to first token, prompt and generation speed and
// memory, over streamed Chat Completions on this Mac.
//
//   node bench.mjs --engine <orvlet-engine binary> --model <id> [--sizes 128,2048,8192] [--runs 5]
//   node bench.mjs --base-url http://127.0.0.1:8080/v1 --model <id> --pid <server pid> [...]
//
// With --engine the script starts its own engine (random token on stdin), loads the model through
// the control channel, measures, unloads and ends the engine. Nothing is downloaded.
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { benchEngineStatus } from "./bench-engine-status.mjs";

const args = new Map();
for (let index = 2; index < process.argv.length; index += 2) args.set(process.argv[index].replace(/^--/u, ""), process.argv[index + 1]);
const model = args.get("model");
if (!model) throw new Error("--model is required");
const sizes = (args.get("sizes") ?? "128,2048,8192").split(",").map(Number);
const runs = Number(args.get("runs") ?? 5);
const maxTokens = Number(args.get("max-tokens") ?? 128);

// Fixed English text; each request starts with a unique line so no runtime can reuse a cached prefix
// from an earlier request unless the test asks for it.
const CORPUS = `The engine keeps one model resident and admits each request against a memory budget. \
Requests take turns in arrival order, and the key value cache grows with the tokens a turn holds. \
A model that is not loaded is loaded when a request names it, and idle models are unloaded later. `;

function promptOfTokens(tokens, nonce) {
  // About 4 characters per token for this text; the server reports the exact count.
  const characters = Math.max(16, tokens * 4 - 80);
  let text = `Request ${nonce}. Read the notes, then answer in one short paragraph what they describe.\n\n`;
  let counter = 0;
  while (text.length < characters) text += `Note ${++counter}: ${CORPUS}`;
  return text.slice(0, characters);
}

let engine;
let baseUrl = args.get("base-url");
let apiKey = args.get("api-key") ?? "";
let pid = args.get("pid") ? Number(args.get("pid")) : undefined;
let loadSeconds;

async function startEngine(binary) {
  const token = randomBytes(32).toString("hex");
  const child = spawn(binary, [], { stdio: ["pipe", "pipe", "inherit"] });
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
  child.stdin.write(`${JSON.stringify({ type: "hello", protocol: 1, token, options: { idleUnloadSeconds: 0, promptReuse: true, ...(process.env.ORVLET_BENCH_LIBRARY_FOLDER ? { libraryFolders: [{ id: "bench", path: process.env.ORVLET_BENCH_LIBRARY_FOLDER }] } : {}) } })}\n`);
  const announced = await ready;
  return { child, request, token, port: announced.port, pid: announced.pid };
}

function residentBytes(processId) {
  if (!processId) return undefined;
  try {
    // RSS from ps: cheap enough to sample every second without disturbing the measurement. MLX's
    // unified-memory buffers are mapped into the process, so they are counted.
    const kilobytes = Number(execFileSync("/bin/ps", ["-o", "rss=", "-p", String(processId)], { encoding: "utf8" }).trim());
    return Number.isFinite(kilobytes) ? kilobytes * 1024 : undefined;
  } catch {
    return undefined;
  }
}

let peakResident = 0;
const sampler = setInterval(() => {
  const bytes = residentBytes(pid);
  if (bytes && bytes > peakResident) peakResident = bytes;
}, 1000);

async function chat(messages) {
  const started = performance.now();
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    // Qwen3-style templates think unless told not to; the engine turns thinking off for them, so the
    // comparison asks every server for the same (the engine ignores this field).
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0, stream: true,
      stream_options: { include_usage: true }, chat_template_kwargs: { enable_thinking: args.get("thinking") === "true" } }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  let first, last, text = "", usage, chunks = 0;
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
      const delta = event.choices?.[0]?.delta;
      const piece = delta?.content ?? delta?.reasoning ?? delta?.reasoning_content ?? "";
      if (piece) {
        const now = performance.now();
        first ??= now;
        last = now;
        text += piece;
        chunks++;
      }
      if (event.usage) usage = event.usage;
    }
  }
  const ttft = (first ?? performance.now()) - started;
  const promptTokens = usage?.prompt_tokens;
  const outputTokens = usage?.completion_tokens ?? chunks;
  return {
    ttftMs: Math.round(ttft),
    promptTokens,
    cachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
    outputTokens,
    promptTokensPerSecond: promptTokens ? Math.round((promptTokens / ttft) * 1000) : undefined,
    generationTokensPerSecond:
      first && last && outputTokens > 1 && last > first ? Number(((outputTokens - 1) / ((last - first) / 1000)).toFixed(1)) : undefined,
    text,
  };
}

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};

try {
  if (args.get("engine")) {
    engine = await startEngine(args.get("engine"));
    baseUrl = `http://127.0.0.1:${engine.port}/v1`;
    apiKey = engine.token;
    pid = engine.pid;
    const started = performance.now();
    await engine.request("load", { model });
    loadSeconds = Number(((performance.now() - started) / 1000).toFixed(2));
  }
  const results = { model, baseUrl: baseUrl.replace(/:\d+\//u, ":<port>/"), maxTokens, runs, loadSeconds, sizes: [] };
  let nonce = 0;
  let cold;
  for (const size of sizes) {
    const samples = [];
    for (let run = 0; run < runs + (cold ? 0 : 1); run++) {
      const sample = await chat([{ role: "user", content: promptOfTokens(size, `${Date.now()}-${++nonce}`) }]);
      if (!cold) {
        cold = { size, ...sample, text: undefined };
        continue;
      }
      samples.push(sample);
    }
    const ttft = samples.map((sample) => sample.ttftMs);
    const summarize = (key) => {
      const values = samples.map((sample) => sample[key]).filter((value) => typeof value === "number");
      return values.length ? { p50: percentile(values, 50), p95: percentile(values, 95) } : undefined;
    };
    results.sizes.push({
      requestedTokens: size,
      promptTokens: samples[0]?.promptTokens,
      ttftMs: { p50: percentile(ttft, 50), p95: percentile(ttft, 95) },
      promptTokensPerSecond: summarize("promptTokensPerSecond"),
      generationTokensPerSecond: summarize("generationTokensPerSecond"),
      outputTokens: summarize("outputTokens"),
    });
  }
  results.cold = cold;
  // Prompt reuse: a follow-up that repeats the previous conversation, as an agent's next step does.
  const base = promptOfTokens(sizes.at(-1), `reuse-${Date.now()}`);
  const firstTurn = await chat([{ role: "user", content: base }]);
  const followUp = await chat([
    { role: "user", content: base },
    { role: "assistant", content: firstTurn.text },
    { role: "user", content: "Now summarize that in five words." },
  ]);
  results.reuse = {
    firstTurn: { ttftMs: firstTurn.ttftMs, promptTokens: firstTurn.promptTokens },
    followUp: { ttftMs: followUp.ttftMs, promptTokens: followUp.promptTokens, cachedTokens: followUp.cachedTokens },
  };
  if (engine) {
    const status = await engine.request("status");
    results.engineStatus = benchEngineStatus(status);
    await engine.request("unload");
    const after = await engine.request("status");
    results.afterUnload = { mlxActiveBytes: after.memory.mlxActiveBytes, processFootprintBytes: after.memory.processFootprintBytes };
  }
  results.peakResidentBytes = peakResident || undefined;
  console.log(JSON.stringify(results, null, 2));
} finally {
  clearInterval(sampler);
  if (engine) {
    engine.child.stdin.end();
    await new Promise((resolve) => engine.child.once("exit", resolve));
  }
}
