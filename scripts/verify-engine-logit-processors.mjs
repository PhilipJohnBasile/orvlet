#!/usr/bin/env node
// Actual local sampling acceptance; no user settings or model downloads.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  verifySamplingToolTurn,
  verifyIndependentPenalties,
} from "../tests/fixtures/engine-logit-processors.mjs";
const binary = resolve(process.argv[2] ?? "packages/desktop/resources/orvlet-engine/orvlet-engine");
const explore = process.argv.includes("--explore");
const directory = await mkdtemp(join(tmpdir(), "orvlet-logit-processors-"));
const token = randomBytes(32).toString("hex");
const options = {
  home: "/nonexistent",
  stateDirectory: directory,
  idleUnloadSeconds: 0,
  promptReuse: false,
  libraryFolders: [
    { id: "mlx", path: "/private/tmp/orvlet-parity-fixtures/library-a/qwen3-0.6b-mlx" },
    { id: "gguf", path: "/private/tmp/orvlet-parity-fixtures/gguf/qwen3-0.6b" },
  ],
};
const evidence = { directory, binary, verified: false, cases: [], failures: [] };
console.log(`Logit-processor receipt directory: ${directory}`);
let child,
  endpoint,
  pending = new Map(),
  tail = "",
  stderr = "";

async function start() {
  child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"] });
  tail = "";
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
          const entry = pending.get(message.id);
          if (entry) {
            pending.delete(message.id);
            clearTimeout(entry.timer);
            if (message.ok) entry.resolve(message.result);
            else entry.reject(new Error(message.error?.message ?? JSON.stringify(message.error)));
          }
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
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      pending.clear();
      reject(error);
    });
  });
  child.stdin.write(JSON.stringify({ type: "hello", protocol: 1, token, options }) + "\n");
  return await ready;
}
function command(method, params = {}, timeout = 120_000) {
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
async function stop() {
  if (!child || child.exitCode !== null) return;
  const current = child;
  const exited = new Promise((resolveExit) => current.once("exit", resolveExit));
  current.stdin.end();
  const timeout = setTimeout(() => current.kill("SIGKILL"), 5_000);
  await exited;
  clearTimeout(timeout);
}
async function post(path, body) {
  const response = await fetch(endpoint + path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  return { status: response.status, value: await response.json() };
}
function check(condition, description) {
  if (condition) return;
  evidence.failures.push(description);
  if (!explore) assert.fail(description);
}
function sample(reply) {
  assert.equal(reply.status, 200, JSON.stringify(reply.value));
  const choice = reply.value.choices[0];
  const entries = choice.logprobs?.content;
  assert.ok(entries?.length > 0);
  assert.ok(entries.every((entry) => Number.isFinite(entry.logprob) && entry.bytes?.length > 0));
  return {
    text: choice.message.content,
    finishReason: choice.finish_reason,
    usage: reply.value.usage,
    entries,
  };
}
const sequence = (value) => value.entries.map((entry) => entry.bytes.join(",")).join("|");
function firstScoreChange(left, right) {
  const a = new Map(
    left.entries[0].top_logprobs.map((entry) => [entry.bytes.join(","), entry.logprob]),
  );
  const changes = right.entries[0].top_logprobs
    .filter((entry) => a.has(entry.bytes.join(",")))
    .map((entry) => ({ bytes: entry.bytes, delta: entry.logprob - a.get(entry.bytes.join(",")) }));
  return {
    shared: changes.length,
    maximum: Math.max(0, ...changes.map((entry) => Math.abs(entry.delta))),
    changes,
  };
}
const messages = [
  {
    role: "user",
    content:
      "Continue repeating red only, with no explanation: red red red red red red red red red red red red",
  },
];
const defaults = {
  messages,
  temperature: 0.75,
  seed: 42,
  max_tokens: 16,
  top_p: 1,
  top_k: 0,
  min_p: 0,
  repetition_penalty: 1,
  presence_penalty: 0,
  frequency_penalty: 0,
  logprobs: true,
  top_logprobs: 20,
};
const watchdog = setTimeout(() => child?.kill("SIGKILL"), 180_000);
try {
  evidence.engineSHA256 = createHash("sha256")
    .update(await readFile(binary))
    .digest("hex");
  evidence.engine = await start();
  const models = await command("listModels", { refresh: true });
  for (const format of ["mlx", "gguf"]) {
    const model = models.find((entry) => entry.format === format && entry.kind === "chat");
    assert.ok(model, `${format} fixture required`);
    await command("load", { model: model.id, contextTokens: 4096 });
    const request = { ...defaults, model: model.id };
    const baseline = sample(await post("/v1/chat/completions", request));
    const repeat = sample(await post("/v1/chat/completions", request));
    const record = {
      format,
      model: model.id,
      request,
      baseline,
      repeat,
      penalties: [],
      invalid: [],
    };
    evidence.cases.push(record);
    check(
      sequence(baseline) === sequence(repeat),
      `${format}: fixed-seed control must repeat token bytes`,
    );
    record.penalties = await verifyIndependentPenalties({
      post,
      request,
      baseline,
      sample,
      sequence,
      firstScoreChange,
      check,
      format,
    });
    for (const [key, value] of [
      ["repetition_penalty", true],
      ["repetition_penalty", "2"],
      ["repetition_penalty", 11],
      ["presence_penalty", false],
      ["presence_penalty", "1"],
      ["presence_penalty", 3],
      ["frequency_penalty", true],
      ["frequency_penalty", "2"],
      ["frequency_penalty", -3],
      ["top_k", true],
      ["top_k", 1.5],
      ["seed", "42"],
      ["seed", 1.5],
      ["seed", -1],
      ["top_logprobs", 21],
    ]) {
      const response = await post("/v1/chat/completions", { ...request, [key]: value });
      record.invalid.push({ key, value, status: response.status, error: response.value.error });
      check(
        response.status === 400,
        `${format}: ${key}=${JSON.stringify(value)} must return 400, got ${response.status}`,
      );
    }
    record.recovery = sample(await post("/v1/chat/completions", request));
    check(
      sequence(record.recovery) === sequence(baseline),
      `${format}: invalid requests must not corrupt the next generation`,
    );
    const variedRequest = {
      ...request,
      temperature: 1,
      max_tokens: 24,
      messages: [
        {
          role: "user",
          content: "Invent a fresh opening sentence about an astronaut visiting a bakery.",
        },
      ],
    };
    const seeded = sample(await post("/v1/chat/completions", variedRequest));
    const seededRepeat = sample(await post("/v1/chat/completions", variedRequest));
    const otherSeed = sample(await post("/v1/chat/completions", { ...variedRequest, seed: 43 }));
    check(
      sequence(seeded) === sequence(seededRepeat),
      `${format}: stochastic fixed seed must repeat`,
    );
    check(
      sequence(seeded) !== sequence(otherSeed),
      `${format}: distinct seed must affect this varied prompt`,
    );
    const maximumSeed = sample(
      await post("/v1/chat/completions", { ...variedRequest, seed: 4294967295 }),
    );
    const maximumRepeat = sample(
      await post("/v1/chat/completions", { ...variedRequest, seed: 4294967295 }),
    );
    check(
      sequence(maximumSeed) === sequence(maximumRepeat),
      `${format}: maximum explicit seed must be deterministic`,
    );
    record.seeds = {
      request: variedRequest,
      seeded,
      seededRepeat,
      otherSeed,
      maximumSeed,
      maximumRepeat,
    };
    record.filters = [];
    for (const [key, value] of [
      ["top_k", 1],
      ["top_p", 0.1],
      ["min_p", 0.95],
    ]) {
      const result = sample(await post("/v1/chat/completions", { ...variedRequest, [key]: value }));
      check(
        sequence(result) !== sequence(seeded),
        `${format}: ${key} must change this varied prompt`,
      );
      record.filters.push({ key, value, result });
    }
    const constrained = sample(
      await post("/v1/chat/completions", {
        ...request,
        frequency_penalty: 2,
        max_tokens: 64,
        messages: [{ role: "user", content: "Return an object with color red." }],
        response_format: {
          type: "json_schema",
          json_schema: {
            schema: {
              type: "object",
              properties: { color: { const: "red" } },
              required: ["color"],
              additionalProperties: false,
            },
          },
        },
      }),
    );
    check(constrained.finishReason === "stop", `${format}: constrained generation must complete`);
    assert.deepEqual(JSON.parse(constrained.text), { color: "red" });
    record.constrained = constrained;
    record.tools = await verifySamplingToolTurn(post, model.id);
    await command("configure", { options: { ...options, promptReuse: true } });
    await command("unload");
    await command("load", { model: model.id, contextTokens: 4096 });
    const cacheRequest = { ...request, temperature: 0, frequency_penalty: 2 };
    const cold = sample(await post("/v1/chat/completions", cacheRequest));
    const warm = sample(await post("/v1/chat/completions", cacheRequest));
    record.cache = {
      cold,
      warm,
      cachedTokens: warm.usage.prompt_tokens_details?.cached_tokens ?? 0,
      sameTokens: sequence(cold) === sequence(warm),
      firstTokenScores: firstScoreChange(cold, warm),
    };
    if (format === "mlx") {
      check(
        record.cache.cachedTokens === cold.usage.prompt_tokens,
        "MLX exact repeat must reuse every prompt token and its raw boundary row",
      );
      check(
        record.cache.firstTokenScores.maximum === 0,
        "MLX exact prompt replay must preserve the first token's paired log-probabilities",
      );
    }
    check(
      record.cache.sameTokens,
      `${format}: prompt reuse must preserve penalty history and greedy token bytes`,
    );
    const repeatedWarm = sample(await post("/v1/chat/completions", cacheRequest));
    record.cache.repeatedWarm = repeatedWarm;
    record.cache.warmRepeatScores = firstScoreChange(warm, repeatedWarm);
    check(
      sequence(warm) === sequence(repeatedWarm) && record.cache.warmRepeatScores.maximum === 0,
      `${format}: identical warm execution state must repeat tokens and paired scores`,
    );
    const numericControl = { ...request, temperature: 0, prompt_cache_key: "numerical-control" };
    const controlCold = sample(await post("/v1/chat/completions", numericControl));
    const controlWarm = sample(await post("/v1/chat/completions", numericControl));
    record.cache.noPenaltyControl = {
      cold: controlCold,
      warm: controlWarm,
      firstTokenScores: firstScoreChange(controlCold, controlWarm),
      sameTokens: sequence(controlCold) === sequence(controlWarm),
    };
    await command("configure", { options });
    console.log(
      `${format}: recorded controls, penalty effects, validation, grammar, cache history`,
    );
  }
  evidence.verified = evidence.failures.length === 0;
  assert.equal(
    createHash("sha256")
      .update(await readFile(binary))
      .digest("hex"),
    evidence.engineSHA256,
  );
} finally {
  clearTimeout(watchdog);
  await stop();
  await writeFile(join(directory, "receipt.json"), JSON.stringify(evidence, null, 2));
  await writeFile(join(directory, "engine-stderr.log"), stderr);
  console.log(`Logit-processor receipt: ${join(directory, "receipt.json")}`);
}
if (evidence.failures.length) console.log(JSON.stringify(evidence.failures, null, 2));
