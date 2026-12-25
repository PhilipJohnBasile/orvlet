#!/usr/bin/env node
// Row 2978: direct prompt-reuse probe for the Orvlet Engine (no agent harness). Starts the
// engine, loads one model folder, then sends a multi-turn conversation whose turns exactly
// append, plus a long-reply identity pair (the same full conversation on a second cache
// partition, which is cold) and an optional image request. Prints one line per request with
// status, wall time, usage and the reply's start; writes full replies as JSON for byte
// comparison. The engine child is always closed, including on failure.
// Usage: node scripts/probe-prompt-reuse.mjs --engine <binary> --model-dir <folder> --out <file.json>
//   [--text-only 1] [--reuse 0] [--image <png>] [--pad-repeats 700] [--long-max-tokens 512]
//   [--draft-dir <folder>] [--mtp-depth N]
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { readFileSync, writeFileSync } from "node:fs";

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/u, ""), process.argv[i + 1]);
const need = (k) => args.get(k) ?? (() => { throw new Error(`--${k} is required`); })();
const [binary, folder, out] = [need("engine"), need("model-dir"), need("out")];
const textOnly = args.get("text-only") === "1";
const reuse = args.get("reuse") !== "0";
const padRepeats = Number(args.get("pad-repeats") ?? 700);
const longMaxTokens = Number(args.get("long-max-tokens") ?? 512);

const token = randomBytes(32).toString("hex");
const child = spawn(binary, [], { stdio: ["pipe", "pipe", "inherit"] });
let ready; const readyP = new Promise((r) => (ready = r));
const waiting = new Map();
createInterface({ input: child.stdout }).on("line", (l) => { let m; try { m = JSON.parse(l); } catch { return; } if (m.type === "ready") ready(m); if (m.type === "response") waiting.get(m.id)?.(m); });
let n = 0;
const control = (method, params) => new Promise((resolve, reject) => { const id = String(++n); waiting.set(id, (m) => (m.ok ? resolve(m.result) : reject(new Error(m.error.message)))); child.stdin.write(`${JSON.stringify({ type: "request", id, method, params })}\n`); });
const libraryFolders = [{ id: "probe", path: folder }];
if (args.get("draft-dir")) libraryFolders.push({ id: "draft", path: args.get("draft-dir") });
child.stdin.write(`${JSON.stringify({ type: "hello", protocol: 1, token, options: { idleUnloadSeconds: 0, promptReuse: reuse, libraryFolders } })}\n`);
const { port } = await readyP;

const results = {};
async function chat(name, messages, { maxTokens = 40, cacheKey } = {}) {
  const started = Date.now();
  const body = { model: "library/probe/_root", messages, temperature: 0, max_tokens: maxTokens, stream: false };
  if (cacheKey) body.prompt_cache_key = cacheKey;
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const ms = Date.now() - started;
  const json = await response.json().catch(() => ({}));
  const reply = json.choices?.[0]?.message?.content ?? "";
  results[name] = { status: response.status, ms, usage: json.usage ?? null, reply, error: json.error ?? null };
  console.log(`${name} ${response.status} ${ms} ms ${JSON.stringify(json.usage ?? json.error ?? {})} ${JSON.stringify(reply.slice(0, 80))}`);
  return reply;
}

try {
  const loadParams = { model: "library/probe/_root", textOnly };
  if (args.get("draft-dir")) loadParams.draftModel = "library/draft/_root";
  if (args.get("mtp-depth")) loadParams.mtpDepth = Number(args.get("mtp-depth"));
  await control("load", loadParams);
  const pad = "The harbor at dawn is quiet. Gulls circle the masts while the ferry crew checks the ropes, the fuel and the tide tables for the crossing. ".repeat(padRepeats);
  const system = { role: "system", content: `You are a concise assistant. Context follows.\n${pad}` };
  const turn1 = [system, { role: "user", content: "Say hello in one short sentence." }];
  const reply1 = await chat("turn1", turn1);
  const turn2 = [...turn1, { role: "assistant", content: reply1 }, { role: "user", content: "Now say goodbye in one short sentence." }];
  const reply2 = await chat("turn2-appends", turn2);
  await chat("turn2-repeat", turn2);
  const turn3 = [...turn2, { role: "assistant", content: reply2 }, { role: "user", content: "Count to three." }];
  await chat("turn3-appends", turn3);

  // Long-reply identity: the appended turn reuses the kept prefix on partition "reuse";
  // the identical full conversation on partition "cold" has no entry and prefills cold.
  const longAsk = "Write a detailed explanation of how a sailboat tacks against the wind, in at least four paragraphs.";
  const longBase = [system, { role: "user", content: "Acknowledge with the single word Ready." }];
  const readyReply = await chat("long-turn1", longBase, { cacheKey: "reuse" });
  const longFull = [...longBase, { role: "assistant", content: readyReply }, { role: "user", content: longAsk }];
  await chat("long-reused", longFull, { maxTokens: longMaxTokens, cacheKey: "reuse" });
  await chat("long-cold", longFull, { maxTokens: longMaxTokens, cacheKey: "cold" });
  results.identity = results["long-reused"]?.reply === results["long-cold"]?.reply;

  if (args.get("image")) {
    const png = readFileSync(args.get("image")).toString("base64");
    await chat("image", [
      { role: "user", content: [
        { type: "text", text: "Describe this image in one short sentence." },
        { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
      ] },
    ], { maxTokens: 80 });
    // A media turn breaks the reuse chain; the next text turn is cold and the one after reuses.
    const afterImage = [...turn3, { role: "assistant", content: results["turn3-appends"]?.reply ?? "" }, { role: "user", content: "Say the word anchor." }];
    const anchor = await chat("after-image-cold", afterImage);
    await chat("after-image-append", [...afterImage, { role: "assistant", content: anchor }, { role: "user", content: "Say the word buoy." }]);
  }
  const status = await control("status");
  results.peakMlxBytes = status.memory?.mlxPeakBytes ?? null;
  results.footprintBytes = status.memory?.processFootprintBytes ?? null;
} finally {
  writeFileSync(out, JSON.stringify({ textOnly, reuse, padRepeats, results }, null, 2));
  child.stdin.end();
  await new Promise((r) => child.once("exit", r));
}
console.log(`identity: ${results.identity}`);
