// Meta open-weight models in the real desktop app (specs/meta-open-models.md, "Qualification"):
// the source desktop app on a disposable home with the bundled native Orvlet Engine and APFS clones
// of the qualified Meta checkpoints in its models folder.
//   Settings → Model library → Library: each Meta model's row (name, format, quantization, size,
//     context, capability badges, license, memory estimate) and the drafter/projector companions.
//   Settings → Model library → Browse: a Hugging Face search for "Muse Glimmer" with "Recommended for
//     this Mac" on (the one network request, which the user's search makes) and its result rows.
//   Settings → Local models → Orvlet Engine: start, show models, load Llama 3.2 3B, the loaded status.
//
// Safety: Electron uses --use-mock-keychain and its own profile and HOME; nothing is downloaded
// (the search lists results only); the model folders are APFS clones, so the owner's folders are only
// read. Every process started is killed.
//
// Run (fresh TMPDIR under /private/tmp; desktop `out/` and resources/orvlet-engine must exist):
//   TMPDIR=/private/tmp/<fresh> node --import tsx tests/fixtures/meta-open-models-real-app.mjs <out-dir>
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const ownerModels = process.env.META_MODELS_DIR || join(homedir(), ".orvlet/models");
const { createAcpHome } = await import("../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts");

const root = fileURLToPath(new URL("../../", import.meta.url));
const desktop = join(root, "packages/desktop");
const require = createRequire(join(desktop, "package.json"));
const { _electron } = require("playwright-core");
const output = process.argv[2];
assert.ok(output, "usage: meta-open-models-real-app.mjs <out-dir>");
await mkdir(output, { recursive: true });
const tmp = await realpath(process.env.TMPDIR ?? "");
assert.ok(tmp.startsWith("/private/tmp/"), "TMPDIR must be a fresh directory under /private/tmp");
const enginePath = join(desktop, "resources/orvlet-engine/orvlet-engine");
assert.ok(existsSync(enginePath), `no bundled engine at ${enginePath}`);

const FOLDERS = [
  "mlx-community--Muse-Glimmer-30B-4bit",
  "meta-models--Muse-Glimmer-30B-GGUF--Muse-Glimmer-30B-KQuant-17GB-Q4_K_M",
  "mlx-community--Llama-3.1-8B-Instruct-4bit",
  "mlx-community--Llama-3.2-3B-Instruct-4bit",
  "mlx-community--Llama-Guard-3-1B-chat-mlx-4bit",
].filter((folder) => existsSync(join(ownerModels, folder)));
const EXPECT = {
  "Muse-Glimmer-30B-4bit": { badges: [/MLX/u, /4-bit/u, /128K context/u, /vision/iu, /tools/iu, /reasoning/iu, /apache-2\.0/iu] },
  "Muse-Glimmer-30B-KQuant-17GB-Q4_K_M": { badges: [/GGUF/u, /Q4_K_M/u, /128K context/u, /tools/iu, /apache-2\.0/iu] },
  "Llama-3.1-8B-Instruct-4bit": { badges: [/MLX/u, /4-bit/u, /128K context/u, /tools/iu, /llama3\.1/iu] },
  "Llama-3.2-3B-Instruct-4bit": { badges: [/MLX/u, /4-bit/u, /128K context/u, /tools/iu, /llama3\.2/iu] },
  "Llama-Guard-3-1B-chat-mlx-4bit": { badges: [/MLX/u, /4-bit/u, /llama3\.2/iu] },
};

const report = { output, folders: FOLDERS, rows: {}, browse: null, engine: null, checks: [], errors: [], passed: false };
const logs = [];
let app;
let page;
let pid;

async function processTable() {
  const { stdout } = await run("/bin/ps", ["-axo", "pid=,ppid=,command="], { maxBuffer: 16 * 1024 * 1024 });
  return stdout.split("\n").map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line)).filter(Boolean)
    .map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }));
}
async function descendants(rootPid) {
  const table = await processTable();
  const found = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const entry of table) if (entry.ppid === parent) { found.push(entry); queue.push(entry.pid); }
  }
  return found;
}
const started = new Set();
async function rememberChildren() {
  if (!pid) return;
  for (const entry of await descendants(pid)) started.add(entry.pid);
}
function killAll() {
  for (const child of [...started].reverse()) {
    try { process.kill(child, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  if (!pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
}
const watchdog = setTimeout(() => { report.errors.push("Watchdog: fixture exceeded 1100 seconds"); killAll(); process.exit(2); }, 1_100_000);
process.once("exit", killAll);

async function shot(name) {
  await page.screenshot({ path: join(output, `${name}.png`), fullPage: false }).catch(() => {});
}
async function openSettings(name) {
  if ((await page.getByRole("button", { name, exact: true }).count()) === 0) {
    await page.getByTestId("task-settings-button").click();
  }
  await page.getByRole("button", { name, exact: true }).first().click();
}
const text = async (locator) => (await locator.innerText()).replace(/\s+/gu, " ").trim();

const fixture = await createAcpHome(1);
const directory = fixture.home;
const workspace = await realpath(fixture.workspace);
await writeFile(join(workspace, "README.md"), "Meta open models fixture project.\n");
await mkdir(join(directory, ".orvlet/models"), { recursive: true });
for (const folder of FOLDERS) {
  await run("/bin/cp", ["-cR", join(ownerModels, folder), join(directory, ".orvlet/models", folder)]);
}
await writeFile(join(directory, ".orvlet/v2/setting.json"), JSON.stringify({
  chromiumHardwareAcceleration: false,
  settingsSyncFirstRunPromptHandled: true,
  keepEngineRunning: false,
  voiceInputEnabled: false,
  globalDictationShortcutEnabled: false,
  lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
  recentProjects: [workspace],
}));

try {
  assert.ok(FOLDERS.length >= 3, `the Meta model folders are missing from ${ownerModels}`);
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", desktop],
    env: {
      ...fixture.env,
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      ORVLET_LOCAL_RUNTIME_DETECTION: "off",
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet meta-models ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 180_000,
  });
  pid = app.process().pid;
  app.process().stdout.on("data", (data) => logs.push(String(data)));
  app.process().stderr.on("data", (data) => logs.push(String(data)));
  page = await app.firstWindow();
  page.setDefaultTimeout(30_000);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1700, 1100));
  page.on("pageerror", (error) => report.errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => logs.push(`renderer:${message.type()}: ${message.text()}\n`));
  await page.getByTestId("task-settings-button").waitFor({ timeout: 180_000 });

  // ── Model library → Library ──
  await openSettings("Model library");
  await page.getByTestId("model-library-tab-library").click();
  const rows = page.getByTestId("model-library-row");
  await rows.first().waitFor({ timeout: 120_000 });
  await delay(2_000);
  for (let index = 0; index < (await rows.count()); index += 1) {
    const row = rows.nth(index);
    const id = await row.getAttribute("data-model-id");
    report.rows[id] = { text: await text(row), source: await row.getAttribute("data-source") };
  }
  await shot("01-model-library-library");
  for (const [needle, expect] of Object.entries(EXPECT)) {
    const entry = Object.entries(report.rows).find(([id]) => id.includes(needle) && !/dflash|mmproj/iu.test(id));
    if (!entry) { report.checks.push({ name: `${needle} row`, passed: false, detail: "no row" }); continue; }
    const missing = expect.badges.filter((pattern) => !pattern.test(entry[1].text)).map(String);
    report.checks.push({ name: `${needle} row badges`, passed: missing.length === 0, missing, row: entry[1].text.slice(0, 600) });
  }

  // ── Model library → Browse (one Hugging Face search) ──
  await page.getByTestId("model-library-tab-browse").click();
  await page.getByTestId("model-library-search-input").fill("Muse Glimmer");
  await page.getByTestId("model-library-search-input").press("Enter");
  const results = page.getByTestId("model-library-result");
  await results.first().waitFor({ timeout: 90_000 });
  await delay(1_500);
  const browse = [];
  for (let index = 0; index < Math.min(12, await results.count()); index += 1) browse.push(await text(results.nth(index)));
  const recommended = page.getByTestId("model-library-recommended");
  if (await recommended.count()) await recommended.click();
  await delay(1_500);
  const recommendedRows = [];
  for (let index = 0; index < Math.min(12, await results.count()); index += 1) recommendedRows.push(await text(results.nth(index)));
  report.browse = { query: "Muse Glimmer", results: browse, recommendedForThisMac: recommendedRows };
  // Muse Glimmer conversions are found, each with a license and a fit estimate for this Mac.
  report.checks.push({ name: "Browse lists Muse Glimmer conversions with license and fit", passed:
    browse.length > 0 && browse.every((row) => /Muse-Glimmer/iu.test(row) && /(Fits this Mac|Fit unknown|Does not fit)/u.test(row)) });
  report.browse.listsMlxCommunity4bit = browse.some((row) => row.includes("mlx-community/Muse-Glimmer-30B-4bit"));
  await shot("02-model-library-browse-muse-glimmer");

  // ── Local models → Orvlet Engine: load the small Llama ──
  await openSettings("Local models");
  const card = page.getByTestId("orvlet-engine-card");
  await card.waitFor();
  if (await card.getByTestId("orvlet-engine-start").count()) await card.getByTestId("orvlet-engine-start").click();
  await card.getByTestId("orvlet-engine-stop").waitFor({ timeout: 120_000 });
  if (await card.getByTestId("orvlet-engine-list-models").count()) await card.getByTestId("orvlet-engine-list-models").click();
  const modelRows = card.getByTestId("orvlet-engine-model");
  await modelRows.first().waitFor({ timeout: 120_000 });
  const engineRows = [];
  for (let index = 0; index < (await modelRows.count()); index += 1) engineRows.push(await text(modelRows.nth(index)));
  const small = modelRows.filter({ hasText: "Llama-3.2-3B-Instruct-4bit" }).first();
  let loadedStatus = null;
  if (await small.count()) {
    await small.getByTestId("orvlet-engine-load").click();
    await small.getByText("Loaded", { exact: true }).waitFor({ timeout: 300_000 });
    loadedStatus = await text(card.getByTestId("orvlet-engine-status"));
  }
  report.engine = { rows: engineRows, loadedStatus };
  report.checks.push({ name: "Local models lists Muse Glimmer and loads Llama 3.2 3B", passed:
    engineRows.some((row) => row.includes("Muse-Glimmer-30B-4bit")) && loadedStatus !== null });
  await shot("03-local-models-engine-loaded");

  const failed = report.checks.filter((check) => check.passed === false);
  assert.deepEqual(failed, [], "every Model settings check passed");
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(String(error.stack ?? error).slice(0, 4000));
  if (page) report.ui = (await page.locator("body").innerText().catch(() => "unavailable")).slice(0, 4_000);
  await shot("failed");
} finally {
  clearTimeout(watchdog);
  await rememberChildren().catch(() => {});
  await app?.close().catch(() => {});
  killAll();
  await delay(1_000);
  const left = (await processTable()).filter((entry) => started.has(entry.pid));
  report.leftoverProcesses = left.map((entry) => entry.pid);
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  await writeFile(join(output, "app.log"), logs.join("").slice(-400_000));
  console.log("Meta open models real-app receipt:", join(output, "receipt.json"), "passed:", report.passed);
}
if (!report.passed) process.exitCode = 1;
