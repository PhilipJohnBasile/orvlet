#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2014 family receipts: one real checkpoint, load/chat/stream/tool/memory plus an optional
// target-native MTP arm (the checkpoint's own mtp.safetensors sidecar). Speaks the engine control
// protocol, then the loopback OpenAI API. No downloads, no model copies, one engine per arm.
//
// Usage:
//   node scripts/n2-family-receipt.mjs --engine-binary <bin> --model-dir <dir> --out <json>
//        [--models-root ~/.orvlet/models] [--label 3.5-0.8B] [--mtp-depth 1]
//        [--checks load,chat,stream,tool,bench] [--contexts 1024,4096] [--runs 2]
//        [--max-tokens 128] [--context 8192]
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, loadavg } from "node:os";
import { dirname, join, resolve } from "node:path";
import http from "node:http";

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; };
const binary = resolve(arg("engine-binary"));
const modelDir = resolve(arg("model-dir"));
const modelsRoot = resolve(arg("models-root", join(homedir(), ".orvlet/models")));
const out = resolve(arg("out", "/tmp/n2-family-receipt.json"));
const label = arg("label", modelDir.split("/").pop());
const mtpDepth = arg("mtp-depth") ? Number(arg("mtp-depth")) : null;
const draftDir = arg("draft") ? resolve(arg("draft")) : null;
const draftTokens = arg("draft-tokens") ? Number(arg("draft-tokens")) : null;
const textOnly = arg("text-only") === "true";
const row = Number(arg("row", "2014"));
const checks = new Set(arg("checks", "load,chat,stream,tool,bench").split(","));
const contexts = arg("contexts", "1024,4096").split(",").map(Number);
const runs = Number(arg("runs", "2"));
const maxTokens = Number(arg("max-tokens", "128"));
const contextTokens = Number(arg("context", "8192"));
const chatMax = Number(arg("chat-max-tokens", "96"));
const streamMax = Number(arg("stream-max-tokens", "96"));
const toolMax = Number(arg("tool-max-tokens", "160"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function sha256File(path) {
  return new Promise((resolveHash, reject) => {
    const h = createHash("sha256");
    createReadStream(path).on("data", (d) => h.update(d)).on("end", () => resolveHash(h.digest("hex"))).on("error", reject);
  });
}
function revisionOf(dir) {
  const meta = join(dir, ".cache/huggingface/download/config.json.metadata");
  if (existsSync(meta)) {
    const first = readFileSync(meta, "utf8").split("\n")[0].trim();
    if (/^[0-9a-f]{40}$/.test(first)) return { revision: first, source: "huggingface cache config.json.metadata" };
  }
  return { revision: null, source: "no huggingface cache revision metadata on disk" };
}
function sidecarInfo(dir) {
  const side = join(dir, "mtp.safetensors");
  return existsSync(side) ? { name: "mtp.safetensors", bytes: statSync(side).size } : null;
}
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
let finished = false;
const child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"], detached: true, env: { ...process.env, HF_HUB_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1", TRANSFORMERS_OFFLINE: "1" } });
const lines = []; const stderrTail = []; const waiting = new Map(); let buf = "";
child.stdout.on("data", (c) => {
  buf += c; let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1); lines.push(line);
    try { const m = JSON.parse(line); if (m.type === "response" && waiting.has(m.id)) waiting.get(m.id)(m); } catch {}
  }
});
child.stderr.on("data", (c) => { for (const l of String(c).split("\n")) if (l.trim()) stderrTail.push(l.trim()); if (stderrTail.length > 400) stderrTail.splice(0, stderrTail.length - 400); });
// An engine that dies mid-request must fail the receipt with its own last lines, not leave the
// script hanging on an unsettled request.
child.on("exit", (code, signal) => {
  if (finished) return;
  result.error = `engine exited code=${code} signal=${signal}`;
  try { writeFileSync(out, JSON.stringify(result, null, 2)); } catch {}
  process.stderr.write(`engine exited code=${code} signal=${signal}\n${stderrTail.slice(-40).join("\n")}\n`);
  process.exit(code ?? 1);
});
function control(method, params, timeoutMs = 900_000) {
  const id = randomUUID();
  return new Promise((resolveCtl, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
    waiting.set(id, (m) => { clearTimeout(timer); waiting.delete(id); if (m.ok) resolveCtl(m.result); else reject(new Error(JSON.stringify(m.error ?? m).slice(0, 500))); });
    child.stdin.write(JSON.stringify({ type: "request", id, method, params }) + "\n");
  });
}
const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };
process.on("exit", killGroup);

function usageOf(json) {
  const u = json?.usage ?? {};
  return {
    promptTokens: u.prompt_tokens ?? null, completionTokens: u.completion_tokens ?? null,
    cachedPromptTokens: u.prompt_tokens_details?.cached_tokens ?? null,
    speculative: u.speculative_decoding ?? null, completionDetails: u.completion_tokens_details ?? null,
  };
}
function memoryOf(status) {
  const m = status?.memory ?? {};
  return {
    mlxActiveBytes: m.mlxActiveBytes ?? null, mlxCacheBytes: m.mlxCacheBytes ?? null,
    mlxPeakBytes: m.mlxPeakBytes ?? null, processFootprintBytes: m.processFootprintBytes ?? null,
    physicalBytes: m.physicalBytes ?? null, kvCacheBytes: m.kvCacheBytes ?? null,
    budgetBytes: m.budgetBytes ?? null, availableBytes: m.availableBytes ?? null,
    residentBytes: m.reservedBytes ?? null, processDiskReadBytes: m.processDiskReadBytes ?? null,
  };
}

const result = {
  row, label, generatedAt: new Date().toISOString(), engineBinary: binary,
  engineBinarySha256: await sha256File(binary), modelDir, modelsRoot, mtpDepth,
  draftDir, draftTokens, textOnly,
  host: { chip: "Apple M5 Max", memoryBytes: 137438953472, loadAverage: loadavg() },
  checks: [...checks], contexts, runs, maxTokens, contextTokens,
  model: {
    folder: modelDir.split("/").pop(),
    ...revisionOf(modelDir),
    configSha256: await sha256File(join(modelDir, "config.json")),
    weightBytes: (() => { const index = join(modelDir, "model.safetensors.index.json"); if (!existsSync(index)) return null; try { return JSON.parse(readFileSync(index, "utf8")).metadata?.total_size ?? null; } catch { return null; } })(),
    sidecar: sidecarInfo(modelDir),
    configModelType: (() => { try { return JSON.parse(readFileSync(join(modelDir, "config.json"), "utf8")).model_type ?? null; } catch { return null; } })(),
    configTextModelType: (() => { try { return JSON.parse(readFileSync(join(modelDir, "config.json"), "utf8")).text_config?.model_type ?? null; } catch { return null; } })(),
  },
  phases: {}, stderrTail,
};

try {
  child.stdin.write(JSON.stringify({ type: "hello", protocol: 1, token, options: { home: "/nonexistent", idleUnloadSeconds: 3600, promptReuse: false, libraryFolders: [{ id: "n2", path: modelsRoot }] } }) + "\n");
  for (let i = 0; i < 1200 && !lines.some((l) => /"type":\s*"ready"/.test(l)); i++) await sleep(100);
  const readyLine = lines.find((l) => /"type":\s*"ready"/.test(l));
  if (!readyLine) throw new Error("engine did not become ready");
  const ready = JSON.parse(readyLine);
  result.engineVersion = ready.version;
  result.engineProtocol = ready.protocol;
  const listed = await control("listModels", { refresh: true }, 300_000);
  const models = listed.models ?? listed;
  const listedModel = models.find((m) => String(m.location ?? m.path ?? m.directory ?? "").startsWith(modelDir))
    ?? models.find((m) => String(m.id ?? "").endsWith(modelDir.split("/").pop()));
  if (!listedModel) throw new Error(`model not listed: ${JSON.stringify(models).slice(0, 600)}`);
  result.model.id = listedModel.id;
  result.model.listed = listedModel;
  const listedDraft = draftDir
    ? models.find((m) => String(m.location ?? m.path ?? m.directory ?? "").startsWith(draftDir))
    : null;
  if (draftDir && !listedDraft) throw new Error(`draft model not listed: ${draftDir}`);
  if (listedDraft) {
    result.draft = {
      id: listedDraft.id,
      folder: draftDir.split("/").pop(),
      ...revisionOf(draftDir),
      configSha256: await sha256File(join(draftDir, "config.json")),
      weightBytes: (() => { try { return statSync(join(draftDir, "model.safetensors")).size; } catch { return null; } })(),
      architectures: (() => { try { return JSON.parse(readFileSync(join(draftDir, "config.json"), "utf8")).architectures ?? null; } catch { return null; } })(),
      dflash: (() => { try { return JSON.parse(readFileSync(join(draftDir, "config.json"), "utf8")).dflash_config ?? null; } catch { return null; } })(),
    };
  }

  const loadParams = { model: listedModel.id, contextTokens, ...(mtpDepth ? { mtpDepth } : {}),
    ...(textOnly ? { textOnly: true } : {}),
    ...(listedDraft ? { draftModel: listedDraft.id, draftTokens: draftTokens ?? 3 } : {}) };
  const t0 = performance.now();
  await control("load", loadParams, 900_000);
  result.phases.load = { requested: loadParams, wallSeconds: (performance.now() - t0) / 1000 };
  let status = await control("status", {}, 60_000);
  result.phases.load.statusModel = status.model ?? null;
  result.phases.load.memory = memoryOf(status);

  async function chatOnce(name, body, { stream = false } = {}) {
    const started = performance.now();
    let first = null, last = null, text = "", buffer = "", usage = null, finish = null, reasoning = "";
    let response;
    if (stream) {
      response = await request(ready.port, "/v1/chat/completions", { method: "POST", token, body: { ...body, stream: true, stream_options: { include_usage: true } }, onChunk: (piece) => {
        buffer += piece; let i;
        while ((i = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1);
          if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
          let json; try { json = JSON.parse(line.slice(5)); } catch { continue; }
          if (json.usage) usage = json.usage;
          const choice = json.choices?.[0];
          if (choice?.finish_reason) finish = choice.finish_reason;
          const delta = choice?.delta;
          const piece2 = delta?.content ?? "";
          const think = delta?.reasoning_content ?? delta?.reasoning ?? "";
          if (think) reasoning += think;
          if (piece2) { const now = performance.now(); first ??= now; last = now; text += piece2; }
        }
      } });
      if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${response.text.slice(0, 300)}`);
      const elapsed = (performance.now() - started) / 1000;
      const u = usage ?? {};
      return {
        name, status: response.status, stream: true, elapsedSeconds: elapsed,
        timeToFirstTokenMs: first === null ? null : first - started,
        decodeSeconds: first !== null && last !== null ? (last - first) / 1000 : null,
        decodeTokensPerSecond: u.completion_tokens > 1 && last > first ? (u.completion_tokens - 1) / ((last - first) / 1000) : null,
        promptTokens: u.prompt_tokens ?? null, completionTokens: u.completion_tokens ?? null,
        finishReason: finish, content: text, reasoning, usage: usageOf({ usage: u }),
        textSha256_16: createHash("sha256").update(text).digest("hex").slice(0, 16),
      };
    }
    response = await request(ready.port, "/v1/chat/completions", { method: "POST", token, body: { ...body, stream: false } });
    if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${response.text.slice(0, 300)}`);
    let json; try { json = JSON.parse(response.text); } catch { throw new Error(`non-JSON response: ${response.text.slice(0, 200)}`); }
    const choice = json.choices?.[0];
    const message = choice?.message ?? {};
    return {
      name, status: response.status, stream: false, elapsedSeconds: (performance.now() - started) / 1000,
      timeToFirstTokenMs: null, finishReason: choice?.finish_reason ?? null,
      promptTokens: json.usage?.prompt_tokens ?? null, completionTokens: json.usage?.completion_tokens ?? null,
      content: message.content ?? "", reasoning: message.reasoning_content ?? message.reasoning ?? "",
      toolCalls: message.tool_calls ?? [], usage: usageOf(json),
      textSha256_16: createHash("sha256").update(message.content ?? "").digest("hex").slice(0, 16),
    };
  }
  const base = { model: listedModel.id, temperature: 0, chat_template_kwargs: { enable_thinking: false } };

  const flush = () => { try { writeFileSync(out, JSON.stringify(result, null, 2)); } catch {} };
  if (checks.has("chat")) {
    try {
      result.phases.chat = await chatOnce("chat", { ...base, max_tokens: chatMax, messages: [{ role: "user", content: "In two short sentences, explain why a city might replace a diesel bus fleet with electric buses." }] });
      status = await control("status", {}, 60_000);
      result.phases.chat.memoryAfter = memoryOf(status);
      result.phases.chat.statusMtpAcceptance = status.model?.mtpAcceptance ?? null;
      result.phases.chat.statusSpeculativeVerification = status.model?.speculativeVerification ?? null;
    } catch (error) { result.phases.chat = { error: String(error?.message ?? error) }; }
    flush();
  }
  if (checks.has("stream")) {
    try {
      result.phases.stream = await chatOnce("stream", { ...base, max_tokens: streamMax, messages: [{ role: "user", content: "Count from 1 to 12, one number per line, then stop." }] }, { stream: true });
      status = await control("status", {}, 60_000);
      result.phases.stream.memoryAfter = memoryOf(status);
      result.phases.stream.statusMtpAcceptance = status.model?.mtpAcceptance ?? null;
      result.phases.stream.statusSpeculativeVerification = status.model?.speculativeVerification ?? null;
    } catch (error) { result.phases.stream = { error: String(error?.message ?? error) }; }
  }
  if (checks.has("tool")) {
    try {
      const tools = [{ type: "function", function: { name: "get_weather", description: "Return the current weather for one city.", parameters: { type: "object", properties: { city: { type: "string", description: "City name" } }, required: ["city"] } } }];
      result.phases.tool = await chatOnce("tool", { ...base, max_tokens: toolMax, tools, tool_choice: "auto", messages: [{ role: "user", content: "What is the weather in Paris right now? Use the get_weather tool with city Paris." }] });
      status = await control("status", {}, 60_000);
      result.phases.tool.memoryAfter = memoryOf(status);
      result.phases.tool.statusMtpAcceptance = status.model?.mtpAcceptance ?? null;
      result.phases.tool.statusSpeculativeVerification = status.model?.speculativeVerification ?? null;
    } catch (error) { result.phases.tool = { error: String(error?.message ?? error) }; }
  }
  if (checks.has("bench")) {
    result.phases.bench = {};
    try {
      // Warmup: Metal kernels compile on the first real decode.
      await chatOnce("warmup", { ...base, max_tokens: 16, messages: [{ role: "user", content: "Write one sentence about trains." }] }, { stream: true });
      for (const context of contexts) {
        const samples = [];
        for (let i = 0; i < runs; i++) {
          try {
            const sample = await chatOnce(`bench-${context}-${i}`, { ...base, max_tokens: maxTokens, messages: [{ role: "user", content: promptOfTokens(context) }] }, { stream: true });
            status = await control("status", {}, 60_000);
            sample.memoryAfter = memoryOf(status);
            sample.statusMtpAcceptance = status.model?.mtpAcceptance ?? null;
            sample.statusMtpDepth = status.model?.mtpDepth ?? null;
            samples.push(sample);
          } catch (error) { samples.push({ error: String(error?.message ?? error) }); }
        }
        const good = samples.filter((s) => !s.error);
        result.phases.bench[context] = {
          samples, prefillTokensPerSecond: median(good.filter((s) => s.timeToFirstTokenMs).map((s) => (s.promptTokens ?? 0) / (s.timeToFirstTokenMs / 1000))),
          decodeTokensPerSecond: median(good.filter((s) => s.decodeTokensPerSecond).map((s) => s.decodeTokensPerSecond)),
          identicalRuns: good.length > 0 && new Set(good.map((s) => s.textSha256_16)).size === 1,
        };
      }
    } catch (error) { result.phases.bench.error = String(error?.message ?? error); }
    flush();
  }
  const finalStatus = await control("status", {}, 60_000);
  result.finalStatus = { state: finalStatus.state, model: finalStatus.model ?? null, memory: memoryOf(finalStatus) };
} catch (error) {
  result.error = String(error?.message ?? error);
  console.error(result.error);
  process.exitCode = 1;
} finally {
  finished = true;
  killGroup();
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2));
  console.error(`${label}: ${result.error ? `ERROR ${result.error}` : "ok"} -> ${out}`);
}
