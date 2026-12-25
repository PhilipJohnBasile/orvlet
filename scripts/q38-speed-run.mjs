#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Qwen3.8-27B speed lane runner: starts the release Orvlet Engine, loads the target (optionally with an MTP head as the
// draft), and times greedy streams at matched contexts. Prefill tok/s = prompt tokens / time to first token; decode tok/s =
// (output tokens - 1) / (last - first token time). A fixed prompt per context lets runs be compared token for token:
// the sha256 of the generated text is recorded so a lever is kept only when it stays identical to the baseline.
// Usage: node scripts/q38-speed-run.mjs --engine-binary <orvlet-engine> --out <file.json> [--target <folder>] [--draft <folder>]
//        [--mtp-depth N (the target folder's own mtp.safetensors head)] [--draft-tokens N] [--load '{"kvBits":8}'] [--contexts 1024,4096] [--runs 3] [--max-tokens 256] [--label name]
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir, loadavg } from "node:os";
import { dirname, join, resolve } from "node:path";

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; };
const binary = resolve(arg("engine-binary"));
const out = resolve(arg("out", "/tmp/q38-speed-run.json"));
const target = resolve(arg("target", join(homedir(), ".orvlet/models/mlx-community--Qwen3.8-27B-4bit")));
const draft = arg("draft") ? resolve(arg("draft")) : null;
const draftTokens = Number(arg("draft-tokens", "3"));
const extraLoad = JSON.parse(arg("load", "{}"));
const contexts = arg("contexts", "1024,4096").split(",").map(Number);
const runs = Number(arg("runs", "3"));
const maxTokens = Number(arg("max-tokens", "256"));
const mtpDepth = arg("mtp-depth") ? Number(arg("mtp-depth")) : null;
const label = arg("label", draft ? "draft" : mtpDepth ? "mtp" : "baseline");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function request(port, path, { method = "GET", body, token, onChunk } = {}) {
  return new Promise((resolveReq, reject) => {
    const headers = { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let text = "";
      res.on("data", (d) => { text += d; onChunk?.(d.toString()); });
      res.on("end", () => resolveReq({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.setTimeout(30 * 60_000, () => req.destroy(new Error("timeout")));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

function promptOfTokens(tokens) {
  let text = "Read the notes below, then write a long, detailed essay about how a city could improve its public transport.\n\n";
  let n = 0;
  while (text.length < tokens * 3.05) { n += 1; text += `Note ${n}: bus route ${n % 41} runs every ${5 + (n % 7)} minutes and carries about ${100 + (n * 13) % 400} riders per hour.\n`; }
  return text;
}

const token = randomBytes(32).toString("hex");
const folders = [{ id: "target", path: target }, ...(draft ? [{ id: "draft", path: draft }] : [])];
const child = spawn(binary, [], { stdio: ["pipe", "pipe", "ignore"], detached: true, env: { ...process.env, HF_HUB_OFFLINE: "1" } });
const lines = []; const waiting = new Map(); let buf = "";
child.stdout.on("data", (c) => {
  buf += c; let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1); lines.push(line);
    try { const m = JSON.parse(line); if (m.type === "response" && waiting.has(m.id)) waiting.get(m.id)(m); } catch {}
  }
});
function control(method, params, timeoutMs = 600_000) {
  const id = randomUUID();
  return new Promise((resolveCtl, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
    waiting.set(id, (m) => { clearTimeout(timer); waiting.delete(id); if (m.ok) resolveCtl(m.result); else reject(new Error(JSON.stringify(m.error ?? m).slice(0, 400))); });
    child.stdin.write(JSON.stringify({ type: "request", id, method, params }) + "\n");
  });
}
const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };
process.on("exit", killGroup);

const result = { label, generatedAt: new Date().toISOString(), target, draft, draftTokens, mtpDepth, extraLoad, maxTokens, runs, contexts: {} };
try {
  child.stdin.write(JSON.stringify({ type: "hello", protocol: 1, token, options: { idleUnloadSeconds: 3600, promptReuse: false, home: "/nonexistent", libraryFolders: folders } }) + "\n");
  for (let i = 0; i < 600 && !lines.some((l) => /"type":\s*"ready"/.test(l)); i++) await sleep(100);
  const ready = JSON.parse(lines.find((l) => /"type":\s*"ready"/.test(l)));
  result.engineVersion = ready.version;
  const listed = await control("listModels", { refresh: true });
  const models = listed.models ?? listed;
  const find = (folder) => models.find((m) => String(m.location ?? m.path ?? "").startsWith(folder) || String(m.id).startsWith(folder === target ? "target" : "draft"));
  const targetModel = find(target); const draftModel = draft ? find(draft) : null;
  if (!targetModel) throw new Error(`target not listed: ${JSON.stringify(models).slice(0, 300)}`);
  result.targetId = targetModel.id; result.draftId = draftModel?.id ?? null;
  const loadParams = { model: targetModel.id, contextTokens: Math.max(...contexts) + maxTokens + 256, ...extraLoad, ...(draftModel ? { draftModel: draftModel.id, draftTokens } : {}), ...(mtpDepth ? { mtpDepth } : {}) };
  const t0 = performance.now();
  await control("load", loadParams, 1_800_000);
  result.loadSeconds = (performance.now() - t0) / 1000;

  async function measure(contextTokens) {
    const body = { model: targetModel.id, stream: true, temperature: 0, max_tokens: maxTokens, stream_options: { include_usage: true },
      messages: [{ role: "user", content: promptOfTokens(contextTokens) }] };
    let start = performance.now(), first = null, last = null, usage = null, buffer = "", text = "";
    const onChunk = (piece) => {
      buffer += piece; let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1);
        if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
        let json; try { json = JSON.parse(line.slice(5)); } catch { continue; }
        if (json.usage) usage = json.usage;
        const delta = json.choices?.[0]?.delta;
        const piece2 = delta?.content || delta?.reasoning_content || delta?.reasoning;
        if (piece2) { const now = performance.now(); first ??= now; last = now; text += piece2; }
      }
    };
    const res = await request(ready.port, "/v1/chat/completions", { method: "POST", body, token, onChunk });
    if (res.status !== 200 || first === null) throw new Error(`HTTP ${res.status}: ${res.text.slice(0, 200)}`);
    const promptTokens = usage?.prompt_tokens ?? contextTokens, outputTokens = usage?.completion_tokens ?? 0;
    return { promptTokens, outputTokens, prefillTps: promptTokens / ((first - start) / 1000), decodeTps: outputTokens > 1 && last > first ? (outputTokens - 1) / ((last - first) / 1000) : null, textSha: createHash("sha256").update(text).digest("hex").slice(0, 16) };
  }
  await measure(256);
  for (const context of contexts) {
    const samples = [];
    for (let i = 0; i < runs; i++) samples.push(await measure(context));
    result.contexts[context] = {
      loadAverage: loadavg()[0],
      samples, prefillMedian: median(samples.map((s) => s.prefillTps)), decodeMedian: median(samples.filter((s) => s.decodeTps).map((s) => s.decodeTps)),
      identicalRuns: new Set(samples.map((s) => s.textSha)).size === 1, textSha: samples[0].textSha,
    };
    console.error(`${label} ${context}: prefill ${result.contexts[context].prefillMedian.toFixed(0)} decode ${result.contexts[context].decodeMedian.toFixed(1)} sha ${samples[0].textSha}`);
  }
} catch (error) {
  result.error = String(error.message ?? error);
  console.error(result.error);
  process.exitCode = 1;
} finally {
  killGroup();
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2));
}
