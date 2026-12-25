#!/usr/bin/env node
// Same-Mac referee for Qwen3.8-27B (4-bit MLX): matched prompts, greedy, 512 output tokens, N runs, medians and spread.
// Every engine is started, warmed, measured and stopped one at a time; every engine loads the SAME weights folder.
// Usage: node scripts/qwen38-engine-compare.mjs --model <folder> --out <dir> [--engines orvlet,orvlet-mtp,mlx_lm,rapid-mlx,mtplx-ar,mtplx-mtp,omlx]
//          [--contexts 1024,4096,16384] [--runs 3] [--max-tokens 512] [--engine-binary <orvlet-engine>] [--orvlet-mtp-depth 2]
//          [--fixed-tag <word>]  every engine gets the same prompt for the same context and run, and
//                                the table reports whether each reply equals the first engine's.
//          [--chars-per-token 4] (2.92 matches this checkpoint's tokenizer: --contexts is then the token budget)
//        oMLX needs --omlx-base <config dir> --omlx-models <shim model dir> [--omlx-model-id qwen38-27b] [--omlx-bin <omlx>].
// Method (all engines alike): POST /v1/chat/completions with stream, temperature 0; prefill tok/s = prompt tokens / time to
// the first streamed token; decode tok/s = (output tokens - 1) / (last token time - first token time). Each run starts
// with a unique tag so no engine can reuse a prompt cache. Other engines' configs are never changed (flags only).
import { spawn } from "node:child_process";
import { mkdirSync, openSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import http from "node:http";

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; };
const model = resolve(arg("model", join(homedir(), ".orvlet/models/mlx-community--Qwen3.8-27B-4bit")));
const out = resolve(arg("out", "/tmp/qwen38-compare"));
const contexts = arg("contexts", "1024,4096,16384").split(",").map(Number);
const runs = Number(arg("runs", "3"));
const maxTokens = Number(arg("max-tokens", "512"));
const wanted = arg("engines", "orvlet,mlx_lm,rapid-mlx,mtplx-ar,mtplx-mtp").split(",");
const orvletBinary = arg("engine-binary", join(homedir(), "git/orvlet-worktrees/q38-bench/packages/desktop/resources/orvlet-engine/orvlet-engine"));
const orvletMtpDepth = Number(arg("orvlet-mtp-depth", "2"));
const fixedTag = arg("fixed-tag", null);
// Opt-in int8 key/value cache for the orvlet arms (row 2267); 16 keeps the default.
const orvletKvBits = Number(arg("orvlet-kv-bits", "16"));
// oMLX 0.7.3rc1 arm (row 2297): a separate base path per configuration, so the model
// settings that arm needs (Lightning MTP, TurboQuant) are written there and no other
// oMLX configuration on the machine is read or changed. The model directory is a shim
// of symlinks to the same weights folder this script passes to every other engine.
const omlxBase = resolve(arg("omlx-base", "/nonexistent/omlx-base"));
const omlxModels = resolve(arg("omlx-models", "/nonexistent/omlx-models"));
const omlxModelId = arg("omlx-model-id", "qwen38-27b");
// Row 2311 (2026-11-09): the DFlash2 drafter for the Orvlet and Splash arms, and a decoy HOME root so
// no comparator reads or writes the owner's own configuration or caches.
const draftFolder = arg("draft") ? resolve(arg("draft")) : null;
const draftTokens = Number(arg("draft-tokens", "7"));
const homeRoot = resolve(arg("home-root", join(out, "homes")));
const homeFor = (name) => { const home = join(homeRoot, name); mkdirSync(home, { recursive: true }); return home; };
// Diagnostics only: `--engine-logs 1` appends each Orvlet engine's standard error to <out>/orvlet-engine.log.
const engineLogs = arg("engine-logs", "0") === "1";
// The filler is ~2.92 characters per token on this checkpoint's tokenizer (4 was an estimate
// for a different corpus). A --contexts value is a token budget: 16384 with 2.92 is about
// 16.1K prompt tokens, 32768 about 32.4K, and every sample prints its measured prompt tokens.
const charsPerToken = Number(arg("chars-per-token", "4"));
mkdirSync(out, { recursive: true });

/** Published numbers (M5 Max 128 GB, 4-bit) the owner wants beaten. */
const published = {
  "Kapitsa (incoai DFlash2)": { prefill4k: 907, decode: 133, note: "decode rerun 123.2" },
  "mlx-serve": { prefill4k: 792, decode: 128 },
  "Splash": { prefill4k: 1039 },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function freePort() {
  return new Promise((resolvePort) => { const s = http.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolvePort(p)); }); });
}

function request(port, path, { method = "GET", body, token, onChunk } = {}) {
  return new Promise((resolveReq, reject) => {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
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

/** The chat model of a /v1/models listing. The Orvlet Engine also lists its speech models, and lists them before a
 *  library folder's scan has finished, so the first entry is not always the model under test. */
function chatModelId(data) {
  const list = data ?? [];
  const chat = list.find((entry) => entry.capabilities?.includes("chat"));
  return chat?.id ?? (list.some((entry) => entry.capabilities) ? undefined : list[0]?.id);
}

/** Deterministic filler about `tokens * charsPerToken` characters long, same text for every engine. */
function promptOfTokens(tokens, tag) {
  const characters = Math.round(tokens * charsPerToken);
  let text = `Run ${tag}. Read the notes below, then write a long, detailed essay about how a city could improve its public transport.\n\n`;
  let n = 0;
  while (text.length < characters) { n += 1; text += `Note ${n}: bus route ${n % 41} runs every ${5 + (n % 7)} minutes and carries about ${100 + (n * 13) % 400} riders per hour.\n`; }
  return text;
}

async function measure(engine, contextTokens, run = "warm") {
  const tag = fixedTag ? `${fixedTag}-${contextTokens}-${run}` : randomUUID().slice(0, 8);
  // Thinking off for every engine: template defaults differ (Orvlet renders thinking off unless
  // asked; mlx-lm-family servers use the template default), and thinking text accepts far more
  // MTP drafts, which made the 2026-10-27 table asymmetric (receipt qwen38-mtp-20261027).
  // presence_penalty 0 is explicit: the Qwen3.8 model card's instruct default (1.5) otherwise
  // applies on some paths, and repeated-token suppression changes draft acceptance and therefore
  // speculative decode speed. Every engine gets the same explicit value.
  const body = { model: engine.modelId, stream: true, temperature: 0, presence_penalty: 0, frequency_penalty: 0,
    max_tokens: maxTokens, stream_options: { include_usage: true },
    chat_template_kwargs: { enable_thinking: false },
    messages: [{ role: "user", content: promptOfTokens(contextTokens, tag) }] };
  let t0 = performance.now(), first = null, last = null, chunks = 0, usage = null, buffer = "", reply = "";
  const onChunk = (piece) => {
    buffer += piece;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1);
      if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
      let json; try { json = JSON.parse(line.slice(5)); } catch { continue; }
      if (json.usage) usage = json.usage;
      const delta = json.choices?.[0]?.delta;
      if (delta && (delta.content || delta.reasoning_content || delta.reasoning)) {
        const now = performance.now(); first ??= now; last = now; chunks += 1;
        reply += (delta.reasoning_content ?? delta.reasoning ?? "") + (delta.content ?? "");
      }
    }
  };
  const res = await request(engine.port, "/v1/chat/completions", { method: "POST", body, token: engine.token, onChunk });
  if (res.status !== 200 || first === null) throw new Error(`HTTP ${res.status}: ${res.text.slice(0, 200)}`);
  const promptTokens = usage?.prompt_tokens ?? Math.round(contextTokens);
  const outputTokens = usage?.completion_tokens ?? chunks;
  return { promptTokens, outputTokens, ttftMs: first - t0, prefillTps: promptTokens / ((first - t0) / 1000), decodeTps: outputTokens > 1 && last > first ? (outputTokens - 1) / ((last - first) / 1000) : null,
    replySha256: createHash("sha256").update(reply).digest("hex"), replyCharacters: reply.length };
}

/** Engine definitions: how to start, how to find the model id. Flags only; nothing in other engines' configs is edited. */
const offline = { HF_HUB_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1", ANONYMIZED_TELEMETRY: "False" };
async function startOrvlet(presets) {
  const token = randomBytes(32).toString("hex");
  const stderr = engineLogs ? openSync(join(out, "orvlet-engine.log"), "a") : "ignore";
  const child = spawn(orvletBinary, [], { stdio: ["pipe", "pipe", stderr], detached: true, env: { ...process.env, ...offline, HOME: homeFor("orvlet") } });
  const lines = []; let buf = "";
  child.stdout.on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\n")) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); } });
  const options = { idleUnloadSeconds: 3600, promptReuse: false, home: "/nonexistent",
    libraryFolders: [{ id: "q38", path: model }, ...(draftFolder ? [{ id: "q38draft", path: draftFolder }] : [])] };
  if (presets) options.presets = presets;
  child.stdin.write(JSON.stringify({ type: "hello", protocol: 1, token, options }) + "\n");
  for (let i = 0; i < 600 && !lines.some((l) => /"type":\s*"ready"/.test(l)); i++) await sleep(100);
  const ready = JSON.parse(lines.find((l) => /"type":\s*"ready"/.test(l)));
  return { child, port: ready.port, token, version: ready.version, note: `orvlet-engine ${ready.version} (${orvletBinary})` };
}
const definitions = {
  orvlet: async () => startOrvlet(null),
  // Same binary, loaded through a hello preset carrying mtpDepth; the alias is the request's model
  // id, as in tests/orvlet-engine-mlx-mtp-process-row1114.test.ts. The preset needs the catalog id,
  // so probe once with a plain start, then restart with the preset.
  "orvlet-mtp": async () => {
    const probe = await startOrvlet(null);
    let id;
    for (let i = 0; i < 120 && !id; i++) {
      try { const r = await request(probe.port, "/v1/models", { token: probe.token }); if (r.status === 200) id = chatModelId(JSON.parse(r.text).data); } catch {}
      if (!id) await sleep(500);
    }
    killGroup(probe.child);
    await sleep(3000);
    try { process.kill(-probe.child.pid, "SIGKILL"); } catch {}
    if (!id) throw new Error("orvlet-mtp: could not list the model id for the preset");
    const preset = { alias: "mtp", model: id, mtpDepth: orvletMtpDepth };
    if (orvletKvBits !== 16) preset.kvBits = orvletKvBits;
    const engine = await startOrvlet([preset]);
    engine.modelId = "mtp";
    engine.note = `orvlet-engine ${engine.version} mtpDepth ${orvletMtpDepth}${orvletKvBits !== 16 ? ` kvBits ${orvletKvBits}` : ""} preset (${orvletBinary})`;
    return engine;
  },
  // Same binary with the DFlash2 drafter (row 2311): the preset names both catalog ids.
  "orvlet-dflash": async () => {
    if (!draftFolder) throw new Error("orvlet-dflash needs --draft <DFlash2 folder>");
    const probe = await startOrvlet(null);
    let listed = [];
    for (let i = 0; i < 120 && listed.length < 2; i++) {
      try { const r = await request(probe.port, "/v1/models", { token: probe.token }); if (r.status === 200) listed = JSON.parse(r.text).data ?? []; } catch {}
      if (listed.length < 2) await sleep(500);
    }
    killGroup(probe.child);
    await sleep(3000);
    try { process.kill(-probe.child.pid, "SIGKILL"); } catch {}
    const target = listed.find((m) => String(m.id).includes("q38/") && !String(m.id).includes("q38draft"))?.id ?? listed.find((m) => !String(m.id).includes("draft"))?.id;
    const drafter = listed.find((m) => String(m.id).includes("q38draft"))?.id;
    if (!target || !drafter) throw new Error(`orvlet-dflash: model ids not listed (${listed.map((m) => m.id).join(", ")})`);
    const engine = await startOrvlet([{ alias: "dflash", model: target, draftModel: drafter, draftTokens }]);
    engine.modelId = "dflash";
    engine.note = `orvlet-engine ${engine.version} DFlash2 draft ${draftFolder.split("/").pop()} draftTokens ${draftTokens} preset (${orvletBinary})`;
    return engine;
  },
  mlx_lm: async (port) => ({ child: spawn("/opt/anaconda3/bin/mlx_lm.server", ["--model", model, "--port", String(port), "--max-tokens", String(maxTokens)], { stdio: "ignore", detached: true, env: { ...process.env, ...offline, HOME: homeFor("mlx_lm") } }), port, note: "mlx_lm.server (anaconda)" }),
  "rapid-mlx": async (port) => ({ child: spawn(join(homedir(), ".local/bin/rapid-mlx"), ["serve", model, "--port", String(port)], { stdio: "ignore", detached: true, env: { ...process.env, ...offline, HOME: homeFor("rapid-mlx") } }), port, note: "rapid-mlx serve" }),
  "mtplx-ar": async (port) => ({ child: spawn(join(homedir(), ".local/bin/mtplx"), ["quickstart", "--model", model, "--no-mtp", "--yes", "--port", String(port)], { stdio: "ignore", detached: true, env: { ...process.env, ...offline, HOME: homeFor("mtplx-ar") } }), port, note: "mtplx quickstart --no-mtp (plain autoregressive)" }),
  "mtplx-mtp": async (port) => ({ child: spawn(join(homedir(), ".local/bin/mtplx"), ["quickstart", "--model", model, "--mtp", "--yes", "--port", String(port)], { stdio: "ignore", detached: true, env: { ...process.env, ...offline, HOME: homeFor("mtplx-mtp") } }), port, note: "mtplx quickstart --mtp (native MTP speculative decoding)" }),
  // Splash 1.5 (row 2311 model watch): local MLX folder with the same DFlash2 drafter, offline.
  splash: async (port) => {
    const home = homeFor("splash");
    const args = ["serve", "--model", "local/qwen38-27b", "--model-dir", model, "--offline", "--port", String(port), "--host", "127.0.0.1",
      "--no-webui", "--served-model-name", "qwen38-27b", "--cache-dir", join(home, "cache"), "--language-only"];
    if (draftFolder) args.push("--draft-model", draftFolder);
    return { child: spawn("/opt/homebrew/bin/splash", args, { stdio: "ignore", detached: true, env: { ...process.env, ...offline, HOME: home } }), port,
      modelId: "qwen38-27b", note: `splash serve --model-dir${draftFolder ? " --draft-model DFlash2" : ""} (decoy HOME)` };
  },
  // oMLX serves the same weights through a shim folder (no index, so mlx-vlm globs the
  // mtp.safetensors sidecar). Its per-model settings live under --omlx-base.
  omlx: async (port) => ({
    child: spawn(arg("omlx-bin", `${process.env.HOME}/.omlx/bin/omlx`), ["serve", "--base-path", omlxBase, "--model-dir", omlxModels, "--port", String(port),
      "--host", "127.0.0.1", "--no-cache", "--headless"], { stdio: "ignore", detached: true, env: { ...process.env, ...offline, HOME: homeFor("omlx") } }),
    port, modelId: omlxModelId,
    note: `oMLX ${arg("omlx-version", "unknown")} serve, base ${omlxBase}${arg("omlx-note") ? `, ${arg("omlx-note")}` : ""}`,
  }),
};

function killGroup(child) { try { process.kill(-child.pid, "SIGTERM"); } catch {} }
const live = new Set();
process.on("exit", () => live.forEach(killGroup));
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => { live.forEach(killGroup); process.exit(130); });

const results = { generatedAt: new Date().toISOString(), model, contexts, runs, maxTokens, published, engines: {} };

for (const name of wanted) {
  const define = definitions[name];
  if (!define) { results.engines[name] = { error: "unknown engine" }; continue; }
  const entry = { contexts: {} };
  results.engines[name] = entry;
  let engine;
  try {
    const port = await freePort();
    engine = await define(port);
    live.add(engine.child);
    engine.port ??= port;
    entry.note = engine.note;
    let up = false;
    for (let i = 0; i < 1200 && !up; i++) {
      if (engine.child.exitCode !== null) throw new Error(`exited with code ${engine.child.exitCode} before serving`);
      try { const r = await request(engine.port, "/v1/models", { token: engine.token }); if (r.status === 200) { engine.modelId ??= chatModelId(JSON.parse(r.text).data); up = Boolean(engine.modelId) || name !== "orvlet"; } } catch {}
      if (!up) await sleep(500);
    }
    if (!up) throw new Error("server did not come up in 10 minutes");
    engine.modelId ||= model;
    entry.modelId = engine.modelId;
    await measure(engine, 256); // warm-up and load
    for (const context of contexts) {
      const samples = [];
      for (let i = 0; i < runs; i++) {
        try { samples.push(await measure(engine, context, i)); } catch (error) { samples.push({ error: String(error.message ?? error).slice(0, 300) }); }
      }
      const good = samples.filter((s) => !s.error);
      entry.contexts[context] = {
        samples,
        prefillMedian: good.length ? median(good.map((s) => s.prefillTps)) : null,
        decodeMedian: good.filter((s) => s.decodeTps).length ? median(good.filter((s) => s.decodeTps).map((s) => s.decodeTps)) : null,
        prefillSpread: good.length ? (Math.max(...good.map((s) => s.prefillTps)) - Math.min(...good.map((s) => s.prefillTps))) / median(good.map((s) => s.prefillTps)) : null,
        decodeSpread: good.length ? (Math.max(...good.map((s) => s.decodeTps ?? 0)) - Math.min(...good.map((s) => s.decodeTps ?? 0))) / (median(good.map((s) => s.decodeTps ?? 0)) || 1) : null,
        promptTokens: good[0]?.promptTokens, outputTokens: good.map((s) => s.outputTokens),
      };
      console.error(`${name} ${context}: prefill ${entry.contexts[context].prefillMedian?.toFixed(0)} decode ${entry.contexts[context].decodeMedian?.toFixed(1)}`);
    }
  } catch (error) {
    entry.error = String(error.message ?? error).slice(0, 400);
    console.error(`${name}: ${entry.error}`);
  } finally {
    if (engine?.child) { killGroup(engine.child); live.delete(engine.child); await sleep(3000); try { process.kill(-engine.child.pid, "SIGKILL"); } catch {} }
  }
  writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
}

const f = (x, d = 0) => (x == null ? "—" : x.toFixed(d));
let md = `# Qwen3.8-27B 4-bit, same Mac (${results.generatedAt})\n\nWeights: \`${model}\`. Greedy, ${maxTokens} output tokens, median of ${runs} runs (spread = max−min over median).\n\n| Engine | ` +
  contexts.map((c) => `prefill ${c} | decode ${c}`).join(" | ") + " | note |\n|---|" + contexts.map(() => "---|---|").join("") + "---|\n";
for (const [name, e] of Object.entries(results.engines)) {
  md += `| ${name} | ` + contexts.map((c) => { const x = e.contexts?.[c]; return `${f(x?.prefillMedian)} (±${f((x?.prefillSpread ?? 0) * 100)}%) | ${f(x?.decodeMedian, 1)} (±${f((x?.decodeSpread ?? 0) * 100)}%)`; }).join(" | ") + ` | ${e.error ? "ERROR: " + e.error : e.note ?? ""} |\n`;
}
if (fixedTag) {
  // Same prompt per (context, run) for every engine: a reply either equals the first engine's or it does not.
  const names = Object.keys(results.engines), reference = names[0];
  md += `\nReply identity against \`${reference}\` (same prompt per context and run, fixed tag \`${fixedTag}\`):\n\n| Engine | ` + contexts.map((c) => `${c}`).join(" | ") + " |\n|---|" + contexts.map(() => "---|").join("") + "\n";
  for (const name of names.slice(1)) {
    md += `| ${name} | ` + contexts.map((c) => {
      const mine = results.engines[name].contexts?.[c]?.samples ?? [], theirs = results.engines[reference].contexts?.[c]?.samples ?? [];
      const pairs = mine.map((s, i) => [s, theirs[i]]).filter(([a, b]) => a?.replySha256 && b?.replySha256);
      return `${pairs.filter(([a, b]) => a.replySha256 === b.replySha256).length} of ${pairs.length} identical`;
    }).join(" | ") + " |\n";
  }
}
md += `\nPublished (other hardware/runs, not measured here): ` + Object.entries(published).map(([k, v]) => `${k}: ${v.prefill4k ? `prefill 4K ${v.prefill4k}` : ""}${v.decode ? `, decode ${v.decode}` : ""}${v.note ? ` (${v.note})` : ""}`).join("; ") + ".\n";
writeFileSync(join(out, "results.md"), md);
console.log(md);
