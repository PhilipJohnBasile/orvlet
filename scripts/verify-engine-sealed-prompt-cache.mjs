#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 1218 real-binary acceptance (specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold
// snapshots"): a built orvlet-engine process, the private control channel, real local MLX models
// read from the Hugging Face store, and real process exits between phases. Owned temporary state
// only; the model store is never written. Usage:
//   node scripts/verify-engine-sealed-prompt-cache.mjs <orvlet-engine binary> [receipt.json]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const binary = resolve(process.argv[2] ?? "packages/desktop/resources/orvlet-engine/orvlet-engine");
const receiptPath = process.argv[3];
const directory = await mkdtemp(join(tmpdir(), "orvlet-sealed-cache-row1218-"));
const state = join(directory, "state");
const tier = join(state, "prompt-cache-tier");
const slots = join(state, "cache-slots");
const MODEL = "mlx-community/Qwen3-0.6B-4bit";
const OTHER_MODEL = "mlx-community/Qwen1.5-0.5B-Chat-4bit";
const SECRET = `Synthetic-1218-${randomBytes(6).toString("hex")}-harbor-ledger`;
const SESSION = "row-1218-real-binary-session";
const OTHER_SESSION = "row-1218-real-binary-other-partition";
const token = randomBytes(32).toString("hex");
const keyA = { keyId: randomBytes(8).toString("hex"), key: randomBytes(32).toString("base64") };
const keyB = { keyId: randomBytes(8).toString("hex"), key: randomBytes(32).toString("base64") };
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const evidence = {
  binary,
  binarySHA256: sha(await readFile(binary)),
  directory,
  startedAt: new Date().toISOString(),
  keyIds: { A: keyA.keyId, B: keyB.keyId },
  phases: [],
  verified: false,
};
const messages = (sessionNote) => [
  {
    role: "system",
    content: Array.from({ length: 24 }, (_, i) =>
      `Rule ${i + 1}: answer in plain English, stay brief, and keep ${SECRET} private for item ${i + 1}.`).join(" "),
  },
  { role: "user", content: `Where do ships dock? ${sessionNote}` },
];

let child, endpoint, tail = "", stderr = "", closed;
const pending = new Map();
const baseOptions = (encrypted, persistence = true) => ({
  home: homedir(),
  stateDirectory: state,
  idleUnloadSeconds: 0,
  promptReuse: true,
  automaticPromptCachePersistence: persistence,
  automaticPromptCacheEncryption: encrypted,
});

async function start(options) {
  tail = "";
  child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HOME: directory } });
  closed = new Promise((resolveClosed) => child.once("close", (code, signal) => resolveClosed({ code, signal })));
  const ready = new Promise((resolveReady, reject) => {
    const timeout = setTimeout(() => reject(new Error("Engine ready timed out")), 60_000);
    child.stdout.on("data", (chunk) => {
      tail += chunk;
      for (;;) {
        const end = tail.indexOf("\n");
        if (end < 0) break;
        const line = tail.slice(0, end);
        tail = tail.slice(end + 1);
        if (!line) continue;
        const message = JSON.parse(line);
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
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-256_000); });
    child.once("error", (error) => { clearTimeout(timeout); reject(error); });
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error(`Engine exited ${code}/${signal}`)); }
      pending.clear();
      reject(new Error(`Engine exited ${code}/${signal}`));
    });
  });
  child.stdin.write(JSON.stringify({ type: "hello", protocol: 1, token, options }) + "\n");
  return ready;
}

function command(method, params = {}) {
  const id = randomUUID();
  return new Promise((resolveReply, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 120_000);
    pending.set(id, { resolve: resolveReply, reject, timer });
    child.stdin.write(JSON.stringify({ type: "request", id, method, params }) + "\n");
  });
}

/** Main's Stop: `shutdown` on the control channel, or SIGTERM as on app quit. */
async function stop(how = "shutdown") {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return null;
  if (how === "shutdown") {
    try { await Promise.race([command("shutdown"), delay(5_000)]); } catch { /* exit rejects pending */ }
  } else {
    child.kill("SIGTERM");
  }
  const outcome = await Promise.race([closed, delay(15_000).then(() => null)]);
  if (!outcome) { child.kill("SIGKILL"); return { forced: true, ...(await closed) }; }
  return outcome;
}

async function http(path, body, expectOk = true) {
  const response = await fetch(endpoint + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
  const value = await response.json();
  if (expectOk) assert.equal(response.status, 200, JSON.stringify(value));
  return { status: response.status, value };
}

let modelIds;
async function resolveModels() {
  const models = await command("listModels", { refresh: true });
  const find = (prefix) => models.find((m) => m.kind === "chat" && (m.id === prefix || m.id.startsWith(prefix + "/")))?.id;
  modelIds = { main: find(MODEL), other: find(OTHER_MODEL) };
  assert.ok(modelIds.main, `${MODEL} must be in the local Hugging Face store`);
  assert.ok(modelIds.other, `${OTHER_MODEL} must be in the local Hugging Face store`);
}

async function chat({ model = modelIds.main, session = SESSION, note = "" } = {}) {
  const { value } = await http("/v1/chat/completions", {
    model, temperature: 0, max_tokens: 24, prompt_cache_key: session, orvlet_prompt_cache_eligible: true,
    messages: messages(note),
  });
  return {
    cached: value.usage?.prompt_tokens_details?.cached_tokens ?? -1,
    prompt: value.usage?.prompt_tokens ?? -1,
    text: value.choices?.[0]?.message?.content ?? "",
  };
}

async function list(folder) {
  try {
    return (await readdir(folder)).filter((name) => !name.startsWith(".")).sort();
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/** Every byte the engine wrote under the state folder, recursively. */
async function allFiles(folder) {
  const out = [];
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) out.push(...(await allFiles(path)));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

const NEEDLES = ["orvlet.tokens", "__metadata__", "orvlet.model", SESSION, SECRET];
async function plaintextHits(paths) {
  const hits = [];
  for (const path of paths) {
    const bytes = await readFile(path);
    for (const needle of NEEDLES) if (bytes.includes(Buffer.from(needle))) hits.push({ path, needle });
  }
  return hits;
}

const phase = (name, data) => {
  evidence.phases.push({ name, ...data });
  console.log(`[${name}] ${JSON.stringify(data)}`);
};

async function modelStoreFingerprint() {
  const root = join(homedir(), ".cache/huggingface/hub");
  const out = {};
  for (const name of ["models--mlx-community--Qwen3-0.6B-4bit", "models--mlx-community--Qwen1.5-0.5B-Chat-4bit"]) {
    const files = await allFiles(join(root, name));
    out[name] = await Promise.all(files.sort().map(async (path) => {
      const info = await stat(path);
      return `${path.slice(root.length)}:${info.size}:${info.mtimeMs}`;
    }));
  }
  return sha(Buffer.from(JSON.stringify(out)));
}

const watchdog = setTimeout(() => { child?.kill("SIGKILL"); process.exit(3); }, 20 * 60_000);
try {
  await mkdir(state, { recursive: true });
  const sentinel = join(state, "row1218-other-data.txt");
  await writeFile(sentinel, "user data the cache must never touch\n");
  const modelsBefore = await modelStoreFingerprint();

  // 1. Encryption and persistence on, key A over the control channel; a cold request seals.
  evidence.engine = await start(baseOptions(true));
  const statusBeforeKey = await command("promptCacheKeySet", { promptCacheKey: null });
  const keyReply = await command("promptCacheKeySet", { promptCacheKey: keyA });
  // Swift encodes a nil keyId by omitting it.
  assert.deepEqual({ keyId: null, ...statusBeforeKey }, { required: true, keyId: null });
  assert.deepEqual(keyReply, { required: true, keyId: keyA.keyId });
  assert.ok(!JSON.stringify(keyReply).includes(keyA.key), "the reply never echoes the key");
  await resolveModels();
  const cold = await chat();
  const sealedA = await list(tier);
  assert.equal(cold.cached, 0);
  assert.equal(sealedA.length, 1);
  assert.match(sealedA[0], /^[0-9a-f]+-[0-9a-f]+\.sealed$/u);
  const sealedPath = join(tier, sealedA[0]);
  const sealedBytes = await readFile(sealedPath);
  const mode = (await lstat(sealedPath)).mode & 0o777;
  assert.equal(sealedBytes.subarray(0, 8).toString("latin1"), "ORVPCS1\0");
  assert.equal(sealedBytes.subarray(8, 16).toString("latin1"), Buffer.from(keyA.keyId, "hex").toString("latin1"));
  assert.equal(mode, 0o600);
  const hitsA = await plaintextHits(await allFiles(state));
  assert.deepEqual(hitsA, [], "no snapshot metadata, session key or synthetic payload in any engine-written file");
  // A named slot (an explicit plaintext export) is other data that encryption changes must preserve.
  const slot = await http("/orvlet/cache/slots/row1218-keep/save", { prompt_cache_key: SESSION });
  const slotFiles = await list(slots);
  const slotBytesHash = sha(Buffer.concat(await Promise.all(slotFiles.map((n) => readFile(join(slots, n))))));
  phase("1-sealed-write", {
    cold, file: sealedA[0], bytes: sealedBytes.length, mode: mode.toString(8), magic: "ORVPCS1",
    headerKeyIdMatchesA: true, plaintextHits: hitsA.length, needlesScanned: NEEDLES.length - 1,
    slotSaved: slot.value.name ?? slot.value, slotFiles,
  });
  const stopped1 = await stop("shutdown");
  assert.deepEqual(await list(tier), sealedA, "Stop keeps the sealed snapshot");
  assert.ok((await readFile(sealedPath)).equals(sealedBytes));

  // 2. Restart (new process) with key A: only the sealed disk entry can supply the prefix.
  await start(baseOptions(true));
  await command("promptCacheKeySet", { promptCacheKey: keyA });
  await resolveModels();
  const restored = await chat();
  assert.ok(restored.cached >= 100, `sealed snapshot restored the prefix (${restored.cached})`);
  assert.equal(restored.text, cold.text, "a restored cache cannot change a temperature-0 answer");
  phase("2-restart-same-key-restores", { stopped: stopped1, restored, identicalAnswer: true });

  // Write a second partition's and a second model's own snapshots, for the swap cases below.
  const otherPartition = await chat({ session: OTHER_SESSION });
  const otherModel = await chat({ model: modelIds.other });
  const afterOthers = await list(tier);
  assert.equal(afterOthers.length, 3, JSON.stringify(afterOthers));
  const partitionFile = afterOthers.find((n) => n.split("-")[0] !== sealedA[0].split("-")[0]);
  const modelFile = afterOthers.find((n) => n !== sealedA[0] && n !== partitionFile);
  assert.ok(partitionFile && modelFile);
  phase("2b-other-identities-sealed", { otherPartition, otherModel, files: afterOthers, partitionFile, modelFile });
  const stopped2 = await stop("sigterm");

  // 3. Swap attacks between processes: A's valid sealed bytes under the other partition's and the
  //    other model's names; a one-byte change in A's own file. Each must install nothing.
  const pristineA = await readFile(sealedPath);
  await copyFile(sealedPath, join(tier, partitionFile));
  await copyFile(sealedPath, join(tier, modelFile));
  const tampered = Buffer.from(pristineA);
  const flipAt = 64 + 4096; // inside the first chunk's ciphertext, past the 64-byte header
  tampered[flipAt] ^= 0x01;
  await writeFile(sealedPath, tampered);
  await start(baseOptions(true));
  await command("promptCacheKeySet", { promptCacheKey: keyA });
  await resolveModels();
  const swapPartition = await chat({ session: OTHER_SESSION });
  const swapModel = await chat({ model: modelIds.other });
  const tamperedRun = await chat();
  assert.equal(swapPartition.cached, 0, "another partition's sealed bytes install nothing");
  assert.equal(swapModel.cached, 0, "another model's sealed bytes install nothing");
  assert.equal(tamperedRun.cached, 0, "a changed byte installs nothing");
  assert.equal(swapPartition.text, otherPartition.text);
  assert.equal(swapModel.text, otherModel.text);
  assert.equal(tamperedRun.text, cold.text);
  // The refused files were removed and fresh snapshots sealed in their place.
  const afterSwap = await list(tier);
  const replaced = {};
  for (const name of [sealedA[0], partitionFile, modelFile]) {
    replaced[name] = !(await readFile(join(tier, name))).equals(name === sealedA[0] ? tampered : pristineA);
  }
  assert.ok(Object.values(replaced).every(Boolean), JSON.stringify(replaced));
  phase("3-swap-and-tamper-refused", {
    stopped: stopped2, swapPartition, swapModel, tamperedRun, flipAt, afterSwap, replacedWithFreshSeal: replaced,
  });
  const stopped3 = await stop("shutdown");

  // 4. Restart without a key (the CLI daemon, a reset Keychain): nothing read, nothing written.
  const keptBefore = Object.fromEntries(await Promise.all((await list(tier)).map(async (n) => [n, sha(await readFile(join(tier, n)))])));
  await start(baseOptions(true));
  await resolveModels();
  const keyless = await chat();
  const keptAfter = Object.fromEntries(await Promise.all((await list(tier)).map(async (n) => [n, sha(await readFile(join(tier, n)))])));
  assert.equal(keyless.cached, 0, "no key: a cold prefill, never a plaintext fallback");
  assert.deepEqual(keptAfter, keptBefore, "sealed snapshots are kept unchanged and nothing new is written");
  phase("4-restart-without-key", { stopped: stopped3, keyless, files: Object.keys(keptAfter).length });
  // A fresh process: the keyless run's hot (memory) tier legitimately holds this prefix.
  const stopped4 = await stop("shutdown");

  // 5. Wrong key (key B) in a new process: the snapshots sealed with A are wiped, nothing installs,
  //    B seals anew.
  await start(baseOptions(true));
  await resolveModels();
  await command("promptCacheKeySet", { promptCacheKey: keyB });
  const afterKeyB = await list(tier);
  const wrongKey = await chat();
  const sealedB = await list(tier);
  const sealedBKeyId = (await readFile(join(tier, sealedB[0]))).subarray(8, 16).toString("hex");
  assert.deepEqual(afterKeyB, [], "snapshots of another key are wiped");
  assert.equal(wrongKey.cached, 0);
  assert.equal(sealedB.length, 1);
  assert.equal(sealedBKeyId, keyB.keyId);
  phase("5-wrong-key", { stopped: stopped4, afterKeyB, wrongKey, sealedB, sealedBKeyId });
  const stopped5 = await stop("shutdown");

  // 6. Restart with key B restores; then disable persistence: the tier is erased, other data kept.
  await start(baseOptions(true));
  await command("promptCacheKeySet", { promptCacheKey: keyB });
  await resolveModels();
  const restoredB = await chat();
  assert.ok(restoredB.cached >= 100, `key B snapshot restored (${restoredB.cached})`);
  await command("configure", { options: baseOptions(true, false) });
  const afterDisable = await list(tier);
  const disabledRun = await chat();
  const afterDisabledRun = await list(tier);
  assert.deepEqual(afterDisable, [], "turning persistence off erases the sealed snapshots");
  assert.deepEqual(afterDisabledRun, [], "nothing is written while persistence is off");
  const slotFilesAfter = await list(slots);
  const slotHashAfter = sha(Buffer.concat(await Promise.all(slotFilesAfter.map((n) => readFile(join(slots, n))))));
  assert.deepEqual(slotFilesAfter, slotFiles, "named slots survive");
  assert.equal(slotHashAfter, slotBytesHash);
  assert.equal(await readFile(sentinel, "utf8"), "user data the cache must never touch\n");
  phase("6-restart-key-B-then-disable", { stopped: stopped5, restoredB, afterDisable, disabledRun, slotFilesAfter, slotUnchanged: true, sentinelUnchanged: true });
  const stopped6 = await stop("shutdown");

  // 7. Restart with persistence off: still nothing on disk; then encryption off with persistence on
  //    writes plaintext (the control showing the scan would find the payload).
  await start(baseOptions(false, true));
  await resolveModels();
  const plain = await chat();
  const plainFiles = await list(tier);
  const plainHits = await plaintextHits(plainFiles.map((n) => join(tier, n)));
  assert.deepEqual(plainFiles.map((n) => n.split(".").pop()), ["safetensors"]);
  assert.ok(plainHits.some((h) => h.needle === "orvlet.tokens"), "control: a plaintext snapshot exposes its metadata");
  // 8. Turning encryption on (live configure) wipes that plaintext; with no key nothing is written.
  await command("configure", { options: baseOptions(true, true) });
  const afterEncryptOn = await list(tier);
  assert.deepEqual(afterEncryptOn, [], "turning encryption on erases the plaintext snapshot");
  phase("7-8-plaintext-control-and-encrypt-on-wipe", { stopped: stopped6, plain, plainFiles, plainHitNeedles: [...new Set(plainHits.map((h) => h.needle))], afterEncryptOn });
  const stopped8 = await stop("shutdown");

  const modelsAfter = await modelStoreFingerprint();
  assert.equal(modelsAfter, modelsBefore, "the model store is untouched");
  assert.ok(!stderr.includes(keyA.key) && !stderr.includes(keyB.key), "no key in engine output");
  assert.ok(!stderr.includes(SECRET), "no synthetic payload in engine output");
  phase("9-preservation", { stopped: stopped8, modelStoreUnchanged: true, keysAbsentFromStderr: true });
  evidence.verified = true;
} catch (error) {
  evidence.failure = String(error?.stack ?? error);
  evidence.stderrTail = stderr.slice(-8_000);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  await stop("shutdown").catch(() => undefined);
  evidence.finishedAt = new Date().toISOString();
  if (receiptPath) await writeFile(receiptPath, JSON.stringify(evidence, null, 2) + "\n");
  await rm(directory, { recursive: true, force: true });
  console.log(evidence.verified ? "ROW 1218 REAL-BINARY ACCEPTANCE: PASS" : `ROW 1218 REAL-BINARY ACCEPTANCE: FAIL\n${evidence.failure}`);
}
