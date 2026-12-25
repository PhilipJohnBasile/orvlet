// Actual Settings page, normal Local Host/Main bridge, real native model inference.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { executeExample, chatEvidence } from "./engine-api-requests.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const fixture = await createAcpHome(1), directory = fixture.home;
const fixtures = "/private/tmp/orvlet-parity-fixtures";
const mlx = join(fixtures, "library-a/qwen3-0.6b-mlx");
const gguf = join(fixtures, "gguf/qwen3-0.6b");
const encoder = join(fixtures, "embedding/bge-small-en-v1.5");
const mlxId = "library/mlx/_root";
const ggufId = "library/gguf/Qwen3-0.6B-Q8_0.gguf";
const encoderId = "library/encoder/bge-small-en-v1.5-f16.gguf";
const hash = async (path) => { const digest = createHash("sha256"); for await (const chunk of createReadStream(path)) digest.update(chunk); return digest.digest("hex"); };
const artifacts = [join(mlx, "model.safetensors"), join(gguf, "Qwen3-0.6B-Q8_0.gguf"), join(encoder, "bge-small-en-v1.5-f16.gguf")];
const before = await Promise.all(artifacts.map(hash));
await writeFile(join(directory, ".orvlet/v2/setting.json"), JSON.stringify({
  chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true, keepEngineRunning: false,
  lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }], recentProjects: [fixture.workspace],
  orvletModelLibraryFolders: [{ id: "mlx", path: mlx }, { id: "gguf", path: gguf }, { id: "encoder", path: encoder }],
  orvletEmbeddingModel: encoderId,
  orvletEnginePresets: [{ model: mlxId, alias: "snippets-mlx", temperature: 0 }, { model: ggufId, alias: "snippets-gguf", temperature: 0 }],
}));
const report = { directory, scope: "Actual source desktop Settings and normal Local Host/Main routing, real clipboard, exact copied cURL/fetch requests to bundled Engine with isolated read-only cached MLX/GGUF/BGE fixtures", binarySHA256: await hash(join(root, "packages/desktop/resources/orvlet-engine/orvlet-engine")), checks: [], requests: [], errors: [] };
const logs = [], secrets = new Set();
let app, page, pid, key, origin;
function kill() { if (pid) { try { process.kill(-pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } } }
const watchdog = setTimeout(kill, 360_000); process.once("exit", kill);
const clean = (text) => [...secrets].reduce((value, secret) => value.split(secret).join("[redacted]"), String(text));
async function setting(name) { await page.getByRole("button", { name, exact: true }).click(); }
async function choose(label, text) {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: text, exact: true }).click();
}
async function copy(label) {
  await app.evaluate(({ clipboard }) => clipboard.writeText("fixture-sentinel"));
  await page.getByRole("button", { name: label, exact: true }).click();
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const text = await app.evaluate(({ clipboard }) => clipboard.readText());
    if (text !== "fixture-sentinel") return text;
    await delay(50);
  }
  throw new Error(`Clipboard action did not complete: ${label}`);
}
async function copied(protocol, operation, language, model) {
  await page.getByRole("tab", { name: { openai: "OpenAI", anthropic: "Anthropic", ollama: "Ollama" }[protocol], exact: true }).click();
  await choose("API operation", operation);
  if (model) {
    await page.getByRole("combobox", { name: "API model", exact: true }).click();
    const option = page.getByRole("option").filter({ hasText: model }).first();
    await option.click();
  }
  await choose("API example language", language === "curl" ? "cURL" : "JavaScript fetch");
  const visible = await page.getByLabel("API request example", { exact: true }).innerText();
  const source = await copy("Copy example");
  assert.equal(source, visible); assert.ok(source.includes("ORVLET_API_KEY")); assert.equal(source.includes(key), false);
  const started = Date.now(), response = await executeExample(source, language, key);
  const item = { protocol, operation, language, ...(model ? { model } : {}), elapsedMs: Date.now() - started };
  if (operation === "Chat") Object.assign(item, chatEvidence(response, protocol));
  else if (operation === "Text embeddings") {
    const vector = protocol === "ollama" ? response.embeddings?.[0] : response.data?.[0]?.embedding;
    assert.ok(Array.isArray(vector) && vector.length > 0 && vector.every(Number.isFinite)); item.dimensions = vector.length;
    if (protocol === "ollama") { item.loadDurationNanoseconds = response.load_duration; assert.ok(response.prompt_eval_count > 0); }
  } else if (operation === "Model catalog") {
    const models = protocol === "ollama" ? response.models : response.data;
    assert.ok(Array.isArray(models) && models.length >= 3); item.modelCount = models.length;
  } else { assert.equal(response.status, "ok"); assert.equal(response.service, "orvlet-engine"); }
  report.requests.push(item);
}
try {
  console.log("Engine API Host acceptance directory:", directory);
  app = await _electron.launch({ executablePath: require("electron"), args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
    env: { ...fixture.env, ORVLET_DESKTOP_HOME_DIR: directory, ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"), ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet Engine API acceptance ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"), LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" }, timeout: 45_000 });
  pid = app.process().pid;
  app.process().stdout.on("data", (bytes) => logs.push(String(bytes))); app.process().stderr.on("data", (bytes) => logs.push(String(bytes)));
  page = await app.firstWindow(); page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("task-settings-button").waitFor({ timeout: 45_000 });
  await page.getByTestId("task-settings-button").click(); await setting("Engine API");
  await page.getByText("Engine stopped", { exact: true }).waitFor();
  await delay(2_200);
  assert.equal(await page.getByRole("button", { name: "Copy key", exact: true }).count(), 0);
  await page.getByText("Engine stopped", { exact: true }).waitFor();
  report.checks.push("Opening Engine API and its automatic refresh leaves the native Engine stopped");
  await page.getByRole("button", { name: "Open Local models", exact: true }).click();
  const engineCard = page.getByRole("region", { name: "Orvlet Engine", exact: true });
  await engineCard.getByRole("button", { name: "Start", exact: true }).click();
  await engineCard.getByRole("button", { name: "Stop", exact: true }).waitFor({ timeout: 30_000 });
  await setting("Engine API");
  await page.getByLabel("Engine API endpoint", { exact: true }).waitFor({ timeout: 30_000 });
  origin = await page.getByLabel("Engine API endpoint", { exact: true }).innerText();
  key = await copy("Copy key"); assert.match(key, /^[0-9a-f]{64}$/u); secrets.add(key);
  assert.equal(await page.getByLabel("Revealed Engine API key", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "Reveal key", exact: true }).click();
  assert.equal(await page.getByLabel("Revealed Engine API key", { exact: true }).inputValue(), key);
  await page.getByRole("button", { name: "Hide key", exact: true }).click();
  assert.equal(await page.getByLabel("Revealed Engine API key", { exact: true }).count(), 0);
  report.checks.push("Actual Main-owned credential is copied only on explicit action; Reveal/Hide is transient and examples exclude it");
  const models = await (await fetch(origin + "/v1/models", { headers: { Authorization: `Bearer ${key}` } })).json();
  assert.ok(models.data.some((model) => model.id === "snippets-mlx" && model.alias_of === mlxId));
  assert.ok(models.data.some((model) => model.id === "snippets-gguf" && model.alias_of === ggufId));
  assert.ok(models.data.some((model) => model.id === encoderId && model.capabilities.includes("embeddings")));
  await page.getByRole("tab", { name: "Ollama", exact: true }).click();
  await page.getByText("Ollama chat requests use an already loaded model.", { exact: false }).waitFor();
  await page.getByRole("combobox", { name: "API operation", exact: true }).click();
  assert.equal(await page.getByRole("option", { name: "Chat", exact: true }).count(), 0);
  await page.keyboard.press("Escape");
  const cold = await fetch(origin + "/api/chat", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "snippets-mlx", messages: [{ role: "user", content: "Hello" }], stream: false }) });
  assert.equal(cold.status, 404);
  assert.match((await cold.json()).error, /not loaded/);
  report.checks.push("Cold Ollama chat is absent from UI with explicit load hint; native cold request refuses without loading");
  for (const model of ["snippets-mlx", "snippets-gguf"]) for (const protocol of ["openai", "anthropic", "ollama"]) for (const language of ["curl", "fetch"])
    await copied(protocol, "Chat", language, model);
  report.checks.push("Both actual cached MLX and GGUF aliases generate answer tokens through all three copied wire protocols in cURL and fetch");
  for (const protocol of ["ollama", "openai"]) for (const language of ["curl", "fetch"]) await copied(protocol, "Text embeddings", language, encoderId);
  for (const protocol of ["openai", "anthropic", "ollama"]) await copied(protocol, "Model catalog", "curl");
  await copied("openai", "Listener health", "fetch");
  report.checks.push("Copied requests return real BGE vectors, protocol catalogs and listener health");
  await page.screenshot({ path: join(directory, "engine-api.png") });
  const oldKey = key, oldOrigin = origin;
  await setting("Local models"); await engineCard.getByRole("button", { name: "Stop", exact: true }).click();
  await engineCard.getByRole("button", { name: "Start", exact: true }).waitFor();
  await setting("Engine API"); await page.getByText("Engine stopped", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("API request example", { exact: true }).count(), 0);
  await setting("Local models"); await engineCard.getByRole("button", { name: "Start", exact: true }).click();
  await engineCard.getByRole("button", { name: "Stop", exact: true }).waitFor();
  await setting("Engine API"); await page.getByLabel("Engine API endpoint", { exact: true }).waitFor();
  origin = await page.getByLabel("Engine API endpoint", { exact: true }).innerText(); key = await copy("Copy key"); secrets.add(key);
  assert.notEqual(key, oldKey);
  const refused = await fetch(origin + "/v1/models", { headers: { Authorization: `Bearer ${oldKey}` } }); assert.equal(refused.status, 401);
  if (origin !== oldOrigin) await assert.rejects(fetch(oldOrigin + "/v1/models", { signal: AbortSignal.timeout(2_000) }));
  await copied("openai", "Model catalog", "fetch");
  report.checks.push("Stop removes runnable examples; restart rotates key, rejects the old key and copies the current endpoint");
  assert.deepEqual(await Promise.all(artifacts.map(hash)), before);
  report.checks.push("Read-only MLX/GGUF/encoder artifact hashes unchanged");
  assert.deepEqual(report.errors, []); report.passed = true;
} catch (error) {
  report.errors.push(clean(error.stack ?? error)); report.passed = false;
  if (page) report.ui = clean(await page.locator("body").innerText().catch(() => "unavailable"));
} finally {
  clearTimeout(watchdog);
  if (app) {
    await app.evaluate(({ clipboard }) => clipboard.clear()).catch(() => {});
    await app.close().catch(() => {});
  }
  kill(); pid = undefined;
  await writeFile(join(directory, "receipt.json"), clean(JSON.stringify(report, null, 2)));
  await writeFile(join(directory, "app.log"), clean(logs.join("")));
  console.log("Engine API receipt:", join(directory, "receipt.json"), "passed:", report.passed);
}
if (!report.passed) process.exitCode = 1;
