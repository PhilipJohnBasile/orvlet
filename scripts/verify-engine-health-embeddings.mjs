#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Real bundled-engine acceptance; only isolated state and read-only model copies are used.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { request as httpRequest } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const binary = resolve(process.argv[2] ?? "packages/desktop/resources/orvlet-engine/orvlet-engine");
const fixtures = "/private/tmp/orvlet-parity-fixtures";
const encoderRoot = join(fixtures, "embedding/bge-small-en-v1.5");
const encoderFile = join(encoderRoot, "bge-small-en-v1.5-f16.gguf");
const directory = await mkdtemp(join(tmpdir(), "orvlet-health-embed-smoke-"));
const hash = async (file) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
const evidence = {
  directory,
  binary,
  binarySHA256: await hash(binary),
  encoderSHA256: await hash(encoderFile),
  provenance: JSON.parse(await readFile(join(encoderRoot, "provenance.json"), "utf8")),
  assertions: [],
};
const token = randomBytes(32).toString("hex");
let options = {
  home: directory,
  stateDirectory: join(directory, "state"),
  idleUnloadSeconds: 0,
  promptReuse: true,
};
let child,
  endpoint,
  tail = "",
  stderr = "";
const pending = new Map();
async function start() {
  child = spawn(binary, [], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: directory },
  });
  const ready = new Promise((resolveReady, reject) => {
    const timeout = setTimeout(() => reject(new Error("Engine ready timed out")), 30_000);
    child.stdout.on("data", (chunk) => {
      tail += chunk;
      for (;;) {
        const end = tail.indexOf("\n");
        if (end < 0) break;
        const line = tail.slice(0, end);
        tail = tail.slice(end + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          reject(new Error("Non-JSON engine output"));
          continue;
        }
        if (message.type === "ready") {
          endpoint = `http://127.0.0.1:${message.port}`;
          clearTimeout(timeout);
          resolveReady(message);
        }
        if (message.type === "response") {
          const request = pending.get(message.id);
          if (!request) continue;
          pending.delete(message.id);
          clearTimeout(request.timer);
          if (message.ok) request.resolve(message.result);
          else request.reject(new Error(message.error?.message ?? "Engine command failed"));
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-64_000);
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      const error = new Error(`Engine exited ${code}/${signal}`);
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.reject(error);
      }
      pending.clear();
      reject(error);
    });
  });
  child.stdin.write(JSON.stringify({ type: "hello", protocol: 1, token, options }) + "\n");
  return ready;
}
function command(method, params = {}, timeout = 90_000) {
  const id = randomUUID();
  return new Promise((resolveReply, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out`));
    }, timeout);
    pending.set(id, { resolve: resolveReply, reject, timer });
    child.stdin.write(JSON.stringify({ type: "request", id, method, params }) + "\n");
  });
}
async function request(
  path,
  { body, method = body ? "POST" : "GET", auth = true, headers = {} } = {},
) {
  return new Promise((resolveReply, reject) => {
    const data = body ? JSON.stringify(body) : undefined;
    const wire = httpRequest(
      endpoint + path,
      {
        method,
        headers: {
          ...(auth ? { authorization: `Bearer ${token}` } : {}),
          "content-type": "application/json",
          ...(data ? { "content-length": Buffer.byteLength(data) } : {}),
          ...headers,
        },
        signal: AbortSignal.timeout(60_000),
      },
      (response) => {
        let result = "";
        response.on("data", (chunk) => {
          result += chunk;
        });
        response.on("error", reject);
        response.on("end", () => {
          try {
            resolveReply({ status: response.statusCode, value: JSON.parse(result) });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    wire.on("error", reject);
    wire.end(data);
  });
}
async function embed(input, rest = {}) {
  return request("/api/embed", {
    body: { model: "library/encoder/bge-small-en-v1.5-f16.gguf", input, ...rest },
  });
}
async function status() {
  return command("status");
}
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
  child.stdin.end();
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5_000);
  await exited;
  clearTimeout(timeout);
}
const dot = (a, b) => a.reduce((sum, value, index) => sum + value * b[index], 0);
function validVector(value, dimensions) {
  assert.equal(value.length, dimensions);
  assert.ok(value.every(Number.isFinite));
  assert.ok(Math.abs(dot(value, value) - 1) < 1e-5);
}
function checked(reply, code = 200) {
  assert.equal(reply.status, code, JSON.stringify(reply.value));
  return reply.value;
}
const watchdog = setTimeout(() => child?.kill("SIGKILL"), 5 * 60_000);
try {
  evidence.ready = await start();
  evidence.health = checked(await request("/health"));
  assert.deepEqual(Object.keys(evidence.health).sort(), ["service", "status", "version"]);
  assert.equal(evidence.health.status, "ok");
  checked(await request("/health/"));
  const empty = await status();
  assert.equal(empty.model, undefined);
  assert.equal(empty.embeddingModel, undefined);
  assert.deepEqual(await command("listModels"), []);
  checked(await request("/health", { auth: false }), 401);
  checked(
    await request("/health", { headers: { authorization: `Bearer ${"f".repeat(64)}` } }),
    401,
  );
  checked(await request("/health", { headers: { Host: "evil.example" } }), 403);
  checked(await request("/health", { headers: { Origin: "null" } }), 403);
  checked(await request("/health", { method: "POST", body: {} }), 405);
  checked(await embed("hello"), 400);
  evidence.assertions.push(
    "Authenticated health succeeds with empty catalog and no loaded model; auth, Host, Origin and method refusals remain enforced.",
  );
  options = {
    ...options,
    embeddingModel: "library/encoder/bge-small-en-v1.5-f16.gguf",
    libraryFolders: [
      { id: "encoder", path: encoderRoot },
      { id: "chat", path: join(fixtures, "library-a/qwen3-0.6b-mlx") },
    ],
  };
  await command("configure", { options });
  const models = await command("listModels", { refresh: true });
  assert.ok(
    models.some((model) => model.id === options.embeddingModel && model.kind === "embedding"),
  );
  const chat = "library/chat/_root";
  await command("load", { model: chat, contextTokens: 4096 });
  const texts = [
    "The cat sat on the mat.",
    "A kitten rested on a rug.",
    "Quarterly revenue grew by nine percent.",
  ];
  const batch = checked(await embed(texts));
  assert.equal(batch.model, options.embeddingModel);
  assert.equal(batch.embeddings.length, 3);
  for (const vector of batch.embeddings) validVector(vector, 384);
  assert.ok(batch.load_duration > 0 && batch.total_duration >= batch.load_duration);
  assert.ok(Number.isSafeInteger(batch.prompt_eval_count) && batch.prompt_eval_count > 0);
  const semantic = dot(batch.embeddings[0], batch.embeddings[1]),
    unrelated = dot(batch.embeddings[0], batch.embeddings[2]);
  assert.ok(semantic > unrelated + 0.1);
  const single = checked(await embed(texts[0], { truncate: false, dimensions: 384 }));
  assert.equal(single.load_duration, 0);
  assert.ok(
    single.embeddings[0].every((value, i) => Math.abs(value - batch.embeddings[0][i]) < 1e-5),
  );
  const reduced = checked(await embed(texts[0], { dimensions: 128 }));
  validVector(reduced.embeddings[0], 128);
  const prefix = single.embeddings[0].slice(0, 128),
    norm = Math.sqrt(dot(prefix, prefix));
  assert.ok(reduced.embeddings[0].every((value, i) => Math.abs(value - prefix[i] / norm) < 1e-5));
  const long = "Rivers run to the sea. ".repeat(300);
  const truncated = checked(await embed(long));
  assert.equal(truncated.prompt_eval_count, 512);
  const narrow = checked(await embed(long, { options: { num_ctx: 32 } }));
  assert.equal(narrow.prompt_eval_count, 32);
  checked(await embed(long, { truncate: false }), 400);
  checked(await embed(long, { truncate: false, options: { num_ctx: 32 } }), 400);
  const full = checked(
    await request("/v1/embeddings", { body: { model: options.embeddingModel, input: long } }),
  );
  assert.ok(full.usage.prompt_tokens > 512);
  checked(
    await request("/v1/embeddings", {
      body: { model: options.embeddingModel, input: texts[0], dimensions: 128 },
    }),
    400,
  );
  for (const patch of [
    { truncate: 0 },
    { dimensions: true },
    { dimensions: 1.5 },
    { keep_alive: true },
    { options: { num_ctx: true } },
    { options: { num_ctx: 0 } },
    { options: { temperature: 0 } },
    { options: { num_gpu: 1 } },
    { model: chat },
  ]) {
    checked(await embed("hello", patch), patch.model ? 404 : 400);
  }
  checked(await request("/api/embed"), 405);
  checked(
    await request("/api/embed", {
      body: { model: options.embeddingModel, input: "hello" },
      auth: false,
    }),
    401,
  );
  assert.equal((await status()).model.id, chat);
  const boundaryOnly = checked(await embed(["", "  ", "hello"]));
  assert.equal(boundaryOnly.embeddings.length, 3);
  for (const vector of boundaryOnly.embeddings) validVector(vector, 384);
  for (const input of [undefined, null, "", []]) {
    const preload = checked(await embed(input));
    assert.deepEqual(preload.embeddings, []);
    assert.equal(preload.prompt_eval_count, 0);
  }
  checked(
    await request("/v1/embeddings", { body: { model: options.embeddingModel, input: "" } }),
    400,
  );
  checked(await embed([], { keep_alive: 0 }));
  assert.equal((await status()).embeddingModel, undefined);
  const expiry = checked(await embed([], { keep_alive: "50ms" }));
  assert.ok(expiry.load_duration > 0);
  for (let attempt = 0; attempt < 200 && (await status()).embeddingModel; attempt++) await delay(5);
  assert.equal((await status()).embeddingModel, undefined);
  assert.equal((await status()).model.id, chat);
  checked(await embed("retain", { keep_alive: -1 }));
  await delay(100);
  assert.equal((await status()).embeddingModel, options.embeddingModel);
  options = { ...options, embeddingModel: null };
  await command("configure", { options });
  checked(await embed("cleared"), 400);
  assert.equal((await status()).embeddingModel, undefined);
  assert.equal((await status()).model.id, chat);
  checked(await request("/health"));
  evidence.assertions.push(
    "Real BGE vectors are finite, normalized and semantically meaningful; cold/warm timing, single/batch, dimension reduction, truncate/reject and num_ctx work.",
  );
  evidence.assertions.push(
    "OpenAI complete-window embeddings remain intact; unsupported/invalid controls refuse without replacing chat.",
  );
  evidence.assertions.push(
    "Zero release, timed expiry, negative pin and explicit configured-encoder clear affect only encoder residency; chat survives.",
  );
  evidence.measurements = {
    semantic,
    unrelated,
    coldLoadNanoseconds: batch.load_duration,
    promptTokens: batch.prompt_eval_count,
    truncatedTokens: truncated.prompt_eval_count,
    narrowTokens: narrow.prompt_eval_count,
    completeWindowTokens: full.usage.prompt_tokens,
  };
  assert.equal(await hash(encoderFile), evidence.encoderSHA256);
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.error = String(error);
  throw error;
} finally {
  clearTimeout(watchdog);
  await stop();
  await writeFile(join(directory, "engine.stderr.log"), stderr);
  await writeFile(join(directory, "receipt.json"), JSON.stringify(evidence, null, 2) + "\n");
  console.log(
    JSON.stringify({ directory, passed: evidence.passed, binarySHA256: evidence.binarySHA256 }),
  );
}
