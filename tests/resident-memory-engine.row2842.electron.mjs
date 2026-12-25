// Source Electron + retained read-only native Engine, one real bounded production task. No scripted inference.
import assert from "node:assert/strict";
import { orvletEngineOptionsSchema } from "../packages/shared/src/orvlet-engine.ts";
import { execFile } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { useModelId } from "../apps/orvlet-cli/packages/bootstrap/test/memory-rag-scenario.ts";
import { startRecordingRelay, waitForQuiet } from "../apps/orvlet-cli/packages/bootstrap/test/memory-rag-relay.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { launchDesktop } from "./fixtures/desktop-session.mjs";
const run = promisify(execFile);
const output = process.env.ORVLET_TEST_OUT_DIR || `/tmp/orvlet-row2842-${process.pid}`;
await mkdir(output, { recursive: true });

function role(command) {
  if (command.trim().startsWith("orvlet-cli")) return "agent-cli";
  if (command.trim().startsWith("orvlet-host")) return "local-host";
  if (/node-repl-mcp/u.test(command)) return "node-repl-mcp";
  if (/foundation-models/u.test(command)) return "foundation-models";
  if (command.trim().startsWith("Orvlet ")) return "main";
  if (/--type=renderer/u.test(command)) return "renderer";
  if (/--type=gpu-process/u.test(command)) return "gpu";
  if (/--type=utility/u.test(command)) return /network/u.test(command) ? "utility-network" : "utility";
  if (/orvlet-engine/u.test(command)) return "engine";
  if (/orvlet\.cjs|\bagent\b/u.test(command) && !/Electron Helper|\.app\/Contents\/Frameworks/u.test(command)) return "agent";
  if (/Electron Helper|Helper \(/u.test(command)) return "helper-other";
  if (/\.app\/Contents\/MacOS\/|Electron$/u.test(command)) return "main";
  return "other";
}

async function sampleTree(rootPid, rootRole = "main") {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,rss=,comm=,command="], { maxBuffer: 64 << 20 });
  const rows = stdout.split("\n").filter(Boolean).map((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s{2,}|^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/u.exec(line);
    const m2 = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/u.exec(line);
    return m2 ? { pid: Number(m2[1]), ppid: Number(m2[2]), rssKiB: Number(m2[3]), comm: m2[4], command: m2[5] || m2[4] } : (match ? null : null);
  }).filter(Boolean);
  const inTree = new Map([[rootPid, rows.find((row) => row.pid === rootPid)]]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of rows) if (!inTree.has(row.pid) && inTree.has(row.ppid)) { inTree.set(row.pid, row); grew = true; }
  }
  const processes = [];
  for (const row of inTree.values()) {
    if (!row) continue;
    let footprintMiB = null;
    try {
      const { stdout: text } = await run("footprint", ["-p", String(row.pid), "--noCategories"], { timeout: 15_000 });
      const match = /Footprint:\s+([\d.]+)\s+(KB|MB|GB)/iu.exec(text);
      if (match) footprintMiB = Number(match[1]) * ({ KB: 1 / 1024, MB: 1, GB: 1024 }[match[2].toUpperCase()]);
    } catch { /* the process may have ended */ }
    processes.push({ pid: row.pid, ppid: row.ppid, comm: row.comm.split("/").slice(-1)[0], role: row.pid === rootPid ? rootRole : row.comm.endsWith("/sh") || row.comm === "sh" ? "watchdog" : role(row.command), rssMiB: Math.round(row.rssKiB / 1024 * 10) / 10, footprintMiB: footprintMiB === null ? null : Math.round(footprintMiB * 10) / 10, command: row.command.slice(0, 160) });
  }
  const byRole = {};
  for (const entry of processes) {
    const slot = (byRole[entry.role] ??= { count: 0, rssMiB: 0, footprintMiB: 0 });
    slot.count += 1;
    slot.rssMiB = Math.round((slot.rssMiB + entry.rssMiB) * 10) / 10;
    slot.footprintMiB = Math.round((slot.footprintMiB + (entry.footprintMiB ?? 0)) * 10) / 10;
  }
  const total = (key) => Math.round(processes.reduce((sum, entry) => sum + (entry[key] ?? 0), 0) * 10) / 10;
  return { processes, byRole, totalRssMiB: total("rssMiB"), totalFootprintMiB: total("footprintMiB") };
}

const modelPath =
  process.env.ORVLET_ROW2842_MODEL ||
  (process.env.ORVLET_LOCAL_MODELS_DIR ? join(process.env.ORVLET_LOCAL_MODELS_DIR, "mlx-community--Qwen3-0.6B-4bit") : "");
const binary = "/Applications/Orvlet.app/Contents/Resources/orvlet-engine/orvlet-engine";
const state = await mkdtemp(join(tmpdir(), "orvlet-row2842-engine-"));
const report = { row: 2842, startedAt: new Date().toISOString(), modelId: modelPath, binary, state, source: "source Electron; production provider and native supervisor via existing loopback recording-relay fixture; fixture-owned external Engine", samples: {}, requests: [], errors: [] };
let engine, relay, desktop, identityProxy;
const token = randomBytes(32).toString("hex");
async function pinFile(path) {
  const before = await stat(path);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { path, size: before.size, mtimeMs: before.mtimeMs, ino: before.ino, sha256: hash.digest("hex") };
}
async function modelPins() {
  const pins = [];
  for (const name of (await readdir(modelPath)).sort()) {
    const path = join(modelPath, name);
    if ((await stat(path)).isFile()) pins.push(await pinFile(path));
  }
  return pins;
}
async function sample(label) {
  const startedAt = new Date().toISOString();
  const app = desktop ? await sampleTree(desktop.app.process().pid) : null;
  const native = await sampleTree(engine.pid, "engine");
  const status = await engine.request("status");
  report.samples[label] = { startedAt, completedAt: new Date().toISOString(), app, engine: native, status };
  await writeFile(join(output, "memory.json"), JSON.stringify(report, null, 2));
  console.log(label, JSON.stringify({ app: app?.byRole, engine: native.byRole }));
}
try {
  report.modelPinsBefore = await modelPins();
  report.enginePin = await pinFile(binary);
  report.runtimeIdentity = JSON.parse(await readFile(join(binary, "../RUNTIME-IDENTITY.json"), "utf8"));
  const sandboxLauncher = join(state, "read-only-engine.sh");
  const sandboxPolicy = `(version 1)(allow default)(deny file-write* (subpath ${JSON.stringify(modelPath)}))`;
  await writeFile(sandboxLauncher, `#!/bin/sh\nexec /usr/bin/sandbox-exec -p '${sandboxPolicy}' env HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 "${binary}"\n`, { mode: 0o700 });
  report.sandbox = { policy: sandboxPolicy, launcher: sandboxLauncher, scope: "Engine child only; ps/footprint sampler stays outside because macOS refuses setuid ps in a sandbox" };
  engine = await startOrvletEngineProcess({ executablePath: sandboxLauncher, token,
    env: { PATH: process.env.PATH, HOME: state, USERPROFILE: state, TMPDIR: state, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
    engineOptions: { home: state, stateDirectory: state, libraryFolders: [{ id: "row2842", path: modelPath }], promptReuse: true, idleUnloadSeconds: 120 },
    logger: { info(message) { (report.engineLogs ??= []).push(message); }, warn(message) { (report.engineLogs ??= []).push(message); } }, startTimeoutMs: 60_000 });
  report.engineIdentity = { pid: engine.pid, port: engine.port, version: engine.version, capabilities: engine.capabilities };
  await sample("engineUnloadedIdle");
  const catalog = await engine.request("listModels", { refresh: true });
  const exactPath = await realpath(modelPath);
  const matches = [];
  for (const candidate of catalog) if (await realpath(candidate.path).catch(() => null) === exactPath) matches.push(candidate);
  assert.equal(matches.length, 1, "one Engine catalog entry must resolve to the exact authorized checkpoint");
  const catalogModel = matches[0];
  report.catalogModel = catalogModel;
  report.identityMapping = { providerModelId: modelPath, engineModelId: catalogModel.id, exactCanonicalPath: exactPath };
  report.load = await engine.request("load", { model: catalogModel.id, contextTokens: 32768 }, { timeoutMs: 120_000 });
  await sample("engineLoadedIdle");
  // Existing local-engine fixture pattern: map a profile identity to the Engine's explicit catalog relationship.
  // Here the public identity is the exact absolute checkpoint path, never a guessed repository/model name.
  report.forwarded = [];
  identityProxy = createServer(async (incoming, outgoing) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    let body = raw;
    let record;
    if (raw.length) {
      const parsed = JSON.parse(raw.toString());
      assert.equal(parsed.model, modelPath);
      parsed.model = catalogModel.id;
      parsed.max_tokens = Math.min(parsed.max_tokens ?? 128, 128);
      parsed.chat_template_kwargs = { ...parsed.chat_template_kwargs, enable_thinking: false };
      body = Buffer.from(JSON.stringify(parsed));
      record = { startedAt: Date.now(), providerModelId: modelPath, engineModelId: parsed.model, maxTokens: parsed.max_tokens, path: incoming.url, bodySha256: createHash("sha256").update(body).digest("hex") };
      report.forwarded.push(record);
    }
    const forward = httpRequest({ host: "127.0.0.1", port: engine.port, path: incoming.url, method: incoming.method,
      headers: { ...incoming.headers, host: `127.0.0.1:${engine.port}`, authorization: `Bearer ${token}`, "content-length": String(body.length) } }, (response) => {
      if (record) { record.status = response.statusCode; record.requestId = response.headers["x-request-id"] ?? null; }
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.on("data", (chunk) => {
        if (record && !record.responseId) record.responseId = /"id"\s*:\s*"([^"\n]+)"/u.exec(chunk.toString())?.[1];
      });
      response.on("end", () => { if (record) record.endedAt = Date.now(); });
      response.pipe(outgoing);
    });
    forward.on("error", (error) => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end(String(error)); });
    outgoing.on("close", () => { if (!outgoing.writableFinished) forward.destroy(); });
    forward.end(body);
  });
  await new Promise((resolve) => identityProxy.listen(0, "127.0.0.1", resolve));
  relay = await startRecordingRelay(new URL(`http://127.0.0.1:${identityProxy.address().port}/v1`));
  const fixture = await createAcpHome(relay.port, undefined, { modelProperties: { promptProfile: "compact", contextWindow: 32768 },
    modelOptionSpecs: { maxOutputTokens: { max: 128, map: '{"max_tokens": 128}' }, reasoningLevel: { values: ["off"], map: '{"chat_template_kwargs": {"enable_thinking": false}}' } } });
  await useModelId(fixture, modelPath);
  // This is the same library grant as the native fixture; it never imports or copies a model.
  desktop = await launchDesktop({ modelPort: relay.port, name: "row2842-real-engine", reuseFixture: fixture, launchTimeoutMs: 120_000, watchdogMs: 360_000,
    beforeLaunch: async () => writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({ chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
      orvletEngineKeepRunning: false, orvletModelLibraryFolders: [{ id: "row2842", path: modelPath }],
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }], recentProjects: [fixture.workspace] })),
    extraEnv: { ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1", ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" } });
  await sample("appIdle");
  // Functional Electron check for encrypted response views; no additional reduction measurement.
  const tiny = new TextEncoder().encode("encrypted memory response");
  const tinyHash = createHash("sha256").update(tiny).digest("hex");
  const versionHash = createHash("sha256").update(JSON.stringify({ v: 1, entry: "index.html", files: [{ path: "index.html", sha256: tinyHash, size: tiny.length }] })).digest("hex");
  const mounted = await desktop.page.evaluate(({ versionHash }) => window.orvlet.artifacts.mount({ scopeKey: "row2842-encrypted", versionHash, entry: "index.html", memoryOnly: true,
    files: [{ path: "index.html", data: new TextEncoder().encode("encrypted memory response") }] }), { versionHash });
  report.encryptedResponse = await desktop.app.evaluate(async ({ session }, url) => {
    const partition = session.fromPartition("persist:orvlet-artifacts");
    const first = await partition.fetch(url);
    await first.body.cancel();
    return [await (await partition.fetch(url)).text(), await (await partition.fetch(url)).text()];
  }, mounted.url);
  assert.deepEqual(report.encryptedResponse, ["encrypted memory response", "encrypted memory response"], "real Electron consumption/cancellation never detaches the encrypted mount");

  // Startup can exceed the model's idle lease; the actual request uses the exact path as its model ID.
  let sampling = true;
  report.engineRssDuringTask = [];
  const monitor = (async () => {
    while (sampling) {
      const { stdout } = await run("ps", ["-p", String(engine.pid), "-o", "rss="]);
      report.engineRssDuringTask.push({ at: Date.now(), rssMiB: Number(stdout.trim()) / 1024 });
      await delay(100);
    }
  })();
  let activeSample;
  const off = engine.onActivity((activity) => {
    report.activities ??= [];
    report.activities.push(activity);
    if (activity.generating && !activeSample) activeSample = sample("realTaskActive");
  });
  try {
    await desktop.page.getByTestId("v4-composer-input").fill("For this memory measurement, explain why an artifact HEAD response should not read the payload. Answer in one short sentence. Do not call tools.");
    await desktop.page.getByTestId("v4-composer-send").click();
    const deadline = Date.now() + 120_000;
    while (!relay.exchanges.some((exchange) => exchange.kind === "main" && exchange.endedAt) && Date.now() < deadline) await delay(100);
    assert.ok(await waitForQuiet(relay, 2000, 30_000), "provider became quiet");
    report.requests = relay.exchanges;
    assert.ok(relay.exchanges.some((exchange) => exchange.kind === "main" && exchange.status === 200 && exchange.responseText.trim()), "native model answered the actual app task");
    await activeSample;
    await sample("afterTask");
    report.monitor = await engine.request("monitor", { logLimit: 50 });
    report.answer = await desktop.page.getByTestId("v4-timeline").innerText();
  } finally { off(); sampling = false; await monitor; }
  report.idleConfigure = await engine.request("configure", { options: orvletEngineOptionsSchema.parse({ home: state, stateDirectory: state, libraryFolders: [{ id: "row2842", path: modelPath }], promptReuse: true, idleUnloadSeconds: 20 }) });
  await delay(80_000);
  await sample("idleAfter80s");
  report.modelPinsAfter = await modelPins();
  assert.deepEqual(report.modelPinsAfter, report.modelPinsBefore, "checkpoint files unchanged");
} catch (error) { report.errors.push(error.stack || String(error)); }
finally {
  if (relay) report.requests = relay.exchanges;
  if (desktop) await desktop.close();
  if (relay) await relay.close();
  if (identityProxy) { identityProxy.closeAllConnections(); await new Promise((resolve) => identityProxy.close(resolve)); }
  if (engine) await engine.stop();
  if (!report.modelPinsAfter) report.modelPinsAfter = await modelPins().catch((error) => ({ error: String(error) }));
  report.completedAt = new Date().toISOString();
  await writeFile(join(output, "memory.json"), JSON.stringify(report, null, 2));
  if (report.errors.length) { console.error(report.errors.join("\n")); process.exitCode = 1; }
}
