#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2173: serve `flint-int4-q4_1.gguf` through the bundled llama.cpp with the documented Flint
// profile (Jinja template, flash attention on, f16 K/V, -b 256 -ub 128, --swa-full unset), and
// refuse `swaFull: true` with the typed error. One isolated engine per arm.
//
//   node scripts/verify-engine-flint-2173.mjs --binary <engine> --gguf <file> --out <json>

import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { startEngine } from "./lib/engine-process.mjs";

const argument = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? resolve(process.argv[index + 1]) : fallback;
};
const binary = argument("binary");
const gguf = argument("gguf");
const out = argument("out", join(tmpdir(), "flint-2173.json"));
if (!binary || !gguf) {
  console.error("usage: node scripts/verify-engine-flint-2173.mjs --binary <engine> --gguf <file> --out <json>");
  process.exit(2);
}
const displayPath = (path) => path.startsWith(process.cwd() + "/") ? path.slice(process.cwd().length + 1) : path;
const digest = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const receipt = { object: "orvlet.flint-2173", generatedAt: new Date().toISOString(), engineBinary: displayPath(binary), gguf, runs: {} };

async function chat(endpoint, token, body, stream) {
  const response = await fetch(`${endpoint}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ ...body, stream, ...(stream ? { stream_options: { include_usage: true } } : {}) }),
    signal: AbortSignal.timeout(600_000),
  });
  if (!stream) {
    const json = await response.json();
    const message = json.choices?.[0]?.message ?? {};
    return { status: response.status, text: message.content ?? "", reasoning: message.reasoning_content ?? "", usage: json.usage ?? null, finish: json.choices?.[0]?.finish_reason ?? null };
  }
  let text = "", buffer = "", usage = null, done = false;
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") { done = true; continue; }
      const event = JSON.parse(data);
      text += event.choices?.[0]?.delta?.content ?? "";
      if (event.usage) usage = event.usage;
    }
  }
  return { status: response.status, text, usage, done };
}

// Arm 1: the documented profile, chat and stream.
{
  const state = mkdtempSync(join(tmpdir(), "flint-2173-serve-"));
  const engine = await startEngine({ binary, libraryFolders: [{ id: "w44-flint", path: dirname(gguf) }], stateDirectory: state });
  try {
    const models = await engine.command("listModels", { refresh: true }, 600_000);
    const target = models.find((entry) => entry.path && realpathSync(entry.path) === realpathSync(gguf));
    if (!target) throw new Error(`${gguf} is not listed`);
    receipt.runs.listed = { id: target.id, format: target.format, kind: target.kind, readiness: target.readiness };
    await engine.command("load", { model: target.id, contextTokens: 4096 }, 900_000);
    const status = await engine.command("status", {}, 60_000);
    receipt.runs.loaded = {
      flashAttention: status.model?.flashAttention ?? null,
      prefillChunk: status.model?.prefillChunk ?? null,
      contextTokens: status.model?.contextTokens ?? null,
      gpuLayers: status.model?.gpuLayers ?? null,
      offloadedLayers: status.model?.offloadedLayers ?? null,
      layerCount: status.model?.layerCount ?? null,
      weightsBytes: status.model?.weightsBytes ?? null,
      attentionKernel: status.model?.attentionKernel ?? null,
    };
    receipt.runs.profileLine = engine.logs.find((line) => line.includes("Flint GGUF serving profile")) ?? null;
    const body = { model: target.id, messages: [{ role: "user", content: "In one short sentence, what is a stable sort?" }], max_tokens: 48, temperature: 0, chat_template_kwargs: { enable_thinking: true } };
    const plain = await chat(engine.endpoint, engine.token, body, false);
    receipt.runs.chat = { ...plain, text: plain.text.slice(0, 400), textSha256_16: digest(plain.text) };
    const streamed = await chat(engine.endpoint, engine.token, body, true);
    receipt.runs.stream = { status: streamed.status, done: streamed.done, chars: streamed.text.length, textSha256_16: digest(streamed.text), matchesChat: streamed.text === plain.text, usage: streamed.usage };
  } finally {
    await engine.stop();
  }
}

// Arm 2: a --swa-full request must be refused with the typed error, before the model maps.
{
  const state = mkdtempSync(join(tmpdir(), "flint-2173-swa-"));
  const engine = await startEngine({ binary, libraryFolders: [{ id: "w44-flint", path: dirname(gguf) }], stateDirectory: state });
  try {
    const models = await engine.command("listModels", { refresh: true }, 600_000);
    const target = models.find((entry) => entry.path && realpathSync(entry.path) === realpathSync(gguf));
    if (!target) throw new Error(`${gguf} is not listed`);
    try {
      await engine.command("load", { model: target.id, contextTokens: 4096, swaFull: true }, 300_000);
      receipt.runs.swaFull = { refused: false };
    } catch (error) {
      receipt.runs.swaFull = { refused: true, message: String(error?.message ?? error).slice(0, 400) };
    }
  } finally {
    await engine.stop();
  }
}

writeFileSync(out, `${JSON.stringify(receipt, null, 2)}\n`);
console.log(JSON.stringify(receipt.runs.loaded ?? {}, null, 1));
console.log(receipt.runs.profileLine ?? "no profile line");
console.log(`chat ${receipt.runs.chat?.status} ${receipt.runs.chat?.textChars ?? receipt.runs.chat?.text?.length ?? 0} chars; stream done=${receipt.runs.stream?.done} matches=${receipt.runs.stream?.matchesChat}`);
console.log(`swaFull ${JSON.stringify(receipt.runs.swaFull)}`);
