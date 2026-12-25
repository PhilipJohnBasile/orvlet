#!/usr/bin/env node
// Head-to-head family check (rows 2907 Qwen, 2908 Llama, 2909 Gemma, 2914 Nemotron): the same checkpoint on the Orvlet Engine and on a
// reference server (mlx_lm.server for MLX folders, llama-server for GGUF files), measured the same way over the OpenAI chat API:
//   parity  : three fixed prompts, greedy, 48 tokens; text compared (common prefix)
//   prefill : a cold ~4K-token prompt, one output token, tokens per second to the first token
//   decode  : 128 tokens after a short prompt, tokens per second between first and last token
//   memory  : peak resident set of the server process
// Usage: node scripts/family-bench.mjs --case <name> --kind mlx|gguf --path <model folder or .gguf> --engines orvlet,mlx-lm --orvlet <engine binary> --out <file.json>
// Timed runs belong under lane.sh run (one benchmark at a time).
import { spawn, execFileSync } from "node:child_process";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/u, ""), process.argv[i + 1]);
const need = (key) => args.get(key) ?? (() => { throw new Error(`--${key} is required`); })();
const caseName = need("case"), kind = need("kind"), path = need("path"), out = need("out");
const engines = (args.get("engines") ?? "orvlet").split(",");
const orvletBinary = args.get("orvlet");
const MLX_PY = process.env.MLX_PYTHON ?? `${process.env.HOME}/.local/share/uv/tools/mtplx/bin/python`;
const PROMPTS = [
  "Explain in three sentences why the sky is blue.",
  "Write a Python function that returns the n-th Fibonacci number, with a one-line docstring.",
  "List the first eight prime numbers and say which of them are odd.",
];
const CORPUS = "The engine keeps one model resident and admits each request against a memory budget. Requests take turns in arrival order, and the key value cache grows with the tokens a turn holds. ";
const longPrompt = (nonce) => `Request ${nonce}. Read the notes and answer with the word DONE.\n\n` + Array.from({ length: 200 }, (_, i) => `Note ${i + 1}: ${CORPUS}`).join("");
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const rssKB = (pid) => { try { return Number(execFileSync("/bin/ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim()); } catch { return 0; } };
const treeRss = (pid) => {
  let total = rssKB(pid);
  try { for (const child of execFileSync("/usr/bin/pgrep", ["-P", String(pid)], { encoding: "utf8" }).split("\n").filter(Boolean)) total += treeRss(Number(child)); } catch {}
  return total;
};
const waitFor = async (probe, label, ms = 600000) => { const start = Date.now(); for (;;) { try { const v = await probe(); if (v) return v; } catch {} if (Date.now() - start > ms) throw new Error(`timed out: ${label}`); await new Promise((r) => setTimeout(r, 1000)); } };

async function startServer(engine) {
  if (engine === "orvlet") {
    const token = randomBytes(32).toString("hex");
    const child = spawn(orvletBinary, [], { stdio: ["pipe", "pipe", "inherit"] });
    let ready; const readyP = new Promise((r) => (ready = r));
    const waiting = new Map();
    createInterface({ input: child.stdout }).on("line", (l) => { let m; try { m = JSON.parse(l); } catch { return; } if (m.type === "ready") ready(m); if (m.type === "response") waiting.get(m.id)?.(m); });
    let n = 0;
    const control = (method, params) => new Promise((resolve, reject) => { const id = String(++n); waiting.set(id, (m) => (m.ok ? resolve(m.result) : reject(new Error(m.error.message)))); child.stdin.write(`${JSON.stringify({ type: "request", id, method, params })}\n`); });
    const library = kind === "gguf" ? [{ id: "bench", path: path.replace(/\/[^/]+$/u, "") }] : [{ id: "bench", path }];
    child.stdin.write(`${JSON.stringify({ type: "hello", protocol: 1, token, options: { idleUnloadSeconds: 0, promptReuse: false, libraryFolders: library } })}\n`);
    const { port } = await readyP;
    const modelId = kind === "gguf" ? `library/bench/${path.split("/").pop()}` : "library/bench/_root";
    const started = performance.now();
    await control("load", { model: modelId });
    return { engine, child, pid: child.pid, base: `http://127.0.0.1:${port}/v1`, key: token, model: modelId, loadSeconds: (performance.now() - started) / 1000,
      stop: async () => { child.stdin.end(); await new Promise((r) => child.once("exit", r)); } };
  }
  const port = 18000 + Math.floor(Math.random() * 1000);
  const argv = engine === "mlx-lm"
    ? [MLX_PY, ["-m", "mlx_lm", "server", "--model", path, "--port", String(port), "--temp", "0", "--chat-template-args", '{"enable_thinking": false}', "--max-tokens", "512"]]
    : ["llama-server", ["-m", path, "--port", String(port), "-ngl", "99", "-c", "8192", "--no-webui", "--jinja"]];
  // mlx_lm.server calls mx.distributed.init(), which aborts a single process when it finds an MPI (a conda MPICH here). MLX_MPI_LIBNAME to a missing library keeps MPI out.
  const cleanPath = (process.env.PATH ?? "").split(":").filter((p) => !/conda|mpich/iu.test(p)).join(":");
  const child = spawn(argv[0], argv[1], { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, PATH: cleanPath, MLX_MPI_LIBNAME: "/nonexistent/libmpi.dylib" } });
  const started = performance.now();
  // Ready = the port accepts a connection. (mlx_lm's /v1/models scans the Hugging Face cache, which can take minutes on a large cache.)
  await waitFor(() => new Promise((resolve) => { const probe = net.connect(port, "127.0.0.1"); probe.once("connect", () => { probe.destroy(); resolve(true); }); probe.once("error", () => resolve(false)); }), `${engine} ready`);
  return { engine, child, pid: child.pid, base: `http://127.0.0.1:${port}/v1`, key: "", model: path, loadSeconds: (performance.now() - started) / 1000,
    stop: async () => { child.kill(); await new Promise((r) => child.once("exit", r)); } };
}

async function chat(server, content, maxTokens, stream) {
  const body = { model: server.model, messages: [{ role: "user", content }], max_tokens: maxTokens, temperature: 0, stream, ...(stream ? { stream_options: { include_usage: true } } : {}), chat_template_kwargs: { enable_thinking: false } };
  const started = performance.now();
  const r = await fetch(`${server.base}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", ...(server.key ? { authorization: `Bearer ${server.key}` } : {}) }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  if (!stream) { const j = await r.json(); return { text: j.choices[0].message.content ?? "", usage: j.usage }; }
  let first, last, usage, text = "", buffer = "";
  const reader = r.body.getReader(); const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut;
    while ((cut = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, cut).replace(/^data: /u, ""); buffer = buffer.slice(cut + 2);
      if (!frame || frame === "[DONE]") continue;
      let j; try { j = JSON.parse(frame); } catch { continue; }
      if (j.usage) usage = j.usage;
      const delta = j.choices?.[0]?.delta?.content;
      if (delta) { const now = performance.now(); first ??= now; last = now; text += delta; }
    }
  }
  return { ttft: first - started, decodeSeconds: last - first, text, usage };
}

const result = { case: caseName, kind, path, engines: {} };
for (const engine of engines) {
  let server;
  try { server = await startServer(engine); } catch (error) { result.engines[engine] = { error: String(error?.message ?? error) }; continue; }
  let peak = 0;
  const sampler = setInterval(() => { peak = Math.max(peak, treeRss(server.pid)); }, 1000);
  try {
    await chat(server, "Say hello.", 8, false); // warm-up
    const outputs = [];
    for (const p of PROMPTS) outputs.push((await chat(server, p, 48, false)).text);
    const prefill = [], decode = [];
    let promptTokens;
    for (let run = 0; run < 3; run++) {
      const a = await chat(server, longPrompt(`${engine}-${run}-${Date.now()}`), 1, true);
      promptTokens = a.usage?.prompt_tokens; prefill.push(a.usage?.prompt_tokens / (a.ttft / 1000));
      const b = await chat(server, "Write a short story about a lighthouse keeper who finds a message in a bottle.", 128, true);
      const tokens = b.usage?.completion_tokens ?? 128; decode.push((tokens - 1) / (b.decodeSeconds / 1000));
    }
    // Quality: the tuner's 40-task suite (math, instruction, JSON, code, 16K needle), greedy, run by the Orvlet engine binary against this server.
    let quality;
    if (args.get("quality") !== "off") {
      const keyDir = mkdtempSync(join(tmpdir(), "family-bench-key-"));
      try {
        const keyArgs = server.key ? ["--api-key-file", (writeFileSync(join(keyDir, "key"), server.key), join(keyDir, "key"))] : [];
        const run = execFileSync(orvletBinary, ["quality", "--base-url", server.base, "--model", server.model, "--max-context", "20000", ...keyArgs], { encoding: "utf8", timeout: 2400000 });
        quality = JSON.parse(run.trim().split("\n").at(-1));
      } catch (error) { quality = { error: String(error?.message ?? error).slice(0, 300) }; } finally { rmSync(keyDir, { recursive: true, force: true }); }
    }
    result.engines[engine] = { quality, loadSeconds: Number(server.loadSeconds.toFixed(1)), outputs, promptTokens, prefillTokPerSec: Math.round(median(prefill)), decodeTokPerSec: Number(median(decode).toFixed(1)),
      peakResidentGB: Number((peak / 1048576).toFixed(2)) };
  } catch (error) {
    result.engines[engine] = { error: String(error?.message ?? error) };
  } finally { clearInterval(sampler); await server.stop().catch(() => undefined); }
}
const a = result.engines.orvlet?.outputs, b = result.engines["mlx-lm"]?.outputs ?? result.engines["llama.cpp"]?.outputs;
if (a && b) result.parity = a.map((text, i) => { let k = 0; while (k < text.length && k < b[i].length && text[k] === b[i][k]) k++; return { identical: text === b[i], commonPrefixChars: k, orvletChars: text.length, referenceChars: b[i].length }; });
writeFileSync(out, JSON.stringify(result, null, 2));
console.log(JSON.stringify({ ...result, engines: Object.fromEntries(Object.entries(result.engines).map(([k, v]) => [k, { ...v, outputs: undefined }])) }, null, 2));
