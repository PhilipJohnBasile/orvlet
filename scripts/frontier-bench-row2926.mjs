#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2926 (specs/speed-quality-frontier-row-2926.md): re-runnable speed versus quality bench for one model
// family across engines on this Mac. Every engine is started alone, given a private decoy HOME under the
// output folder, warmed, scored on the same fixed quality suite (greedy, thinking off), timed on decode and
// prefill, and stopped. One family per invocation keeps each run short.
// Engines that are not installed, or that cannot run without touching your own profile, are recorded
// with the reason instead of a number. scripts/frontier-render-row2926.mjs turns the results into the chart.
//
//   node scripts/frontier-bench-row2926.mjs --family qwen3.8-27b --mlx <MLX folder> [--gguf <file.gguf>]
//     [--draft <DFlash2 folder>] [--mtp-depth 2] --engine-binary <orvlet-engine> --out <dir>
//     [--engines orvlet,orvlet-mtp,orvlet-dflash,mlx-lm,llama.cpp,ollama,lm-studio,splash,kapitsa,mtplx,omlx,rapid-mlx]
//     [--decode-runs 2] [--max-tokens 256] [--prefill-tokens 4096]
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { basename, join, resolve } from "node:path";

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const family = arg("family", "family");
const mlx = arg("mlx") ? resolve(arg("mlx")) : null;
const gguf = arg("gguf") ? resolve(arg("gguf")) : null;
const draft = arg("draft") ? resolve(arg("draft")) : null;
const mtpDepth = Number(arg("mtp-depth", "2"));
const binary = arg("engine-binary") ? resolve(arg("engine-binary")) : null;
const out = resolve(arg("out", `frontier-${family}`));
const decodeRuns = Number(arg("decode-runs", "2"));
const maxTokens = Number(arg("max-tokens", "256"));
const prefillTokens = Number(arg("prefill-tokens", "4096"));
const wanted = arg("engines", "orvlet,orvlet-mtp,orvlet-dflash,mlx-lm,llama.cpp,ollama,lm-studio,splash,kapitsa,mtplx,omlx,rapid-mlx").split(",");
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const median = (values) => { const s = [...values].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const offline = { HF_HUB_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1", ANONYMIZED_TELEMETRY: "False", DO_NOT_TRACK: "1" };
const which = (name) => { try { return execFileSync("/usr/bin/which", [name], { encoding: "utf8" }).trim() || null; } catch { return null; } };

/**
 * The quality suite: short questions with one checkable answer each (arithmetic, units, facts, code
 * output, logic, a JSON shape). Fixed text, greedy decoding, so every engine answers the same prompts.
 */
export const QUALITY_SUITE = [
  ["What is 17 * 23? Answer with the number only.", /\b391\b/],
  ["What is 144 divided by 12? Answer with the number only.", /\b12\b/],
  ["How many minutes are in 3.5 hours? Answer with the number only.", /\b210\b/],
  ["What is the chemical symbol for sodium? Answer with the symbol only.", /\bNa\b/],
  ["Which planet is known as the Red Planet? Answer with one word.", /\bMars\b/i],
  ["What does this Python code print? print(len('hello world')) Answer with the output only.", /\b11\b/],
  ["What is the next number in the sequence 2, 4, 8, 16? Answer with the number only.", /\b32\b/],
  ["Spell the word 'cat' backwards. Answer with the result only.", /\btac\b/i],
  ["What is the capital city of Australia? Answer with one word.", /\bCanberra\b/i],
  ["How many sides does a hexagon have? Answer with the number only.", /\b6\b/],
  ["All bloops are razzies and all razzies are lazzies. Are all bloops lazzies? Answer yes or no.", /\byes\b/i],
  ["What is 2 to the power of 10? Answer with the number only.", /\b1024\b/],
  ["Convert 100 degrees Celsius to Fahrenheit. Answer with the number only.", /\b212\b/],
  ["What is the largest prime number below 30? Answer with the number only.", /\b29\b/],
  ["What is the sum of the first five positive integers? Answer with the number only.", /\b15\b/],
  ["Which is heavier: a kilogram of feathers or a kilogram of steel? Answer feathers, steel, or same.", /\bsame\b/i],
  ["What is the square root of 169? Answer with the number only.", /\b13\b/],
  ["How many letters are in the word 'engine'? Answer with the number only.", /\b6\b/],
  ["What day of the week comes two days after Friday? Answer with one word.", /\bSunday\b/i],
  ["Reply with a JSON object whose only key is \"x\" with the number 5 as its value, and nothing else.", /^\s*(```(json)?\s*)?\{\s*"x"\s*:\s*5\s*\}\s*(```)?\s*$/],
];

function freePort() {
  return new Promise((done) => { const server = net.createServer(); server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => done(port)); }); });
}

function request(port, path, { method = "GET", body, token, onChunk } = {}) {
  return new Promise((done, fail) => {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = http.request({ host: "127.0.0.1", port, path, method, headers, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (piece) => { text += piece; onChunk?.(piece); });
      res.on("end", () => done({ status: res.statusCode, text }));
    });
    req.on("error", fail);
    req.setTimeout(20 * 60_000, () => req.destroy(new Error("timeout")));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

function fillerPrompt(tokens, tag) {
  let text = `Run ${tag}. Read the notes and reply with one short sentence.\n\n`;
  for (let n = 1; text.length < tokens * 3.2; n += 1) text += `Note ${n}: sensor ${n % 23} reads ${10 + (n * 7) % 80} units on route ${n % 11}.\n`;
  return text;
}

/** One streamed chat: text, prompt and output tokens, time to first token and decode rate. */
async function chat(engine, content, tokens) {
  const body = { model: engine.modelId, stream: true, temperature: 0, top_p: 1, presence_penalty: 0, frequency_penalty: 0,
    max_tokens: tokens, stream_options: { include_usage: true }, chat_template_kwargs: { enable_thinking: false },
    messages: [{ role: "user", content }] };
  const started = performance.now();
  let first = null, last = null, chunks = 0, usage = null, text = "", buffer = "";
  const onChunk = (piece) => {
    buffer += piece;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
      let json;
      try { json = JSON.parse(line.slice(5)); } catch { continue; }
      if (json.usage) usage = json.usage;
      const delta = json.choices?.[0]?.delta;
      if (delta?.content) text += delta.content;
      if (delta && (delta.content || delta.reasoning_content || delta.reasoning)) { const now = performance.now(); first ??= now; last = now; chunks += 1; }
    }
  };
  const response = await request(engine.port, "/v1/chat/completions", { method: "POST", body, token: engine.token, onChunk });
  if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${response.text.slice(0, 300)}`);
  const outputTokens = usage?.completion_tokens ?? chunks;
  return { text, promptTokens: usage?.prompt_tokens ?? null, outputTokens, ttftMs: first === null ? null : first - started,
    decodeTps: outputTokens > 1 && last > first ? (outputTokens - 1) / ((last - first) / 1000) : null };
}

/** Starts the Orvlet Engine on the family's folders; `load` is the control-channel load request. */
async function startOrvlet(home, load) {
  if (!binary || !existsSync(binary)) throw new Error("no --engine-binary");
  const token = randomBytes(32).toString("hex");
  const child = spawn(binary, [], { stdio: ["pipe", "pipe", "ignore"], detached: true, env: { ...process.env, ...offline, HOME: home } });
  const lines = [];
  const controls = new Map();
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      lines.push(line);
      try { const m = JSON.parse(line); if (m.type === "response") controls.get(m.id)?.(m); } catch {}
    }
  });
  const folders = [{ id: "frontier", path: mlx }, ...(draft ? [{ id: "draft", path: draft }] : [])];
  child.stdin.write(`${JSON.stringify({ type: "hello", protocol: 1, token, options: { idleUnloadSeconds: 3600, promptReuse: false, home, libraryFolders: folders } })}\n`);
  for (let i = 0; i < 1200 && !lines.some((l) => /"type":\s*"ready"/.test(l)); i += 1) await sleep(100);
  const ready = JSON.parse(lines.find((l) => /"type":\s*"ready"/.test(l)) ?? "null");
  if (!ready) throw new Error("orvlet did not become ready");
  const control = (method, params) => new Promise((done, fail) => {
    const id = randomUUID();
    controls.set(id, (m) => { controls.delete(id); if (m.ok) done(m.result); else fail(new Error(JSON.stringify(m.error ?? m).slice(0, 400))); });
    child.stdin.write(`${JSON.stringify({ type: "request", id, method, params })}\n`);
  });
  const models = await control("listModels", { refresh: true });
  const list = models?.models ?? models ?? [];
  const pick = (folder) => list.find((m) => String(m.location ?? m.path ?? m.directory ?? "").startsWith(folder))?.id;
  const target = pick(mlx);
  if (!target) throw new Error("orvlet listed no model for the folder");
  const params = load({ target, draftID: draft ? pick(draft) : null });
  await control("load", params);
  return { child, port: ready.port, token, modelId: target, note: `orvlet-engine ${ready.version} load ${JSON.stringify({ ...params, model: undefined })}` };
}

const plain = (cmd, args, home, extra = {}) => spawn(cmd, args, { stdio: "ignore", detached: true, env: { ...process.env, ...offline, HOME: home, ...extra } });

/** Engine definitions. A definition returns a started engine or throws `{ skip: reason }`. */
const definitions = {
  orvlet: async (port, home) => { if (!mlx) throw { skip: "no MLX folder for this family" }; return startOrvlet(home, ({ target }) => ({ model: target })); },
  "orvlet-mtp": async (port, home) => {
    if (!mlx) throw { skip: "no MLX folder for this family" };
    return startOrvlet(home, ({ target }) => ({ model: target, mtpDepth }));
  },
  "orvlet-dflash": async (port, home) => {
    if (!mlx || !draft) throw { skip: "no DFlash2 draft for this family" };
    return startOrvlet(home, ({ target, draftID }) => { if (!draftID) throw new Error("draft not listed"); return { model: target, draftModel: draftID, draftTokens: 7 }; });
  },
  "mlx-lm": async (port, home) => {
    const server = which("mlx_lm.server") ?? "/opt/anaconda3/bin/mlx_lm.server";
    if (!mlx || !existsSync(server)) throw { skip: !mlx ? "no MLX folder" : "mlx_lm.server not installed" };
    return { child: plain(server, ["--model", mlx, "--port", String(port), "--max-tokens", String(maxTokens)], home), port, modelId: mlx, note: "mlx_lm.server" };
  },
  "llama.cpp": async (port, home) => {
    const server = which("llama-server");
    if (!gguf || !server) throw { skip: !gguf ? "no GGUF file for this family" : "llama-server not installed" };
    return { child: plain(server, ["-m", gguf, "--port", String(port), "--host", "127.0.0.1", "-ngl", "999", "-c", "16384", "--jinja"], home), port, modelId: basename(gguf), note: "llama-server -ngl 999 --jinja" };
  },
  ollama: async (port, home) => {
    const cli = which("ollama");
    if (!gguf || !cli) throw { skip: !gguf ? "no GGUF file for this family" : "ollama not installed" };
    // A private model store and server address, so your own ~/.ollama is never read or written.
    const env = { OLLAMA_MODELS: join(home, "ollama-models"), OLLAMA_HOST: `127.0.0.1:${port}`, OLLAMA_NOPRUNE: "1" };
    mkdirSync(env.OLLAMA_MODELS, { recursive: true });
    const child = plain(cli, ["serve"], home, env);
    for (let i = 0; i < 60; i += 1) { try { if ((await request(port, "/api/version")).status === 200) break; } catch {} await sleep(500); }
    writeFileSync(join(home, "Modelfile"), `FROM ${gguf}\n`);
    execFileSync(cli, ["create", "frontier", "-f", join(home, "Modelfile")], { env: { ...process.env, ...offline, HOME: home, ...env }, stdio: "ignore", timeout: 10 * 60_000 });
    return { child, port, modelId: "frontier", note: "ollama serve (private OLLAMA_MODELS), model created from the GGUF" };
  },
  "lm-studio": async () => { throw { skip: "LM Studio's CLI starts the app in your real ~/.lmstudio; no isolated wrapper is proven yet" }; },
  kapitsa: async () => { throw { skip: "no Kapitsa build is installed on this Mac" }; },
  splash: async (port, home) => {
    const cli = which("splash");
    if (!cli || !mlx) throw { skip: !cli ? "splash not installed" : "no MLX folder" };
    const args = ["serve", "--model", `local/${family}`, "--model-dir", mlx, "--offline", "--port", String(port), "--host", "127.0.0.1", "--no-webui", "--served-model-name", family, "--cache-dir", join(home, "splash-cache")];
    if (draft) args.push("--draft-model", draft);
    return { child: plain(cli, args, home), port, modelId: family, note: `splash serve --model-dir${draft ? " --draft-model (DFlash2)" : ""}` };
  },
  mtplx: async (port, home) => {
    const cli = which("mtplx") ?? join(process.env.HOME ?? "", ".local/bin/mtplx");
    if (!mlx || !existsSync(cli)) throw { skip: !mlx ? "no MLX folder" : "mtplx not installed" };
    return { child: plain(cli, ["quickstart", "--model", mlx, "--mtp", "--yes", "--port", String(port)], home), port, modelId: null, note: "mtplx quickstart --mtp" };
  },
  omlx: async (port, home) => {
    const cli = "/Applications/oMLX.app/Contents/MacOS/omlx-cli";
    if (!mlx || !existsSync(cli)) throw { skip: !mlx ? "no MLX folder" : "oMLX not installed" };
    const models = join(home, "omlx-models");
    mkdirSync(models, { recursive: true });
    if (!existsSync(join(models, family))) symlinkSync(mlx, join(models, family));
    return { child: plain(cli, ["serve", "--model-dir", models, "--no-hf-cache", "--headless", "--host", "127.0.0.1", "--port", String(port), "--base-path", join(home, "omlx-base"), "--no-cache"], home),
      port, modelId: family, note: "oMLX serve (decoy HOME, scratch base path)" };
  },
  "rapid-mlx": async (port, home) => {
    const cli = which("rapid-mlx") ?? join(process.env.HOME ?? "", ".local/bin/rapid-mlx");
    if (!mlx || !existsSync(cli)) throw { skip: !mlx ? "no MLX folder" : "rapid-mlx not installed" };
    return { child: plain(cli, ["serve", mlx, "--port", String(port)], home), port, modelId: null, note: "rapid-mlx serve" };
  },
};

const killGroup = (child) => { try { process.kill(-child.pid, "SIGTERM"); } catch {} };
const live = new Set();
process.on("exit", () => live.forEach(killGroup));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { live.forEach(killGroup); process.exit(130); });

const results = { row: 2926, family, mlx, gguf, draft, generatedAt: new Date().toISOString(), maxTokens, prefillTokens, decodeRuns,
  suite: { items: QUALITY_SUITE.length, decoding: "greedy, thinking off, 48 tokens" }, engines: {} };
const save = () => writeFileSync(join(out, `${family}.json`), `${JSON.stringify(results, null, 2)}\n`);
for (const name of wanted) {
  const define = definitions[name];
  const entry = { engine: name };
  results.engines[name] = entry;
  if (!define) { entry.status = "unknown"; save(); continue; }
  const home = join(out, "homes", name);
  mkdirSync(home, { recursive: true });
  let engine;
  try {
    const port = await freePort();
    const started = performance.now();
    engine = await define(port, home);
    live.add(engine.child);
    entry.note = engine.note;
    for (let i = 0; i < 1200; i += 1) {
      if (engine.child.exitCode !== null) throw new Error(`exited with code ${engine.child.exitCode} before serving`);
      try {
        const response = await request(engine.port, "/v1/models", { token: engine.token });
        if (response.status === 200) { engine.modelId ??= JSON.parse(response.text).data?.[0]?.id; if (engine.modelId) break; }
      } catch {}
      await sleep(500);
    }
    if (!engine.modelId) throw new Error("server did not list a model in 10 minutes");
    entry.startSeconds = (performance.now() - started) / 1000;
    await chat(engine, "Reply with the single word ready.", 8);
    const answers = [];
    for (const [question, pattern] of QUALITY_SUITE) {
      const reply = await chat(engine, question, 48);
      answers.push({ question, reply: reply.text.slice(0, 200), correct: pattern.test(reply.text.trim()) });
    }
    entry.quality = answers.filter((a) => a.correct).length / answers.length;
    entry.answers = answers;
    const decode = [];
    for (let run = 0; run < decodeRuns; run += 1) decode.push(await chat(engine, `${fillerPrompt(1024, randomUUID().slice(0, 8))}\nThen write a long, detailed story about a lighthouse keeper.`, maxTokens));
    entry.decodeTps = median(decode.map((r) => r.decodeTps ?? 0));
    entry.decode = decode.map((run) => ({ ...run, text: run.text.slice(0, 120) }));
    const prefill = await chat(engine, fillerPrompt(prefillTokens, randomUUID().slice(0, 8)), 1);
    entry.prefillTps = prefill.promptTokens && prefill.ttftMs ? prefill.promptTokens / (prefill.ttftMs / 1000) : null;
    entry.prefill = { promptTokens: prefill.promptTokens, ttftMs: prefill.ttftMs };
    entry.status = "measured";
    process.stderr.write(`frontier ${family} ${name}: quality ${(entry.quality * 100).toFixed(0)}% decode ${entry.decodeTps?.toFixed(1)} tok/s prefill ${entry.prefillTps?.toFixed(0)} tok/s\n`);
  } catch (error) {
    if (error?.skip) { entry.status = "not-measured"; entry.reason = error.skip; }
    else { entry.status = "error"; entry.reason = String(error?.message ?? error).slice(0, 400); }
    process.stderr.write(`frontier ${family} ${name}: ${entry.status} (${entry.reason})\n`);
  } finally {
    if (engine?.child) { killGroup(engine.child); live.delete(engine.child); await sleep(3000); try { process.kill(-engine.child.pid, "SIGKILL"); } catch {} }
  }
  save();
}
