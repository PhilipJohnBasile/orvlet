import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { orvletEngineOptionsSchema } from "../packages/shared/src/orvlet-engine.ts";

const output = process.env.ORVLET_TEST_OUT_DIR || `/tmp/orvlet-native-idle-${process.pid}`;
const modelPath =
  process.env.ORVLET_ROW2842_MODEL ||
  (process.env.ORVLET_LOCAL_MODELS_DIR ? join(process.env.ORVLET_LOCAL_MODELS_DIR, "mlx-community--Qwen3-0.6B-4bit") : "");
const binary = "/Applications/Orvlet.app/Contents/Resources/orvlet-engine/orvlet-engine";
const run = promisify(execFile);
await mkdir(output, { recursive: true });
const state = await mkdtemp(join(tmpdir(), "orvlet-native-idle-"));
const token = randomBytes(32).toString("hex");
const report = { startedAt: new Date().toISOString(), scope: "native post-inference idle only", samples: {}, errors: [] };
let engine;
async function pin(path) {
  const metadata = await stat(path); const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { path, ino: metadata.ino, size: metadata.size, mtimeMs: metadata.mtimeMs, sha256: hash.digest("hex") };
}
async function modelPins() {
  const rows = [];
  for (const name of (await readdir(modelPath)).sort()) {
    const path = join(modelPath, name);
    if ((await stat(path)).isFile()) rows.push(await pin(path));
  }
  return rows;
}
async function sample(label) {
  const { stdout } = await run("ps", ["-p", String(engine.pid), "-o", "rss="]);
  let footprintMiB = null;
  try {
    const result = await run("footprint", ["-p", String(engine.pid), "--noCategories"], { timeout: 15_000 });
    const match = /Footprint:\s+([\d.]+)\s+(KB|MB|GB)/iu.exec(result.stdout);
    if (match) footprintMiB = Number(match[1]) * ({ KB: 1 / 1024, MB: 1, GB: 1024 }[match[2].toUpperCase()]);
  } catch { /* RSS remains recorded when footprint is unavailable. */ }
  const status = await engine.request("status");
  report.samples[label] = { at: Date.now(), pid: engine.pid, rssMiB: Number(stdout.trim()) / 1024, footprintMiB, status };
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  return status;
}
try {
  report.modelBefore = await modelPins(); report.binaryBefore = await pin(binary);
  const launcher = join(state, "read-only-engine.sh");
  await writeFile(launcher, `#!/bin/sh\nexec /usr/bin/sandbox-exec -p '(version 1)(allow default)(deny file-write* (subpath "${modelPath}"))' env HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 "${binary}"\n`, { mode: 0o700 });
  const options = orvletEngineOptionsSchema.parse({ home: state, stateDirectory: state,
    libraryFolders: [{ id: "row2842-idle", path: modelPath }], promptReuse: true, idleUnloadSeconds: 120 });
  engine = await startOrvletEngineProcess({ executablePath: launcher, token, engineOptions: options,
    env: { PATH: process.env.PATH, HOME: state, USERPROFILE: state, TMPDIR: state, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
    logger: { info(message) { (report.logs ??= []).push(message); }, warn(message) { (report.logs ??= []).push(message); } }, startTimeoutMs: 60_000 });
  report.engine = { pid: engine.pid, port: engine.port, version: engine.version };
  await sample("unloaded");
  const catalog = await engine.request("listModels", { refresh: true });
  const canonical = await realpath(modelPath);
  const matches = [];
  for (const row of catalog) if (await realpath(row.path).catch(() => null) === canonical) matches.push(row);
  assert.equal(matches.length, 1); report.catalogModel = matches[0];
  await engine.request("load", { model: matches[0].id, contextTokens: 32768 }, { timeoutMs: 120_000 });
  await sample("loaded");
  const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
    method: "POST", signal: AbortSignal.timeout(120_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: matches[0].id, messages: [{ role: "user", content: "Say hello briefly." }],
      max_tokens: 16, temperature: 0, stream: false, chat_template_kwargs: { enable_thinking: false } }),
  });
  assert.equal(response.status, 200); report.completion = await response.json();
  assert.ok(report.completion.choices?.[0]?.message?.content?.trim(), "native inference produced text");
  await sample("afterInference");
  report.configure = await engine.request("configure", { options: { ...options, idleUnloadSeconds: 20 } });
  for (let elapsed = 0; elapsed < 90_000; elapsed += 30_000) {
    await delay(30_000); console.log("native idle observation", elapsed + 30_000);
  }
  const status = await sample("afterIdle");
  assert.equal(status.state, "idle"); assert.ok(!status.model, "idle model was unloaded");
  report.releasedRssMiB = report.samples.afterInference.rssMiB - report.samples.afterIdle.rssMiB;
  report.modelAfter = await modelPins(); report.binaryAfter = await pin(binary);
  assert.deepEqual(report.modelAfter, report.modelBefore); assert.deepEqual(report.binaryAfter, report.binaryBefore);
  report.passed = true;
} catch (error) { report.errors.push(error.stack || String(error)); process.exitCode = 1; }
finally {
  if (engine) await engine.stop();
  report.completedAt = new Date().toISOString();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
}
