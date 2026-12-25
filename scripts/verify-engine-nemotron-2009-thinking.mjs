#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2009: the Nemotron 3.5 Lightning pack's thinking switch and reasoning budget through the
// engine's OpenAI API. One engine process, one real checkpoint, greedy requests only.
//
//   node scripts/verify-engine-nemotron-2009-thinking.mjs --binary <engine> --model-dir <dir> --out <json>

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
const modelDir = argument("model-dir");
const out = argument("out", join(tmpdir(), "nemotron-2009-thinking.json"));
if (!binary || !modelDir) {
  console.error("usage: node scripts/verify-engine-nemotron-2009-thinking.mjs --binary <engine> --model-dir <dir> --out <json>");
  process.exit(2);
}

const displayPath = (path) => path.startsWith(process.cwd() + "/") ? path.slice(process.cwd().length + 1) : path;
const digest = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const state = mkdtempSync(join(tmpdir(), "nemotron-2009-thinking-"));
const engine = await startEngine({
  binary,
  libraryFolders: [{ id: "w44-nemotron", path: dirname(modelDir) }],
  stateDirectory: state,
});
const summary = (response) => ({
  status: response.status,
  error: response.error ?? null,
  textChars: response.text.length,
  reasoningChars: response.reasoning.length,
  text: response.text.slice(0, 240),
  reasoning: response.reasoning.slice(0, 240),
  finishReason: response.finishReason,
  usage: response.usage,
  textSha256_16: digest(response.text),
  reasoningSha256_16: digest(response.reasoning),
});

try {
  const models = await engine.command("listModels", { refresh: true }, 600_000);
  const target = models.find((entry) => entry.path && realpathSync(entry.path) === realpathSync(modelDir));
  if (!target) throw new Error(`${modelDir} is not listed`);
  await engine.command("load", { model: target.id, contextTokens: 8192 }, 600_000);
  const status = await engine.command("status", {}, 60_000);
  const ask = async (body) => {
    const response = await fetch(`${engine.endpoint}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(600_000),
    });
    const json = await response.json();
    const message = json.choices?.[0]?.message ?? {};
    return {
      status: response.status,
      error: response.ok ? null : (json.error?.message ?? json.message ?? JSON.stringify(json).slice(0, 500)),
      text: message.content ?? "",
      reasoning: message.reasoning_content ?? message.reasoning ?? "",
      finishReason: json.choices?.[0]?.finish_reason ?? null,
      usage: json.usage ?? null,
    };
  };
  const messages = [{ role: "user", content: "A train leaves at 09:40 and takes 95 minutes. What time does it arrive? Answer with the time." }];
  const base = { model: target.id, messages, max_tokens: 512, temperature: 0 };
  const receipt = {
    object: "orvlet.nemotron-2009-thinking",
    generatedAt: new Date().toISOString(),
    engineBinary: displayPath(binary),
    model: { id: target.id, path: target.path, weightsBytes: target.sizeBytes },
    loaded: {
      contextTokens: status.model?.contextTokens ?? null,
      supportsTools: status.model?.supportsTools ?? null,
      flashAttention: status.model?.flashAttention ?? null,
    },
    runs: {},
  };
  for (const [name, extra] of [
    ["thinkingOff", { chat_template_kwargs: { enable_thinking: false } }],
    ["thinkingOn", { chat_template_kwargs: { enable_thinking: true } }],
    ["effortLow", { reasoning_effort: "low", chat_template_kwargs: { enable_thinking: true } }],
    ["effortHigh", { reasoning_effort: "high", chat_template_kwargs: { enable_thinking: true } }],
    ["default", {}],
  ]) {
    receipt.runs[name] = summary(await ask({ ...base, ...extra }));
  }
  writeFileSync(out, `${JSON.stringify(receipt, null, 2)}\n`);
  for (const [name, run] of Object.entries(receipt.runs)) {
    console.log(`${name}: status=${run.status} text=${run.textChars} reasoning=${run.reasoningChars} finish=${run.finishReason}${run.error ? ` error=${run.error.slice(0,180)}` : ""}`);
  }
} finally {
  await engine.stop();
}
