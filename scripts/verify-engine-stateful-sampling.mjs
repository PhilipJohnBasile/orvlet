#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Real resource-binary acceptance with owned state and read-only model fixtures.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { deflateSync } from "node:zlib";

const binary = resolve(process.argv[2] ?? "packages/desktop/resources/orvlet-engine/orvlet-engine");
const fixtures = "/private/tmp/orvlet-parity-fixtures";
const directory = await mkdtemp(join(tmpdir(), "orvlet-stateful-sampling-"));
const hash = async (path) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
const evidence = {
  binary,
  binarySHA256: await hash(binary),
  directory,
  cases: [],
  failures: [],
  verified: false,
};
const token = randomBytes(32).toString("hex");
const options = {
  home: "/nonexistent",
  stateDirectory: join(directory, "state"),
  idleUnloadSeconds: 0,
  promptReuse: true,
  libraryFolders: [
    { id: "vision", path: join(fixtures, "vision/smolvlm2-500m") },
    { id: "hybrid", path: join(fixtures, "hybrid/qwen3.5-0.8b-4bit") },
  ],
};
let child,
  endpoint,
  tail = "",
  stderr = "",
  closed;
const pending = new Map();

async function start() {
  child = spawn(binary, [], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: directory },
  });
  closed = new Promise((resolveClosed) => child.once("close", resolveClosed));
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
          reject(new Error("Non-JSON Engine output"));
          continue;
        }
        if (message.type === "ready") {
          endpoint = `http://127.0.0.1:${message.port}`;
          clearTimeout(timeout);
          resolveReady(message);
        }
        if (message.type === "response") {
          const entry = pending.get(message.id);
          if (!entry) continue;
          pending.delete(message.id);
          clearTimeout(entry.timer);
          if (message.ok) entry.resolve(message.result);
          else entry.reject(new Error(message.error?.message ?? "Engine command failed"));
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-64_000);
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      const error = new Error(`Engine exited ${code}/${signal}`);
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      pending.clear();
      reject(error);
    });
  });
  child.stdin.write(JSON.stringify({ type: "hello", protocol: 1, token, options }) + "\n");
  return ready;
}

function command(method, params = {}) {
  const id = randomUUID();
  return new Promise((resolveReply, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out`));
    }, 60_000);
    pending.set(id, { resolve: resolveReply, reject, timer });
    child.stdin.write(JSON.stringify({ type: "request", id, method, params }) + "\n");
  });
}

async function stop() {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    await Promise.race([command("shutdown"), delay(2_000)]);
  } catch {
    /* Exit rejects pending commands. */
  }
  await Promise.race([closed, delay(2_000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await closed;
}

async function request(path, body) {
  const response = await fetch(endpoint + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const value = await response.json();
  assert.equal(response.status, 200, JSON.stringify(value));
  return value;
}

function redImage() {
  const crc32 = (bytes) => {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (name, data) => {
    const type = Buffer.from(name),
      size = Buffer.alloc(4),
      checksum = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(Buffer.concat([type, data])));
    return Buffer.concat([size, type, data, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(384);
  header.writeUInt32BE(384, 4);
  header[8] = 8;
  header[9] = 2;
  const pixels = Buffer.alloc(384 * (1 + 384 * 3));
  for (let y = 0; y < 384; y++)
    for (let x = 0; x < 384; x++) pixels[y * (1 + 384 * 3) + 1 + x * 3] = 255;
  return (
    "data:image/png;base64," +
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(pixels)),
      chunk("IEND", Buffer.alloc(0)),
    ]).toString("base64")
  );
}

function sample(json) {
  const choice = json.choices[0],
    scores = choice.logprobs.content[0];
  assert.ok(scores?.top_logprobs?.length);
  assert.equal(json.usage.prompt_tokens_details.cached_tokens, 0);
  assert.ok(json.usage.completion_tokens >= 1 && json.usage.completion_tokens <= 16);
  assert.ok(["stop", "length"].includes(choice.finish_reason));
  if (choice.finish_reason === "length") assert.equal(json.usage.completion_tokens, 16);
  return {
    text: choice.message.content,
    firstBytes: scores.bytes,
    usage: json.usage,
    finishReason: choice.finish_reason,
    firstScores: Object.fromEntries(
      scores.top_logprobs.map((score) => [score.bytes.join(","), score.logprob]),
    ),
  };
}

const watchdog = setTimeout(() => child?.kill("SIGKILL"), 180_000);
try {
  console.log(`Stateful sampling receipt directory: ${directory}`);
  evidence.engine = await start();
  const models = await command("listModels", { refresh: true });
  for (const kind of ["vision", "hybrid"]) {
    const model = models.find((entry) => entry.libraryFolderId === kind && entry.kind === "chat");
    assert.ok(model, `${kind} fixture required`);
    await command("load", { model: model.id, contextTokens: 4096 });
    const prompt =
      kind === "vision"
        ? "Look at the image. What is the background color? Answer with the color only. Repeated word:" +
          " red".repeat(12)
        : "Continue repeating the following word. Write one word only:\n" + "red\n".repeat(12);
    const messages = [
      {
        role: "user",
        content:
          kind === "vision"
            ? [
                { type: "image_url", image_url: { url: redImage() } },
                { type: "text", text: prompt },
              ]
            : prompt,
      },
    ];
    const body = {
      model: model.id,
      messages,
      temperature: 0,
      max_tokens: 16,
      seed: 42,
      logprobs: true,
      top_logprobs: 20,
      prompt_cache_key: `${kind}-sampling`,
      chat_template_kwargs: { enable_thinking: false },
    };
    const rendered = await request("/v1/apply-template", { model: model.id, messages });
    const tokenize = async (content) =>
      (
        await request("/v1/tokenize", {
          model: model.id,
          content,
          add_special: false,
          parse_special: true,
        })
      ).tokens;
    const ids = await tokenize(rendered.prompt);
    assert.equal(ids.length, rendered.tokens);
    const repeated = await tokenize(kind === "vision" ? " red" : "red"),
      history = ids.slice(-20);
    assert.equal(repeated.length, 1);
    assert.ok(history.filter((id) => id === repeated[0]).length >= 2);
    const baseline = sample(await request("/v1/chat/completions", body));
    const repeat = sample(await request("/v1/chat/completions", body));
    assert.ok(baseline.text.trim());
    if (kind === "vision") assert.ok(baseline.text.toLowerCase().includes("red"));
    assert.deepEqual(await tokenize(Buffer.from(baseline.firstBytes).toString("utf8")), repeated);
    assert.equal(baseline.text, repeat.text);
    assert.deepEqual(baseline.firstScores, repeat.firstScores);
    const record = {
      kind,
      model: model.id,
      baseline,
      repeatedTokenID: repeated[0],
      history,
      penalties: [],
    };
    evidence.cases.push(record);
    for (const [key, value] of [
      ["repetition_penalty", 1.5],
      ["presence_penalty", 1],
      ["frequency_penalty", 1],
    ]) {
      const changed = sample(await request("/v1/chat/completions", { ...body, [key]: value }));
      const again = sample(await request("/v1/chat/completions", { ...body, [key]: value }));
      const maximum = Math.max(
        0,
        ...Object.entries(changed.firstScores).flatMap(([id, score]) =>
          baseline.firstScores[id] === undefined
            ? []
            : [Math.abs(score - baseline.firstScores[id])],
        ),
      );
      assert.ok(maximum > 0.01, `${kind} ${key} must change actual first scores`);
      assert.equal(changed.text, again.text);
      assert.deepEqual(changed.firstScores, again.firstScores);
      record.penalties.push({ processor: key, value, maximumFirstScoreShift: maximum, ...changed });
    }
    if (kind === "hybrid") {
      record.interleaved = sample(
        await request("/v1/chat/completions", {
          ...body,
          messages: [{ role: "user", content: "Name an ocean in one word." }],
        }),
      );
      record.restored = sample(await request("/v1/chat/completions", body));
      assert.equal(record.restored.text, baseline.text);
      assert.deepEqual(record.restored.firstScores, baseline.firstScores);
    }
    record.cacheStats = await request("/v1/cache/stats");
    assert.equal(record.cacheStats.entries, 0);
    assert.equal(record.cacheStats.tokens, 0);
    assert.equal(record.cacheStats.bytes, 0);
    await command("unload");
  }
  assert.equal(await hash(binary), evidence.binarySHA256);
  evidence.verified = true;
} catch (error) {
  evidence.failures.push(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  await stop();
  await writeFile(join(directory, "receipt.json"), JSON.stringify(evidence, null, 2) + "\n");
  await writeFile(join(directory, "engine-stderr.log"), stderr);
  console.log(
    JSON.stringify({
      verified: evidence.verified,
      failures: evidence.failures,
      receipt: join(directory, "receipt.json"),
    }),
  );
}
