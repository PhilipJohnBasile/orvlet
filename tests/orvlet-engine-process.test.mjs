// Orvlet Engine supervision with owned subprocess fixtures (specs/orvlet-engine.md, "Verification").
// The fixtures speak the engine's control protocol; no model, Metal or network is involved.
//
// Run with tsx: `pnpm exec tsx --test tests/orvlet-engine-process.test.mjs`. Plain `node --test`
// cannot load it, because Main's sources follow the repository convention of importing sibling
// TypeScript modules with `.js` specifiers (`./orvletEngineProcess.js`), which only tsx and the
// bundler map to `.ts`. The root-tests gate in scripts/validate-integration.sh runs it with tsx.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { answerOrvletEngineRequest, createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";

const TOKEN = "ab".repeat(32);
const OPTIONS = { idleUnloadSeconds: 0, promptReuse: true };

const STATUS = {
  state: "idle", model: null, memory: { budgetBytes: 1, availableBytes: 1, reservedBytes: 0, mlxActiveBytes: 0,
    mlxCacheBytes: 0, mlxPeakBytes: 0, physicalBytes: 1 }, conditions: { memoryPressure: 0, thermalState: 0,
    lowPowerMode: false }, requestsServed: 0, requestsWaiting: 0, promptReuse: true, retainedPromptTokens: 0,
  lastReusedPromptTokens: 0, idleUnloadSeconds: 0,
};

/**
 * A fake engine. `behavior` is spliced into its module: `ready()` announces readiness, `onRequest`
 * answers control requests, `onEnd` runs at end of input (default: exit 0).
 */
async function fakeEngine(t, behavior) {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-engine-process-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "fake-engine.mjs");
  const record = join(directory, "record.json");
  await writeFile(path, `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const status = ${JSON.stringify(STATUS)};
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const ready = (port = 40000 + (process.pid % 20000), pid = process.pid) =>
  send({ type: "ready", protocol: 1, pid, port, version: "0.0.0-test", capabilities: ["openai-chat"] });
let onRequest = (request) => send({ type: "response", id: request.id, ok: true, result: status });
let onEnd = () => process.exit(0);
let hello;
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (!hello) {
    hello = message;
    writeFileSync(${JSON.stringify(record)}, JSON.stringify({ pid: process.pid, hello, argv: process.argv, env: process.env }));
    onHello();
    return;
  }
  onRequest(message);
});
lines.on("close", () => onEnd());
let onHello = () => ready();
${behavior}
`);
  await chmod(path, 0o755);
  const readRecord = async () => {
    for (let attempt = 0; attempt < 300; attempt++) {
      try { return JSON.parse(await readFile(record, "utf8")); }
      catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error; }
      await delay(10);
    }
    throw new Error("the fake engine never received hello");
  };
  return { path, readRecord };
}

function logger() {
  const lines = [];
  return { lines, info: (message) => lines.push(message), warn: (message) => lines.push(message) };
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitForExit(pid, ms) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (!isAlive(pid)) return Date.now() - started;
    await delay(25);
  }
  return null;
}

test("hello carries the token on stdin, readiness is the child's own, and requests are answered", async (t) => {
  const engine = await fakeEngine(t, "");
  const handle = await startOrvletEngineProcess({
    executablePath: engine.path, token: TOKEN, engineOptions: OPTIONS, logger: logger(), startTimeoutMs: 5_000,
  });
  t.after(() => handle.stop());
  const record = await engine.readRecord();
  assert.equal(record.hello.type, "hello");
  assert.equal(record.hello.protocol, 1);
  assert.equal(record.hello.token, TOKEN);
  assert.deepEqual(record.hello.options, OPTIONS);
  assert.ok(!record.argv.some((argument) => argument.includes(TOKEN)), "the token is not in argv");
  assert.ok(!Object.values(record.env).some((value) => String(value).includes(TOKEN)), "the token is not in the environment");
  assert.equal(handle.pid, record.pid);
  const status = await handle.request("status");
  assert.equal(status.state, "idle");
  await handle.stop();
  assert.equal(isAlive(record.pid), false);
});

test("tracked requests expose the control id and remain pending until their response arrives", async (t) => {
  const engine = await fakeEngine(t, `onRequest = (request) => {
    if (request.method === "configure") setTimeout(() => send({
      type: "response", id: request.id, ok: true,
      result: { configureRequestId: request.id, state: "completed", mutationApplied: true },
    }), 80);
  };`);
  const handle = await startOrvletEngineProcess({
    executablePath: engine.path, token: TOKEN, engineOptions: OPTIONS, logger: logger(), startTimeoutMs: 5_000,
  });
  t.after(() => handle.stop());
  assert.ok(handle.requestTracked, "the process exposes tracked requests for safe configure cancellation");
  const tracked = handle.requestTracked("configure", { options: OPTIONS });
  assert.match(tracked.id, /^\d+$/u);
  assert.deepEqual(await tracked.response, {
    configureRequestId: tracked.id,
    state: "completed",
    mutationApplied: true,
  });
  await handle.stop();
});

test("the Swift helper can report its serving profile and MLX precision on readiness", async (t) => {
  for (const [servingProfile, mlxEnableTF32] of [["exact", "0"], ["fast", "1"], ["exact", "unset"]]) {
    const engine = await fakeEngine(t, `onHello = () => send({ type: "ready", protocol: 1, pid: process.pid, port: 41000,
      version: "0.1.0", capabilities: ["gguf", "mlx"], servingProfile: "${servingProfile}", mlxEnableTF32: "${mlxEnableTF32}" });`);
    const handle = await startOrvletEngineProcess({
      executablePath: engine.path, token: TOKEN, engineOptions: OPTIONS, logger: logger(), startTimeoutMs: 2_000,
    });
    try {
      assert.equal(handle.pid, (await engine.readRecord()).pid);
      assert.deepEqual(handle.capabilities, ["gguf", "mlx"]);
      assert.equal((await handle.request("status")).state, "idle");
    } finally {
      await handle.stop();
    }
  }
});

test("an invalid ready frame fails at the protocol boundary without echoing its fields", async (t) => {
  for (const extra of [{ servingProfile: "other" }, { mlxEnableTF32: "1".repeat(80) }, { stray: TOKEN }, { protocol: 2 }]) {
    const engine = await fakeEngine(t, `onHello = () => send({ type: "ready", protocol: 1, pid: process.pid,
      port: 41000, version: "0.1.0", capabilities: [], ...${JSON.stringify(extra)} });`);
    const log = logger();
    await assert.rejects(startOrvletEngineProcess({
      executablePath: engine.path, token: TOKEN, engineOptions: OPTIONS, logger: log, startTimeoutMs: 1_500,
    }), (e) => {
      assert.match(e.message, /invalid readiness message/u);
      assert.doesNotMatch(e.message, new RegExp(TOKEN, "u"));
      return true;
    });
    assert.equal(isAlive((await engine.readRecord()).pid), false);
    assert.doesNotMatch(log.lines.join("\n"), new RegExp(TOKEN, "u"));
  }
});

test("a readiness line split across chunks is recognized", async (t) => {
  const engine = await fakeEngine(t, `onHello = () => {
    const line = JSON.stringify({ type: "ready", protocol: 1, pid: process.pid, port: 41234, version: "x", capabilities: [] });
    process.stdout.write(line.slice(0, 10)); setTimeout(() => process.stdout.write(line.slice(10) + "\\n"), 30);
  };`);
  const handle = await startOrvletEngineProcess({
    executablePath: engine.path, token: TOKEN, engineOptions: OPTIONS, logger: logger(), startTimeoutMs: 5_000,
  });
  assert.equal(handle.port, 41234);
  await handle.stop();
});

test("an engine that never becomes ready is stopped and reported", async (t) => {
  const engine = await fakeEngine(t, `onHello = () => {};`);
  await assert.rejects(
    startOrvletEngineProcess({ executablePath: engine.path, token: TOKEN, engineOptions: OPTIONS, logger: logger(), startTimeoutMs: 300 }),
    /did not report readiness/u,
  );
  const record = await engine.readRecord();
  assert.equal(await waitForExit(record.pid, 3_000) !== null, true);
});

test("an early exit and a missing executable are start errors", async (t) => {
  const engine = await fakeEngine(t, `onHello = () => process.exit(3);`);
  await assert.rejects(
    startOrvletEngineProcess({ executablePath: engine.path, token: TOKEN, engineOptions: OPTIONS, logger: logger(), startTimeoutMs: 5_000 }),
    /exited before it was ready \(exit code 3\)/u,
  );
  await assert.rejects(
    startOrvletEngineProcess({ executablePath: "/nonexistent/orvlet-engine", token: TOKEN, engineOptions: OPTIONS, logger: logger(), startTimeoutMs: 5_000 }),
    /could not be executed|exited before it was ready/u,
  );
});

test("readiness from another process id is refused", async (t) => {
  const engine = await fakeEngine(t, `onHello = () => ready(41000, 1);`);
  await assert.rejects(
    startOrvletEngineProcess({ executablePath: engine.path, token: TOKEN, engineOptions: OPTIONS, logger: logger(), startTimeoutMs: 5_000 }),
    /not the one Orvlet started/u,
  );
});

test("stop escalates to SIGKILL for an engine that ignores end of input and SIGTERM", async (t) => {
  const engine = await fakeEngine(t, `onEnd = () => {}; process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`);
  const handle = await startOrvletEngineProcess({
    executablePath: engine.path, token: TOKEN, engineOptions: OPTIONS, logger: logger(), startTimeoutMs: 5_000,
    termDelayMs: 100, killDelayMs: 100, stopTimeoutMs: 3_000,
  });
  const record = await engine.readRecord();
  await handle.stop();
  assert.equal(isAlive(record.pid), false);
});

test("an error response and an unanswered request are reported", async (t) => {
  const engine = await fakeEngine(t, `onRequest = (request) => {
    if (request.method === "load") send({ type: "response", id: request.id, ok: false, error: { code: "resource_pressure", message: "Too large." } });
  };`);
  const handle = await startOrvletEngineProcess({
    executablePath: engine.path, token: TOKEN, engineOptions: OPTIONS, logger: logger(), startTimeoutMs: 5_000,
  });
  t.after(() => handle.stop());
  await assert.rejects(handle.request("load", { model: "m" }), /Too large\./u);
  await assert.rejects(handle.request("status", undefined, { timeoutMs: 100 }), /did not answer status in time/u);
});

test("the supervisor restarts on the next use with a new token and holds after repeated crashes", async (t) => {
  const engine = await fakeEngine(t, `onRequest = (request) => {
    if (request.method === "listModels") process.exit(9);
    send({ type: "response", id: request.id, ok: true, result: status });
  };`);
  const log = logger();
  const tokens = [];
  const supervisor = createOrvletEngineSupervisor({
    executablePath: engine.path, env: {}, logger: log, engineOptions: () => OPTIONS, startTimeoutMs: 5_000,
    startProcess: (options) => { tokens.push(options.token); return startOrvletEngineProcess(options); },
  });
  t.after(() => supervisor.dispose());
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    await assert.rejects(supervisor.endpoint(), /Apple silicon/u);
    return;
  }
  assert.equal(supervisor.state().process, "stopped", "nothing starts before it is needed");
  const first = await supervisor.endpoint();
  assert.match(first.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/u);
  assert.equal(first.generation, 1);
  assert.match(first.token, /^[0-9a-f]{64}$/u);
  for (let crash = 1; crash <= 3; crash++) {
    const entry = await supervisor.endpoint();
    const running = supervisor.state();
    await answerOrvletEngineRequest(supervisor, { type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "state" });
    // The fake engine exits instead of answering listModels.
    await assert.rejects(supervisor.listModels(), /stopped before it answered/u);
    for (let attempt = 0; attempt < 100 && supervisor.state().process === "running"; attempt++) await delay(20);
    assert.equal(supervisor.state().process, "failed", `crash ${crash} is reported`);
    assert.match(supervisor.state().detail ?? "", /stopped unexpectedly \(exit code 9\)/u);
    assert.equal(running.generation, entry.generation);
  }
  await assert.rejects(supervisor.endpoint(), /stopped unexpectedly several times/u);
  const restarted = await supervisor.start();
  assert.equal(restarted.process, "running");
  const next = await supervisor.endpoint();
  assert.equal(next.generation, 4, "three crashed generations, then the one the user started");
  assert.equal(new Set(tokens).size, tokens.length, "every engine process gets its own token");
  await supervisor.stop();
  assert.equal(supervisor.state().process, "stopped");
});

test("an engine that fails at startup is started at most three times, then held until Start", async (t) => {
  const engine = await fakeEngine(t, `onHello = () => process.exit(3);`);
  let starts = 0;
  const supervisor = createOrvletEngineSupervisor({
    executablePath: engine.path, env: {}, logger: logger(), engineOptions: () => OPTIONS, startTimeoutMs: 5_000,
    startProcess: (options) => { starts++; return startOrvletEngineProcess(options); },
  });
  t.after(() => supervisor.dispose());
  if (process.platform !== "darwin" || process.arch !== "arm64") return;
  // A caller that asks again as soon as a request fails, like the Model library's 1-second
  // downloads poll. Before start failures counted, every request started a new engine.
  const outcomes = [];
  for (let request = 0; request < 12; request++) {
    try {
      await supervisor.endpoint();
      outcomes.push("started");
    } catch (error) {
      outcomes.push(/several times/u.test(error.message) ? "held" : "failed");
    }
  }
  assert.equal(starts, 3, outcomes.join(","));
  assert.deepEqual(outcomes, ["failed", "failed", "failed", ...Array(9).fill("held")]);
  // Start clears the hold for one attempt; when that fails too, the engine is held again at once.
  await assert.rejects(supervisor.start(), /exited before it was ready/u);
  assert.equal(starts, 4);
  await assert.rejects(supervisor.endpoint(), /several times/u);
  assert.equal(starts, 4);
});

test("the supervisor reports a build without an engine as unavailable", async () => {
  const supervisor = createOrvletEngineSupervisor({
    executablePath: "/nonexistent/orvlet-engine", env: {}, logger: logger(), engineOptions: () => OPTIONS,
  });
  await assert.rejects(supervisor.endpoint(), /does not include the Orvlet Engine|Apple silicon/u);
  assert.equal(supervisor.state().process, "unavailable");
  const disabled = createOrvletEngineSupervisor({
    executablePath: process.execPath, env: { ORVLET_DISABLE_ORVLET_ENGINE: "1" }, logger: logger(), engineOptions: () => OPTIONS,
  });
  await assert.rejects(disabled.endpoint(), /turned off|Apple silicon/u);
});

test("killing the owner with SIGKILL leaves no engine behind", { skip: process.platform === "win32" }, async (t) => {
  const engine = await fakeEngine(t, `onEnd = () => setTimeout(() => process.exit(0), 200);`);
  // Reuse the test runner's TypeScript loader: the owner imports .ts sources with .js specifiers.
  const owner = spawn(process.execPath, [...process.execArgv, "--input-type=module", "-e", `
    const { startOrvletEngineProcess } = await import(${JSON.stringify(new URL("../packages/desktop/src/main/orvletEngineProcess.ts", import.meta.url).href)});
    const handle = await startOrvletEngineProcess({ executablePath: ${JSON.stringify(engine.path)}, token: ${JSON.stringify(TOKEN)},
      engineOptions: ${JSON.stringify(OPTIONS)}, logger: { info() {}, warn() {} } });
    process.stdout.write(String(handle.pid) + "\\n");
    setInterval(() => {}, 1000);
  `], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { try { owner.kill("SIGKILL"); } catch {} });
  const pid = await new Promise((resolve, reject) => {
    owner.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim())));
    owner.once("exit", () => reject(new Error("the owner exited before the engine started")));
  });
  assert.ok(isAlive(pid));
  owner.kill("SIGKILL");
  const elapsed = await waitForExit(pid, 3_000);
  assert.notEqual(elapsed, null, "the engine must be gone within 3 s of its owner's SIGKILL");
});

test("Model library requests carry their parameters and downloads events reach Main's engine state", async (t) => {
  const download = {
    id: "d1", repository: "owner/tiny", revision: "a".repeat(40), format: "mlx", displayName: "owner/tiny",
    license: { id: "mit", category: "permissive", requiresAcceptance: false, summary: "MIT is a permissive open license." },
    files: [], totalBytes: 100, stagingPath: "/tmp/s", destinationPath: "/tmp/d", phase: "downloading",
    receivedBytes: 40, reusedBytes: 0, createdAt: 1, updatedAt: 2,
  };
  const engine = await fakeEngine(t, `onRequest = (request) => {
    if (request.method === "searchModels") {
      send({ type: "response", id: request.id, ok: true, result: [{ id: "owner/" + request.params.query, author: "owner",
        format: request.params.format, downloads: 1, likes: 0, gated: "false", tags: [],
        license: { id: null, category: "unknown", requiresAcceptance: true, summary: "none" } }] });
      return;
    }
    if (request.method === "startDownload") {
      send({ type: "event", event: "downloads", downloads: [${JSON.stringify(download)}] });
      send({ type: "response", id: request.id, ok: true, result: ${JSON.stringify(download)} });
      return;
    }
    if (request.method === "deleteModel") {
      send({ type: "response", id: request.id, ok: false, error: { code: "not_deletable", message: "Orvlet deletes only models in its own models folder." } });
      return;
    }
    send({ type: "response", id: request.id, ok: true, result: status });
  };`);
  const supervisor = createOrvletEngineSupervisor({
    executablePath: engine.path, env: {}, logger: logger(), engineOptions: async () => OPTIONS, startTimeoutMs: 5_000,
  });
  t.after(() => supervisor.dispose());
  if (process.platform !== "darwin" || process.arch !== "arm64") return;
  const request = (extra) => answerOrvletEngineRequest(supervisor, { type: "orvlet-engine-request", requestId: crypto.randomUUID(), ...extra });
  const search = await request({ operation: "searchModels", query: "tiny", format: "gguf" });
  assert.equal(search.ok, true);
  assert.equal(search.searchResults[0].id, "owner/tiny");
  assert.equal(search.searchResults[0].format, "gguf");
  const missing = await request({ operation: "searchModels", query: "tiny" });
  assert.equal(missing.ok, false, "a search needs a format");
  const started = await request({ operation: "startDownload", repository: "owner/tiny", format: "mlx" });
  assert.equal(started.ok, true);
  assert.equal(started.download.receivedBytes, 40);
  for (let attempt = 0; attempt < 100 && !supervisor.state().downloads; attempt++) await delay(10);
  assert.equal(supervisor.state().downloads?.[0]?.id, "d1", "the downloads event is kept in Main's state");
  const refused = await request({ operation: "deleteModel", model: "lmstudio/a/b" });
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /own models folder/u);
  await supervisor.stop();
});
