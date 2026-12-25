#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Needle-in-a-haystack check at a chosen context (row 2200): varied filler lines, one line holding a vault code at
// the given depth, one question. Starts its own engine like bench.mjs and loads the model with the beyond-256K
// confirmation.
//   ORVLET_BENCH_LIBRARY_FOLDER=<model dir> node needle.mjs --engine <bin> --model library/bench/_root --tokens 400000 --depth 0.5
import { spawn } from "node:child_process";
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { needlePrompt, sizeNeedlePrompt } from "./needle-prompt.mjs";

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/u, ""), process.argv[i + 1]);
const tokens = Number(args.get("tokens") ?? 400000);
const depth = Number(args.get("depth") ?? 0.5);
const maxTokens = Number(args.get("max-tokens") ?? 4096);
const contextWindow = Number(args.get("context") ?? tokens + 8192);
assert.notEqual(args.get("thinking"), "0", "Flint always reasons; this gate cannot disable thinking");
const code = `${Math.floor(Math.random() * 9000 + 1000)}-${randomBytes(2).toString("hex").toUpperCase()}`;
assert.ok(Number.isSafeInteger(tokens) && tokens >= 512 && tokens <= 1_048_576);
assert.ok(Number.isSafeInteger(contextWindow) && contextWindow <= 1_048_576 && contextWindow > tokens + maxTokens + 64);
assert.ok(Number.isSafeInteger(maxTokens) && maxTokens > 0 && maxTokens <= 32768);
needlePrompt(1, depth, code); // Validate placement before launching the owned Engine.

const token = randomBytes(32).toString("hex");
const child = spawn(args.get("engine"), [], { stdio: ["pipe", "pipe", "inherit"] });
const rl = createInterface({ input: child.stdout });
const waiting = new Map();
let readyResolve, readyReject;
const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
const closed = new Promise(resolve => child.once("close", resolve));
child.once("error", error => readyReject(error));
child.stdin.on("error", error => readyReject(error));
child.once("exit", (exitCode, signal) => {
  const error = new Error(`Owned needle Engine exited (${exitCode ?? signal})`);
  readyReject(error);
  for (const callback of waiting.values()) callback({ ok: false, error: { message: error.message } });
  waiting.clear();
});
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "ready") readyResolve(m);
  if (m.type === "response") waiting.get(m.id)?.(m);
});
let next = 0;
const request = (method, params) => new Promise((resolve, reject) => {
  const id = String(++next);
  waiting.set(id, (m) => { waiting.delete(id); if (m.ok) resolve(m.result); else reject(new Error(m.error.message)); });
  child.stdin.write(`${JSON.stringify({ type: "request", id, method, params })}\n`);
});
child.stdin.write(`${JSON.stringify({ type: "hello", protocol: 1, token, options: { idleUnloadSeconds: 0, promptReuse: false, libraryFolders: [{ id: "bench", path: process.env.ORVLET_BENCH_LIBRARY_FOLDER }] } })}\n`);
let result;
const started = Date.now();
try {
const readyTimer = setTimeout(() => readyReject(new Error("Owned needle Engine readiness timed out")), 60000);
let announced;
try { announced = await ready; } finally { clearTimeout(readyTimer); }
const { port } = announced;
const model = args.get("model");
// A "model files changed" refusal is retried after a visible pause, before prompt sizing.
for (let attempt = 1; ; attempt += 1) {
  try { await request("load", { model, contextTokens: contextWindow, acknowledgeBeyondRecommendedContext: contextWindow > 262144 }); break; }
  catch (error) { if (attempt >= 3) throw error; console.error(`load attempt ${attempt} failed: ${error.message}`); await new Promise((r) => setTimeout(r, 5000)); }
}
  const sizing = await sizeNeedlePrompt({ targetTokens: tokens, depth, code, count: async prompt => {
    const counted = await fetch(`http://127.0.0.1:${port}/apply-template`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }] }), signal: AbortSignal.timeout(60000),
    });
    const body = await counted.json();
    assert.equal(counted.status, 200, JSON.stringify(body.error));
    assert.equal(body.model, model, "The tokenizer utility returned another model");
    assert.ok(body.prompt.includes(code), "The rendered prompt lost the needle");
    console.error("needle-count: " + JSON.stringify({ tokens: body.tokens }));
    return body.tokens;
  } });
  const { prompt } = sizing;
  console.error("needle-input: " + JSON.stringify({ code, depth, requestedTokens: tokens, contextWindow,
    measuredPromptTokens: sizing.promptTokens, lines: sizing.lines, tokenizerCalls: sizing.calls,
    promptCharacters: prompt.length, promptSha256: createHash("sha256").update(prompt).digest("hex") }));
  const payload = JSON.stringify({ model, messages: [{ role: "user", content: prompt }], max_tokens: maxTokens, temperature: 0, stream: true, stream_options: { include_usage: true }, chat_template_kwargs: { enable_thinking: args.get("thinking") !== "0" } });
  // node:http has no headers timeout (fetch gives up after 300 s, shorter than a 400K prefill).
  const response = await new Promise((resolve, reject) => {
    const onExit = (exitCode, signal) => req.destroy(new Error(`Owned needle Engine exited during HTTP (${exitCode ?? signal})`));
    const req = http.request({ host: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(payload) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("aborted", () => reject(new Error("Needle HTTP response was aborted")));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    child.once("exit", onExit);
    req.on("close", () => child.removeListener("exit", onExit));
    req.on("error", reject);
    req.setTimeout(0);
    req.end(payload);
  });
  let content = "", reasoningText = "", usage, error;
  if (response.status !== 200) { try { error = JSON.parse(response.text).error; } catch { error = response.text.slice(0, 500); } }
  for (const line of response.text.split("\n")) {
    if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
    try {
      const event = JSON.parse(line.slice(5));
      const delta = event.choices?.[0]?.delta ?? {};
      content += delta.content ?? "";
      reasoningText += delta.reasoning_content ?? delta.reasoning ?? "";
      if (event.usage) usage = event.usage;
    } catch {}
  }
  if (response.status !== 200) throw new Error(`Needle HTTP ${response.status}: ${JSON.stringify(error)}`);
  assert.equal(usage?.prompt_tokens, sizing.promptTokens, "Generation and tokenizer utility prompt counts differ");
  const parsed = { usage };
  const answer = content;
  const reasoning = reasoningText;
  result = { code, depth, requestedTokens: tokens, contextWindow, measuredPromptTokens: sizing.promptTokens,
    tokenizerCalls: sizing.calls, fillerLines: sizing.lines, status: response.status, promptTokens: parsed.usage?.prompt_tokens, outputTokens: parsed.usage?.completion_tokens, seconds: (Date.now() - started) / 1000,
    answerHasCode: answer.includes(code), reasoningHasCode: reasoning.includes(code), answer, reasoning, error };
} catch (error) {
  result = { code, depth, requestedTokens: tokens, contextWindow, seconds: (Date.now() - started) / 1000, error: error.stack };
  process.exitCode = 1;
} finally {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  const escalation = setTimeout(() => child.kill("SIGKILL"), 20000);
  await closed;
  clearTimeout(escalation);
  rl.close();
}
console.log(JSON.stringify(result, null, 2));
