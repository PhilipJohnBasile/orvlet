// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/engine-daemon.test.ts
// `orvlet engine up|status|ls|load|ps|unload|down` (specs/persistent-provider-hosts.md, "Engine daemon
// from the command line"). The daemon is this CLI's real entry started as `orvlet engine __keeper`
// (detached, like `up` does outside tests); the engine is a fake Node script speaking the engine's
// control protocol with realistic status and model shapes. Everything runs in a temporary home.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { parseEngineDaemonArgs, resolveDesktopDataRoot } from "../src/engine-daemon/command.js";
import { runEngineCommand } from "../src/engine-logs/command.js";
import { readEngineLastModel } from "@orvlet/shared/provider-host-last-model";
import { processIsAlive, providerHostFolderForHome, readProviderHostRecord } from "@orvlet/shared/provider-host-record";

const CLI_ENTRY = resolve(import.meta.dirname, "../src/main.ts");

const FAKE_ENGINE = `
const fs = require("node:fs");
const http = require("node:http");
const readline = require("node:readline");
let token = null;
let hello = null;
let model = null;
const GB = 1024 ** 3;
let models = [
  { id: "mlx-community/Qwen3-8B-4bit", name: "Qwen3-8B-4bit", source: "orvlet", format: "mlx", path: "/m/q", sizeBytes: Math.round(4.3 * GB), kind: "chat", readiness: "ready", contextTokens: 40960 },
  { id: "nomic-embed", name: "nomic-embed", source: "orvlet", format: "mlx", path: "/m/n", sizeBytes: Math.round(0.3 * GB), kind: "embedding", readiness: "ready" },
];
try {
  if (process.env.FAKE_ENGINE_MODELS_FILE && fs.existsSync(process.env.FAKE_ENGINE_MODELS_FILE)) {
    models = JSON.parse(fs.readFileSync(process.env.FAKE_ENGINE_MODELS_FILE, "utf8"));
  }
} catch {}
const status = () => ({
  state: model ? "ready" : "idle",
  model: model ? { id: model.id, name: model.name, format: "mlx", contextTokens: model.context, weightsBytes: Math.round(4.3 * GB), loadedAt: 1, loadSeconds: 2, supportsTools: true, kvBits: model.kvBits } : null,
  memory: { budgetBytes: 100 * GB, availableBytes: 80 * GB, reservedBytes: model ? 6 * GB : 0, mlxActiveBytes: 0, mlxCacheBytes: 0, mlxPeakBytes: 0, processFootprintBytes: 5 * GB, physicalBytes: 128 * GB },
  conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
  requestsServed: 3, requestsWaiting: 0, promptReuse: true, retainedPromptTokens: 0, lastReusedPromptTokens: 0, idleUnloadSeconds: 900,
});
const out = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "hello") {
    token = message.token;
    hello = message;
    fs.writeFileSync(process.env.FAKE_ENGINE_HELLO_FILE, JSON.stringify(message.options));
    const server = http.createServer((request, response) => {
      response.writeHead(request.headers.authorization === "Bearer " + token ? 200 : 401);
      response.end("{}");
    });
    server.listen(0, "127.0.0.1", () => out({ type: "ready", protocol: 1, pid: process.pid, port: server.address().port, version: "fake-3", capabilities: ["openai-chat"] }));
    return;
  }
  if (message.type !== "request") return;
  const reply = (result) => out({ type: "response", id: message.id, ok: true, result });
  if (message.method === "status") return reply(status());
  if (message.method === "listModels") return reply(models);
  if (message.method === "load") {
    const found = models.find((entry) => entry.id === message.params.model);
    if (!found) return out({ type: "response", id: message.id, ok: false, error: { code: "not_found", message: "No model named " + message.params.model + "." } });
    model = { id: found.id, name: found.name, context: message.params.contextTokens ?? 40960, kvBits: message.params.kvBits ?? null };
    return reply(status());
  }
  if (message.method === "unload") {
    model = null;
    return reply(status());
  }
  if (String(message.method).startsWith("startDownload")) {
    if (process.env.FAKE_ENGINE_DOWNLOAD_FILE) fs.writeFileSync(process.env.FAKE_ENGINE_DOWNLOAD_FILE, "called");
    return reply({ id: "download" });
  }
  out({ type: "response", id: message.id, ok: false, error: { code: "unknown", message: "unknown" } });
});
process.stdin.on("end", () => process.exit(0));
`;

function capture() {
  const stream = new PassThrough();
  let text = "";
  stream.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
  });
  return { stream, text: () => text };
}

async function setUp(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-engine-daemon-"));
  const engineScript = join(home, "fake-engine.cjs");
  await writeFile(engineScript, FAKE_ENGINE);
  const engine = join(home, "orvlet-engine");
  await writeFile(engine, `#!/bin/sh\nexec "${process.execPath}" "${engineScript}"\n`);
  await chmod(engine, 0o700);
  // The desktop settings the daemon reads for the engine options.
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await writeFile(join(home, ".orvlet", "v2", "setting.json"), JSON.stringify({ orvletEmbeddingModel: "nomic-embed", httpProxy: "http://proxy.test:3128" }));
  const helloFile = join(home, "hello.json");
  const modelsFile = join(home, "models.json");
  const downloadFile = join(home, "download-called");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    ORVLET_DESKTOP_HOME_DIR: home,
    ORVLET_ENGINE_EXECUTABLE: engine,
    FAKE_ENGINE_HELLO_FILE: helloFile,
    FAKE_ENGINE_MODELS_FILE: modelsFile,
    FAKE_ENGINE_DOWNLOAD_FILE: downloadFile,
  };
  delete env.ORVLET_DATA_BASE_DIR;
  delete env.ORVLET_DISABLE_ORVLET_ENGINE;
  const folder = providerHostFolderForHome(home);
  t.after(async () => {
    const record = await readProviderHostRecord(folder).catch(() => ({ kind: "none" as const }));
    if (record.kind === "record") {
      for (const pid of [record.record.keeperPid, record.record.enginePid]) {
        if (processIsAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Gone.
          }
        }
      }
    }
    await rm(home, { recursive: true, force: true });
  });
  const run = async (...argv: string[]) => {
    const stdout = capture();
    const stderr = capture();
    const code = await runEngineCommand({
      argv,
      stdout: stdout.stream,
      stderr: stderr.stream,
      env,
      keeperCommand: { file: process.execPath, args: ["--import", "tsx", CLI_ENTRY, "engine", "__keeper"] },
    });
    return { code, out: stdout.text(), err: stderr.text() };
  };
  return { home, folder, run, helloFile, modelsFile, downloadFile };
}

test("arguments: commands, bounded numbers and options that belong to one command", () => {
  assert.deepEqual(parseEngineDaemonArgs(["load", "m", "--context", "8192", "--kv-bits=8", "--json"]), {
    command: "load",
    json: true,
    refresh: false,
    model: "m",
    context: 8192,
    kvBits: 8,
  });
  assert.ok("error" in parseEngineDaemonArgs(["load"]));
  assert.ok("error" in parseEngineDaemonArgs(["up", "--idle-minutes", "0"]));
  assert.ok("error" in parseEngineDaemonArgs(["up", "--idle-minutes", "1441"]));
  assert.ok("error" in parseEngineDaemonArgs(["status", "--engine", "/x"]));
  assert.ok("error" in parseEngineDaemonArgs(["load", "m", "--kv-bits", "6"]));
  assert.ok("error" in parseEngineDaemonArgs(["unload", "--context", "4096"]));
  assert.equal(resolveDesktopDataRoot({}, "/h", { dataBaseDir: "/data" }), "/data/.orvlet");
  assert.equal(resolveDesktopDataRoot({ ORVLET_DATA_BASE_DIR: "/env" }, "/h", { dataBaseDir: "/data" }), "/env/.orvlet");
  assert.equal(resolveDesktopDataRoot({}, "/h", {}), "/h/.orvlet");
});

test("up, status, ls, load, ps, unload and down drive a detached engine daemon", async (t) => {
  const { home, folder, run, helloFile } = await setUp(t);

  const none = await run("status");
  assert.equal(none.code, 3);
  assert.match(none.err, /not running/u);

  const up = await run("up", "--idle-minutes", "15");
  assert.equal(up.code, 0, up.err);
  assert.match(up.out, /Started the Orvlet Engine daemon/u);
  assert.match(up.out, /version fake-3/u);
  assert.match(up.out, /stops after 15 idle minutes/u);
  const record = await readProviderHostRecord(folder);
  assert.ok(record.kind === "record");
  assert.equal(record.record.origin, "cli");
  assert.equal(record.record.idleMinutes, 15);
  assert.ok(processIsAlive(record.record.keeperPid) && processIsAlive(record.record.enginePid));
  // The engine got the desktop's options: data folders under the home, the settings' embedding model and proxy.
  const hello = JSON.parse(await readFile(helloFile, "utf8")) as Record<string, unknown>;
  assert.equal(hello.stateDirectory, join(home, ".orvlet", "engine"));
  assert.equal(hello.modelsDirectory, join(home, ".orvlet", "models"));
  assert.equal(hello.embeddingModel, "nomic-embed");
  assert.deepEqual(hello.network, { httpProxy: "http://proxy.test:3128" });
  // The engine token is never written to the record or printed.
  const recordText = await readFile(join(folder, "engine.json"), "utf8");
  assert.equal(/"token":"[0-9a-f]{64}"/u.test(recordText), true);

  const again = await run("up");
  assert.equal(again.code, 0);
  assert.match(again.out, /already running/u);

  const status = await run("status", "--json");
  assert.equal(status.code, 0, status.err);
  const statusJson = JSON.parse(status.out) as { running: boolean; info: { keeper: { origin: string; attached: boolean } }; status: { state: string } };
  assert.equal(statusJson.running, true);
  assert.equal(statusJson.info.keeper.origin, "cli");
  assert.equal(statusJson.info.keeper.attached, false);
  assert.equal(statusJson.status.state, "idle");

  const ls = await run("ls");
  assert.equal(ls.code, 0, ls.err);
  assert.match(ls.out, /mlx-community\/Qwen3-8B-4bit {2}\(MLX, 4\.3 GB, chat\)/u);

  const missing = await run("load", "nope");
  assert.equal(missing.code, 1);
  assert.match(missing.err, /No model named nope/u);

  const load = await run("load", "mlx-community/Qwen3-8B-4bit", "--context", "8192", "--kv-bits", "8");
  assert.equal(load.code, 0, load.err);
  assert.match(load.out, /Loaded: Qwen3-8B-4bit \(MLX, 4\.3 GB, context 8,192 tokens, 8-bit KV cache, tools\)/u);

  const ps = await run("ps");
  assert.match(ps.out, /Qwen3-8B-4bit/u);
  const listed = await run("ls");
  assert.match(listed.out, /^\* mlx-community\/Qwen3-8B-4bit/mu);
  const text = await run("status");
  assert.match(text.out, /State: ready\. Model: Qwen3-8B-4bit/u);
  assert.match(text.out, /Memory: engine 5\.0 GB, reserved 6\.0 GB, free 80\.0 GB of 128\.0 GB \(pressure normal\)/u);
  assert.equal(text.out.includes(record.record.token), false, "the attach token is never printed");

  const unload = await run("unload");
  assert.equal(unload.code, 0, unload.err);
  assert.match((await run("ps")).out, /No model loaded/u);

  const down = await run("down");
  assert.equal(down.code, 0, down.err);
  assert.match(down.out, /Stopped the Orvlet Engine daemon/u);
  assert.equal(processIsAlive(record.record.keeperPid), false);
  assert.equal(processIsAlive(record.record.enginePid), false);
  assert.equal((await readProviderHostRecord(folder)).kind, "none");
  assert.match((await run("down")).out, /not running/u);
});

test("an unattended up resumes the last picked model only while its files match the pinned revision", async (t) => {
  const { home, folder, run, modelsFile, downloadFile } = await setUp(t);
  const modelFolder = join(home, "library", "tiny");
  await mkdir(modelFolder, { recursive: true });
  const manifest = (sha: string) =>
    writeFile(join(modelFolder, ".orvlet-model.json"), JSON.stringify({ files: [{ path: "model.safetensors", size: 1, sha256: sha }] }));
  await manifest("a".repeat(64));
  const models = [
    { id: "local/tiny", name: "tiny", source: "orvlet", format: "mlx", path: modelFolder, sizeBytes: 1, kind: "chat", readiness: "ready", contextTokens: 4096 },
  ];
  await writeFile(modelsFile, JSON.stringify(models));

  assert.equal((await run("up")).code, 0);
  assert.equal((await run("load", "local/tiny")).code, 0);
  // The keeper records the pick just after it answers the load.
  let saved: Awaited<ReturnType<typeof readEngineLastModel>>;
  for (let attempt = 0; attempt < 100 && !saved; attempt += 1) {
    saved = await readEngineLastModel(folder);
    if (!saved) await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.ok(saved, "the keeper remembered the picked model");
  assert.equal(saved.modelId, "local/tiny");
  assert.equal(saved.path, modelFolder);
  assert.match(saved.revisionDigest ?? "", /^[0-9a-f]{64}$/u);
  assert.equal((await stat(join(folder, "last-model.json"))).mode & 0o077, 0, "the record is owner-only");
  assert.equal((await run("down")).code, 0);

  const resumed = await run("up");
  assert.equal(resumed.code, 0, resumed.err);
  assert.match(resumed.out, /Resuming local\/tiny \(picked /u);
  assert.match(resumed.out, /Serving on http:\/\/127\.0\.0\.1:\d+/u);
  assert.match(resumed.out, /State: ready\. Model: tiny/u);
  assert.equal((await run("status", "--json")).out.includes('"state":"ready"'), true);
  assert.equal((await stat(downloadFile).catch(() => undefined)) === undefined, true, "a resume starts no download");

  // Same id, different file revision: refuse to serve it, leave the daemon idle, download nothing.
  assert.equal((await run("down")).code, 0);
  await manifest("b".repeat(64));
  const changed = await run("up");
  assert.equal(changed.code, 0, changed.err);
  assert.match(changed.out, /changed since it was last picked/u);
  assert.match(changed.out, /pinned revision [0-9a-f]{12}, now [0-9a-f]{12}/u);
  assert.match(changed.out, /State: idle/u);
  assert.equal((await stat(downloadFile).catch(() => undefined)) === undefined, true, "a changed revision starts no download");

  // Gone from the Library: the daemon still starts, says so, and serves nothing.
  assert.equal((await run("down")).code, 0);
  await writeFile(modelsFile, "[]");
  const missing = await run("up");
  assert.equal(missing.code, 0, missing.err);
  assert.match(missing.out, /no longer in the Library/u);
  assert.match(missing.out, /nothing was downloaded/u);
  assert.match(missing.out, /State: idle/u);
  assert.equal((await run("down")).code, 0);
  assert.equal((await stat(downloadFile).catch(() => undefined)) === undefined, true, "a missing model starts no download");
});

test("up refuses without an engine executable and when the engine is turned off", async (t) => {
  const { home } = await setUp(t);
  const attempt = async (env: NodeJS.ProcessEnv) => {
    const stdout = capture();
    const stderr = capture();
    const code = await runEngineCommand({
      argv: ["up"],
      stdout: stdout.stream,
      stderr: stderr.stream,
      env: { HOME: home, ORVLET_DESKTOP_HOME_DIR: home, ...env },
      defaultEngineCandidates: ["/nonexistent/orvlet-engine"],
    });
    return { code, err: stderr.text() };
  };
  const missing = await attempt({});
  assert.equal(missing.code, 1);
  assert.match(missing.err, /No Orvlet Engine executable found[\s\S]*\/nonexistent\/orvlet-engine/u);
  const off = await attempt({ ORVLET_DISABLE_ORVLET_ENGINE: "1" });
  assert.equal(off.code, 1);
  assert.match(off.err, /turned off/u);
});
