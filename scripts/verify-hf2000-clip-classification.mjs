#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 1458: re-run of the accepted CLIP rank-13 native zero-shot classification comparison. A built
// orvlet-engine serves POST /v1/multimodal/classify from a model folder converted losslessly from the
// exact pinned original checkpoint, and every logit/probability is compared with the independent
// original CPU reference (scripts/reference-hf2000-clip-classification.py) at absolute tolerance 0.001.
// Run it under macOS sandbox-exec with outbound network denied except loopback; it refuses otherwise.
//
// Usage: node verify-hf2000-clip-classification.mjs ENGINE MODEL_DIR IMAGE_DIR REFERENCE OUT_JSON
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [binary, modelDir, imageDir, referencePath, outPath] = process.argv.slice(2).map((value) => resolve(value));
const MODEL = "library/clip/_root";
const TOLERANCE = 1e-3;
const directory = await mkdtemp(join(tmpdir(), "orvlet-row1458-clip-"));
const hash = async (file) => createHash("sha256").update(await readFile(file)).digest("hex");
const reference = JSON.parse(await readFile(referencePath, "utf8"));
const evidence = {
  schemaVersion: 1,
  repository: reference.repository,
  revision: reference.revision,
  binary,
  binarySHA256: await hash(binary),
  referenceSHA256: await hash(referencePath),
  modelFiles: {},
  absoluteTolerance: TOLERANCE,
  checks: [],
  cases: [],
};
for (const name of (await readdir(modelDir)).sort()) evidence.modelFiles[name] = await hash(join(modelDir, name));
const pass = (name, detail = {}) => {
  evidence.checks.push({ name, passed: true, ...detail });
  console.log(`ok - ${name}`);
};

evidence.offlineProbe = await new Promise((done) => {
  const socket = connect({ host: "1.1.1.1", port: 443 });
  const timer = setTimeout(() => { socket.destroy(); done({ refused: false, reason: "timeout" }); }, 3_000);
  socket.once("connect", () => { clearTimeout(timer); socket.destroy(); done({ refused: false, reason: "connected" }); });
  socket.once("error", (error) => { clearTimeout(timer); done({ refused: ["EPERM", "EACCES"].includes(error.code), reason: error.code }); });
});
assert.ok(evidence.offlineProbe.refused, `outbound network is not denied: ${JSON.stringify(evidence.offlineProbe)}`);
pass("outbound network denied by OS policy before the engine starts", evidence.offlineProbe);

const token = randomBytes(32).toString("hex");
let child, endpoint, tail = "", stderr = "";
const pending = new Map();
function start(options) {
  child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HOME: directory } });
  const ready = new Promise((resolveReady, reject) => {
    const timeout = setTimeout(() => reject(new Error("Engine ready timed out")), 30_000);
    child.stdout.on("data", (chunk) => {
      tail += chunk;
      for (let end; (end = tail.indexOf("\n")) >= 0; ) {
        const line = tail.slice(0, end);
        tail = tail.slice(end + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.type === "ready") { endpoint = `http://127.0.0.1:${message.port}`; clearTimeout(timeout); resolveReady(message); }
        if (message.type === "response" && pending.has(message.id)) {
          const waiting = pending.get(message.id);
          pending.delete(message.id);
          clearTimeout(waiting.timer);
          if (message.ok) waiting.resolve(message.result);
          else waiting.reject(new Error(message.error?.message ?? "Engine command failed"));
        }
      }
    });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-64_000); });
    child.once("exit", (code, signal) => { clearTimeout(timeout); reject(new Error(`Engine exited ${code}/${signal}`)); });
  });
  child.stdin.write(JSON.stringify({ type: "hello", protocol: 1, token, options }) + "\n");
  return ready;
}
function command(method, params = {}, timeout = 90_000) {
  const id = randomUUID();
  return new Promise((resolveReply, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, timeout);
    pending.set(id, { resolve: resolveReply, reject, timer });
    child.stdin.write(JSON.stringify({ type: "request", id, method, params }) + "\n");
  });
}
function post(path, body) {
  return new Promise((resolveReply, reject) => {
    const data = JSON.stringify(body);
    const started = performance.now();
    const wire = httpRequest(endpoint + path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(data) },
    }, (response) => {
      let text = "";
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolveReply({ status: response.statusCode, value: JSON.parse(text), milliseconds: performance.now() - started }));
    });
    wire.on("error", reject);
    wire.end(data);
  });
}
const maxAbs = (a, b) => a.reduce((m, value, index) => Math.max(m, Math.abs(value - b[index])), 0);

const watchdog = setTimeout(() => child?.kill("SIGKILL"), 8 * 60_000);
try {
  evidence.ready = await start({ home: directory, stateDirectory: join(directory, "state"), idleUnloadSeconds: 0, promptReuse: true,
    embeddingModel: MODEL, libraryFolders: [{ id: "clip", path: modelDir }] });
  const models = await command("listModels", { refresh: true });
  assert.ok(models.some((model) => model.id === MODEL), JSON.stringify(models));
  pass("the converted pinned CLIP folder is cataloged by the engine");

  let worstLogit = 0, worstProbability = 0, identity;
  for (const expected of reference.cases) {
    const bytes = await readFile(join(imageDir, expected.image));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), expected.imageSHA256);
    const body = { model: MODEL, labels: reference.prompts, image: { id: expected.image, type: "image", content: `data:image/png;base64,${bytes.toString("base64")}` } };
    const raw = await post("/v1/multimodal/classify", body);
    assert.equal(raw.status, 200, JSON.stringify(raw.value).slice(0, 500));
    const reply = raw.value;
    identity ??= reply.model_identity;
    assert.equal(reply.model_identity, identity);
    assert.equal(reply.scoring, "clip-trained-logit-softmax");
    const logits = reply.predictions.map((item) => item.logit);
    const probabilities = reply.predictions.map((item) => item.probability);
    assert.deepEqual(reply.predictions.map((item) => item.input_ids), reference.promptInputIDs);
    const logitError = maxAbs(logits, expected.logits);
    const probabilityError = maxAbs(probabilities, expected.probabilities);
    const record = { image: expected.image, imageSHA256: expected.imageSHA256, goldIndex: expected.goldIndex,
      nativeBestIndex: reply.best_index, referenceBestIndex: expected.bestIndex, promptTokens: reply.usage?.prompt_tokens,
      nativeLogits: logits, referenceLogits: expected.logits, nativeProbabilities: probabilities,
      maximumLogitAbsoluteError: logitError, maximumProbabilityAbsoluteError: probabilityError,
      firstRequestMilliseconds: raw.milliseconds };
    evidence.cases.push(record);
    assert.ok(logitError <= TOLERANCE && probabilityError <= TOLERANCE, `${expected.image}: ${logitError}/${probabilityError}`);
    assert.equal(reply.best_index, expected.goldIndex);
    assert.equal(reply.best_index, expected.bestIndex);
    assert.ok(Math.abs(reply.logit_scale - reference.logitScale) <= 1e-6);
    const repeat = await post("/v1/multimodal/classify", body);
    assert.equal(repeat.status, 200);
    const repeatDrift = maxAbs(repeat.value.predictions.map((item) => item.logit), logits);
    worstLogit = Math.max(worstLogit, logitError);
    worstProbability = Math.max(worstProbability, probabilityError);
    assert.ok(repeatDrift <= 1e-6, `repeat drift ${repeatDrift}`);
    record.repeatMaximumLogitDrift = repeatDrift;
  }
  pass("three pinned photographs: native logits/probabilities match the original CPU reference and the frozen gold labels",
    { maximumLogitAbsoluteError: worstLogit, maximumProbabilityAbsoluteError: worstProbability, tolerance: TOLERANCE, modelIdentity: identity });
  evidence.modelIdentity = identity;

  for (const [name, digest] of Object.entries(evidence.modelFiles)) assert.equal(await hash(join(modelDir, name)), digest);
  pass("model files are byte-identical after the run");
  evidence.finalStatus = await command("status");
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.error = String(error?.stack ?? error);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  if (child && child.exitCode === null) {
    const exited = new Promise((done) => child.once("exit", done));
    child.stdin.end();
    const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await exited;
    clearTimeout(kill);
  }
  evidence.engineExited = child?.exitCode !== null || child?.signalCode !== null;
  evidence.engineStderrTail = stderr.slice(-4_000);
  await rm(directory, { recursive: true, force: true });
  await writeFile(outPath, JSON.stringify(evidence, null, 2) + "\n");
  console.log(JSON.stringify({ passed: evidence.passed, checks: evidence.checks.length, error: evidence.error?.split("\n")[0] }));
}
