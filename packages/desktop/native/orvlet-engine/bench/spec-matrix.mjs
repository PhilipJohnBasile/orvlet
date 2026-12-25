#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Speculative-decoding cell (specs/orvlet-engine-performance-qualification.md, "Emerging-engine
// matrix"): loads ONE target with ONE drafting configuration in the Orvlet Engine (or, with
// --runtime openai, any OpenAI-compatible server started by this script) and measures greedy
// decode speed and draft acceptance on three workloads (prose, code, rewrite-with-copy). Plain
// decoding is a separate cell with the same prompts, so the speed-up is a ratio of medians and
// greedy parity is a comparison of output hashes between cells.
//
//   node spec-matrix.mjs --engine <orvlet-engine> --models-dir <dir> --model <id> --label <name>
//        --engine-load '<json>' [--calibrate 1] --out <file> [--runs 3] [--max-tokens 256]
//   node spec-matrix.mjs --runtime openai --command '<json argv with {port}>' --served-model <id> ...
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, createWriteStream } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { createServer } from "node:net";

const args = new Map();
for (let index = 2; index < process.argv.length; index += 2) args.set(process.argv[index].replace(/^--/u, ""), process.argv[index + 1]);
const out = args.get("out");
const runs = Number(args.get("runs") ?? 3);
const maxTokens = Number(args.get("max-tokens") ?? 256);
const runtime = args.get("runtime") ?? "orvlet";
mkdirSync(dirname(out), { recursive: true });
const log = createWriteStream(`${out.replace(/\.json$/u, "")}-server.log`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (t) => createHash("sha256").update(t).digest("hex").slice(0, 16);
const freePort = () => new Promise((resolve) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

const CODE_FILE = `import json
from dataclasses import dataclass

@dataclass
class Item:
    name: str
    price: float
    quantity: int

def load_items(path):
    with open(path) as handle:
        data = json.load(handle)
    items = []
    for entry in data:
        items.append(Item(entry["name"], float(entry["price"]), int(entry["quantity"])))
    return items

def total_value(items):
    x = 0.0
    for item in items:
        x += item.price * item.quantity
    return x

def most_valuable(items):
    best = None
    x = -1.0
    for item in items:
        value = item.price * item.quantity
        if value > x:
            x = value
            best = item
    return best

def report(items):
    lines = []
    for item in items:
        lines.append(f"{item.name}: {item.quantity} x {item.price:.2f}")
    lines.append(f"Total: {total_value(items):.2f}")
    return "\\n".join(lines)
`;
const WORKLOADS = {
  prose: "Write a vivid, detailed short story of about 400 words about a lighthouse keeper who finds a message in a bottle. Use plain prose, no headings.",
  code: "Write a complete Python module that implements a thread-safe LRU cache class with get, put, delete and a capacity limit, with docstrings, followed by unittest tests that cover eviction order.",
  rewrite: `Rename the variable \`x\` to \`running_total\` everywhere in this file and return the whole updated file in one Python code block, with no explanation.\n\n\`\`\`python\n${CODE_FILE}\`\`\``,
};

let server;
async function startOrvlet() {
  const token = randomBytes(32).toString("hex");
  const child = spawn(args.get("engine"), [], { stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.on("data", (c) => log.write(c));
  const lines = createInterface({ input: child.stdout });
  const waiting = new Map();
  let readyResolve; const ready = new Promise((r) => (readyResolve = r));
  lines.on("line", (line) => { let m; try { m = JSON.parse(line); } catch { return; } if (m.type === "ready") readyResolve(m); if (m.type === "response") waiting.get(m.id)?.(m); });
  let next = 0;
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = String(++next);
    waiting.set(id, (m) => (m.ok ? resolve(m.result) : reject(new Error(m.error?.message ?? "error"))));
    child.stdin.write(`${JSON.stringify({ type: "request", id, method, params })}\n`);
  });
  child.stdin.write(`${JSON.stringify({ type: "hello", protocol: 1, token, options: { idleUnloadSeconds: 0, promptReuse: false, modelsDirectory: args.get("models-dir") } })}\n`);
  const announced = await ready;
  const params = { model: args.get("model"), contextTokens: 8192, ...JSON.parse(args.get("engine-load") ?? "{}") };
  const started = performance.now();
  const loaded = await request("load", params);
  const s = { child, request, baseUrl: `http://127.0.0.1:${announced.port}/v1`, apiKey: token, model: args.get("model"),
    load: { seconds: Number(((performance.now() - started) / 1000).toFixed(3)), params, loaded },
    async stop() { try { await request("unload"); } catch {} child.stdin.end(); child.kill("SIGTERM"); await sleep(500); if (child.exitCode === null) child.kill("SIGKILL"); } };
  if (args.get("calibrate")) {
    const t = performance.now();
    try { s.calibration = { result: await request("calibrateDraftTree", { model: args.get("model") }), seconds: (performance.now() - t) / 1000 }; }
    catch (error) { s.calibration = { error: String(error.message) }; }
  }
  return s;
}
async function startOpenAI() {
  const port = await freePort();
  const argv = JSON.parse(args.get("command")).map((p) => String(p).replaceAll("{port}", String(port)));
  const env = { ...process.env, ...JSON.parse(args.get("env") ?? "{}") };
  const child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], env, detached: true });
  child.stdout.on("data", (c) => log.write(c)); child.stderr.on("data", (c) => log.write(c));
  const started = performance.now();
  const readyPath = args.get("ready-path") ?? "/v1/models";
  for (;;) { try { if ((await fetch(`http://127.0.0.1:${port}${readyPath}`)).ok) break; } catch {} if (child.exitCode !== null) throw new Error("server exited"); await sleep(200); }
  let model = args.get("served-model") ?? "model";
  if (model === "auto") model = (await (await fetch(`http://127.0.0.1:${port}/v1/models`)).json()).data?.[0]?.id ?? "model";
  return { child, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "", model, load: { seconds: Number(((performance.now() - started) / 1000).toFixed(3)), argv },
    async stop() { try { process.kill(-child.pid, "SIGTERM"); } catch {} await sleep(3000); try { process.kill(-child.pid, "SIGKILL"); } catch {} } };
}

async function chat(content) {
  const started = performance.now();
  const body = { model: server.model, messages: [{ role: "user", content }], max_tokens: maxTokens, temperature: 0, stream: true,
    stream_options: { include_usage: true }, chat_template_kwargs: { enable_thinking: false }, ...JSON.parse(args.get("extra-body") ?? "{}") };
  const response = await fetch(`${server.baseUrl}/chat/completions`, { method: "POST",
    headers: { "content-type": "application/json", ...(server.apiKey ? { authorization: `Bearer ${server.apiKey}` } : {}) }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  let first, last, text = "", usage, chunks = 0, buffer = "";
  const decoder = new TextDecoder();
  for await (const piece of response.body) {
    buffer += decoder.decode(piece, { stream: true });
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1);
      if (!line.startsWith("data:") || line.endsWith("[DONE]")) continue;
      let e; try { e = JSON.parse(line.slice(5)); } catch { continue; }
      const d = e.choices?.[0]?.delta ?? {};
      const p = (d.content ?? "") + (d.reasoning_content ?? d.reasoning ?? "");
      if (p) { const now = performance.now(); first ??= now; last = now; text += p; chunks++; }
      if (e.usage) usage = e.usage;
    }
  }
  const ended = performance.now();
  const outputTokens = usage?.completion_tokens ?? chunks;
  return { ttftMs: Number(((first ?? ended) - started).toFixed(1)), totalMs: Number((ended - started).toFixed(1)), promptTokens: usage?.prompt_tokens, outputTokens,
    decodeTokensPerSecond: first && last > first && outputTokens > 1 ? Number(((outputTokens - 1) / ((last - first) / 1000)).toFixed(2)) : undefined,
    endToEndTokensPerSecond: Number((outputTokens / ((ended - started) / 1000)).toFixed(2)),
    speculative: usage?.speculative_decoding, completionDetails: usage?.completion_tokens_details, textSha256: sha(text), text: text.slice(0, 3000) };
}
const median = (v) => { const a = v.filter((x) => typeof x === "number").sort((x, y) => x - y); if (!a.length) return undefined; const m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : Number(((a[m - 1] + a[m]) / 2).toFixed(2)); };

const receipt = { schema: "orvlet.spec-matrix-cell.v1", runtime, label: args.get("label"), model: args.get("model") ?? args.get("served-model"), maxTokens, runs, startedAt: new Date().toISOString(), samples: [] };
const save = () => writeFileSync(out, `${JSON.stringify(receipt, null, 1)}\n`);
process.on("SIGTERM", async () => { receipt.error = "SIGTERM (time limit)"; save(); try { await server?.stop(); } catch {} process.exit(143); });
try {
  server = runtime === "openai" ? await startOpenAI() : await startOrvlet();
  receipt.load = server.load; receipt.calibration = server.calibration;
  await chat("Say OK.");
  for (const [name, prompt] of Object.entries(WORKLOADS)) {
    for (let run = 0; run <= runs; run++) {
      const sample = await chat(prompt);
      receipt.samples.push({ workload: name, run, warmup: run === 0, ...sample });
      console.error(`${receipt.label} ${name} run ${run}: decode ${sample.decodeTokensPerSecond} tok/s out ${sample.outputTokens} spec ${JSON.stringify(sample.speculative ?? sample.completionDetails ?? null)}`);
      save();
    }
    if (server.request) { try { (receipt.statusAfter ??= {})[name] = (await server.request("status")).model; } catch (e) { (receipt.statusAfter ??= {})[name] = String(e.message); } }
  }
  if (server.request) { try { const status = await server.request("status"); receipt.engineStatus = { model: status.model }; } catch {} }
} catch (error) {
  receipt.error = String(error?.stack ?? error); console.error(receipt.error); process.exitCode = 1;
} finally {
  try { await server?.stop(); } catch {}
  receipt.summary = {};
  for (const name of Object.keys(WORKLOADS)) {
    const rows = receipt.samples.filter((s) => s.workload === name && !s.warmup);
    if (!rows.length) continue;
    const accepted = rows.map((r) => r.speculative?.accepted_tokens).filter((x) => typeof x === "number");
    const proposed = rows.map((r) => r.speculative?.proposed_tokens ?? (r.speculative ? (r.speculative.accepted_tokens ?? 0) + (r.speculative.rejected_tokens ?? 0) : undefined)).filter((x) => typeof x === "number");
    receipt.summary[name] = { decodeTokensPerSecond: median(rows.map((r) => r.decodeTokensPerSecond)), endToEndTokensPerSecond: median(rows.map((r) => r.endToEndTokensPerSecond)),
      outputTokens: median(rows.map((r) => r.outputTokens)), textSha256: [...new Set(rows.map((r) => r.textSha256))],
      acceptanceRate: accepted.length && proposed.length ? Number((accepted.reduce((a, b) => a + b, 0) / Math.max(1, proposed.reduce((a, b) => a + b, 0))).toFixed(3)) : undefined };
  }
  receipt.endedAt = new Date().toISOString();
  save(); log.end();
}
