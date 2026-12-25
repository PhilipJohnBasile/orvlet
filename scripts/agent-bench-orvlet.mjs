#!/usr/bin/env node
// Row 2977: the Orvlet engine arm of the coding-agent benchmark. Starts the engine, loads the model, then replays the padded agent traces
// (scripts/agent-trace-pad.py) with Kapitsa's agent_replay.py, one agent or several at once (each its own trace slice, so no prefix is shared).
// Usage: node scripts/agent-bench-orvlet.mjs --engine <binary> --model-dir <folder> --harness <bench/harness dir> --context 32|64 --agents 1|4 --out <dir>
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/u, ""), process.argv[i + 1]);
const need = (k) => args.get(k) ?? (() => { throw new Error(`--${k} is required`); })();
const [binary, folder, harness, out] = [need("engine"), need("model-dir"), need("harness"), need("out")];
const context = Number(need("context")), agents = Number(args.get("agents") ?? 1);
mkdirSync(out, { recursive: true });
const python = args.get("python") ?? "python3";

const token = randomBytes(32).toString("hex");
const child = spawn(binary, [], { stdio: ["pipe", "pipe", "inherit"] });
let ready; const readyP = new Promise((r) => (ready = r));
const waiting = new Map();
createInterface({ input: child.stdout }).on("line", (l) => { let m; try { m = JSON.parse(l); } catch { return; } if (m.type === "ready") ready(m); if (m.type === "response") waiting.get(m.id)?.(m); });
let n = 0;
const control = (method, params) => new Promise((resolve, reject) => { const id = String(++n); waiting.set(id, (m) => (m.ok ? resolve(m.result) : reject(new Error(m.error.message)))); child.stdin.write(`${JSON.stringify({ type: "request", id, method, params })}\n`); });
child.stdin.write(`${JSON.stringify({ type: "hello", protocol: 1, token, options: { idleUnloadSeconds: 0, promptReuse: true, libraryFolders: [{ id: "bench", path: folder }] } })}\n`);
const { port } = await readyP;
try {
  await control("load", { model: "library/bench/_root", textOnly: args.get("text-only") === "1" });
  const runs = Array.from({ length: agents }, (_, slice) => new Promise((resolve) => {
    const trace = join(harness, "agent-traces-q4", `pad${context}k-s${slice}.json`);
    const file = join(out, `orvlet-${context}k-${agents}agents-agent${slice}.json`);
    // Row 2977: each concurrent agent replays its own trace slice against the engine's kept-cache
    // partition named by `prompt_cache_key`. A distinct key per agent (forwarded by agent_replay.py's
    // `--extra-body` into every request body) keeps four agents from stomping one default cache slot,
    // so each conversation's prefix reuse stays isolated instead of evicting the others'.
    const proc = spawn(python, [join(harness, "agent_replay.py"), "--base-url", `http://127.0.0.1:${port}/v1`, "--model", "library/bench/_root", "--trace", trace,
      "--label", `orvlet-${context}k-${agents}a-${slice}`, "--no-gpu-lock",
      "--extra-body", JSON.stringify({ prompt_cache_key: `bench-agent-${slice}` }),
      "--out", file], { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, BENCH_API_KEY: token } });
    proc.once("exit", (code) => resolve({ slice, code, file }));
  }));
  const results = await Promise.all(runs);
  const status = await control("status");
  console.log(JSON.stringify({ engine: "orvlet", context, agents, results, peakMlxBytes: status.memory?.mlxPeakBytes, footprintBytes: status.memory?.processFootprintBytes }, null, 2));
} finally { child.stdin.end(); await new Promise((r) => child.once("exit", r)); }
