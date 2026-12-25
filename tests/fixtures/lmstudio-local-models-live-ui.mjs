// Live acceptance for ledger rows 659 and 657 in the source Electron app: Settings → Local models →
// LM Studio → the model → Configure load (context 8192, GPU offload 0.5, parallel 4, idle TTL 600)
// → Load model, then Unload, then plain Load and Unload, against the user's real LM Studio server on
// 127.0.0.1:1234 and its real `lms` CLI. Results are read from LM Studio itself (`lms ps --json`)
// and, for GPU offload, from the `--n-gpu-layers` argument of LM Studio's own llama.cpp server.
//
//   ORVLET_LIVE_LMSTUDIO_UI_MODEL=<model key from `lms ls`> \
//     pnpm exec tsx tests/fixtures/lmstudio-local-models-live-ui.mjs
//
// Isolation: a temporary HOME and Orvlet data folder; `<HOME>/.lmstudio` is a symlink to the user's
// LM Studio folder so Main finds the installed `lms` exactly as in production and `lms` reaches the
// running server. ORVLET_LOCAL_RUNTIME_DETECTION=off, so only the saved LM Studio provider is asked;
// a listener on 127.0.0.1:11434 (only when that port is free) records any attempt to reach Ollama's
// port and fails the run. The model must be downloaded and not loaded; it is unloaded at the end.
// Nothing is downloaded. Run under the shared Electron lock with --use-mock-keychain.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const run = promisify(execFile);
const MODEL = process.env.ORVLET_LIVE_LMSTUDIO_UI_MODEL?.trim();
if (!MODEL) throw new Error("Set ORVLET_LIVE_LMSTUDIO_UI_MODEL to a downloaded LM Studio model key.");
const realLms = join(homedir(), ".lmstudio", "bin", "lms");
const lms = async (...args) => (await run(realLms, args, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 })).stdout;
const ps = async () => JSON.parse(await lms("ps", "--json")).filter((entry) => entry.modelKey === MODEL);

async function gpuLayers(modelPath) {
  const { stdout } = await run("/bin/ps", ["-axww", "-o", "args="], { maxBuffer: 16 * 1024 * 1024 });
  for (const line of stdout.split("\n")) {
    if (!line.includes("llama-server") || !line.includes(`/${modelPath} `)) continue;
    const match = /--n-gpu-layers (\d+)/u.exec(line);
    if (match) return Number(match[1]);
  }
  return undefined;
}

async function until(read, accept, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (accept(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label}: last value ${JSON.stringify(last)}`);
}

const status = JSON.parse(await lms("server", "status", "--json"));
assert.deepEqual({ running: status.running, port: status.port }, { running: true, port: 1234 }, "LM Studio's server runs on 1234");
const listed = JSON.parse(await lms("ls", "--json", "--llm")).filter((entry) => entry.modelKey === MODEL && entry.deviceIdentifier === null);
assert.equal(listed.length, 1, `${MODEL} is downloaded once on this Mac`);
const modelPath = listed[0].path;
assert.deepEqual(await ps(), [], `${MODEL} must not be loaded before the run`);

// Records any attempt to reach Ollama's default port while the app runs.
const ollamaAttempts = [];
const canary = createServer((socket) => {
  ollamaAttempts.push(Date.now());
  socket.destroy();
});
const canaryListening = await new Promise((resolve) => {
  canary.once("error", () => resolve(false));
  canary.listen(11434, "127.0.0.1", () => resolve(true));
});

const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-lmstudio-ui-")));
const workspace = join(home, "workspace");
const temporary = join(home, "tmp");
const storage = join(home, ".orvlet");
await mkdir(workspace);
await mkdir(temporary, { mode: 0o700 });
await mkdir(join(storage, "v2"), { recursive: true });
await symlink(join(homedir(), ".lmstudio"), join(home, ".lmstudio"));
const providerPath = join(storage, "v2/provider_config.json");
await writeFile(
  providerPath,
  JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: "lmstudio-live",
            templateId: "lm-studio",
            providerName: "LM Studio",
            enabled: true,
            config: {
              group: "standard-personal",
              access: { type: "api-key" },
              api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:1234/v1" },
              personalModelIds: [MODEL],
            },
          },
        ],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: "lmstudio-live", modelId: MODEL },
    },
  }),
  { mode: 0o600 },
);
await writeFile(
  join(storage, "v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    computerUseEnabled: false,
    browserUseChromeEnabled: false,
    companionPetEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    keepEngineRunning: false,
    lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
    recentProjects: [workspace],
  }),
  { mode: 0o600 },
);

const report = { model: MODEL, canaryListening, checks: [], errors: [] };
const logs = [];
let app, page, pid;
function kill() {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}
const watchdog = setTimeout(kill, 240_000);
process.once("exit", kill);
try {
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop/out/main/index.js")],
    env: {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: temporary,
      ORVLET_HOME: storage,
      ORVLET_DATA_BASE_DIR: home,
      ORVLET_STORAGE_DIR: storage,
      ORVLET_SESSION_DB_PATH: join(storage, "sessions.db"),
      ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: join(root, "config/provider/orvlet-builtin.json"),
      ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: providerPath,
      ORVLET_ENV: "test",
      ORVLET_TEST_KEYCHAIN_DIR: join(home, "test-keychain"),
      ORVLET_MCP_BRIDGE_FILE: join(home, "no-bridge/bridge.json"),
      ORVLET_DESKTOP_HOME_DIR: home,
      ORVLET_DESKTOP_USER_DATA_DIR: join(home, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(home, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet LM Studio live ${process.pid}`,
      ORVLET_LOCAL_RUNTIME_DETECTION: "off",
      ORVLET_DISABLE_ORVLET_ENGINE: "1",
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      NO_COLOR: "1",
    },
    timeout: 60_000,
  });
  pid = app.process().pid;
  app.process().stdout.on("data", (data) => logs.push(String(data)));
  app.process().stderr.on("data", (data) => logs.push(String(data)));
  page = await app.firstWindow();
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 60_000 });
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Local models", exact: true }).click();
  const card = page.getByTestId("local-runtime-lm-studio");
  await card.waitFor({ timeout: 30_000 });
  const row = card.locator(`[data-testid="local-model-row"][data-model-id="${MODEL}"]`);
  await row.waitFor({ timeout: 30_000 });

  // Row 659: Configure load through the dialog, Main and the real lms.
  await row.getByTestId("local-model-configure-load").click();
  const dialog = page.getByTestId("lm-studio-load-options-dialog");
  await dialog.waitFor();
  await dialog.getByTestId("lm-studio-load-context").fill("8192");
  await dialog.getByTestId("lm-studio-load-gpu").fill("0.5");
  await dialog.getByTestId("lm-studio-load-parallel").fill("4");
  await dialog.getByTestId("lm-studio-load-ttl").fill("600");
  await dialog.getByTestId("lm-studio-load-submit").click();
  await dialog.waitFor({ state: "detached", timeout: 120_000 });
  const [configured] = await until(ps, (entries) => entries.length === 1, "LM Studio reports one loaded instance");
  const layers = await gpuLayers(modelPath);
  const observed = {
    contextLength: configured.contextLength,
    parallel: configured.parallel,
    ttlMs: configured.ttlMs,
    gpuLayers: layers,
  };
  report.checks.push({ name: "Configure load applied by LM Studio (lms ps --json, llama-server --n-gpu-layers)", observed });
  assert.equal(configured.contextLength, 8192);
  assert.equal(configured.parallel, 4);
  assert.equal(configured.ttlMs, 600_000);
  assert.ok(typeof layers === "number" && layers > 0 && layers < 999_999, `GPU offload 0.5 is a partial offload (layers ${layers})`);

  // Row 657 (UI path): the page sees the load, and Unload/Load use LM Studio's REST v1 API.
  const unloadButton = row.getByTestId("local-model-unload");
  await unloadButton.waitFor({ timeout: 30_000 });
  await unloadButton.click();
  await until(ps, (entries) => entries.length === 0, "LM Studio reports the model unloaded after Unload");
  report.checks.push({ name: "Unload from the row: LM Studio reports no loaded instance" });
  const loadButton = row.getByTestId("local-model-load");
  await loadButton.waitFor({ timeout: 30_000 });
  await loadButton.click();
  const [plain] = await until(ps, (entries) => entries.length === 1, "LM Studio reports the model loaded after Load");
  report.checks.push({ name: "Load from the row: LM Studio reports one loaded instance", observed: { contextLength: plain.contextLength, parallel: plain.parallel } });
  await row.getByTestId("local-model-unload").click();
  await until(ps, (entries) => entries.length === 0, "LM Studio reports the model unloaded after the second Unload");
  report.checks.push({ name: "Second Unload from the row: LM Studio reports no loaded instance" });
  await page.screenshot({ path: join(home, "local-models.png"), fullPage: true });
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  if (page) await page.screenshot({ path: join(home, "failure.png"), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  await app?.close().catch(() => {});
  kill();
  clearTimeout(watchdog);
  process.removeListener("exit", kill);
  for (const entry of await ps().catch(() => [])) await lms("unload", entry.identifier).catch(() => {});
  await new Promise((resolve) => canary.close(() => resolve()));
  report.ollamaPortAttempts = ollamaAttempts.length;
  if (canaryListening && ollamaAttempts.length > 0) {
    report.errors.push(`The app tried to reach 127.0.0.1:11434 ${ollamaAttempts.length} time(s).`);
    process.exitCode = 1;
  }
  report.leftLoaded = (await ps().catch(() => [])).length;
  const reportPath = join(tmpdir(), `orvlet-lmstudio-ui-report-${process.pid}.json`);
  await writeFile(reportPath, JSON.stringify(report, null, 2));
  await writeFile(join(tmpdir(), `orvlet-lmstudio-ui-desktop-${process.pid}.log`), logs.join(""));
  console.log(JSON.stringify(report, null, 2));
  console.log("Report:", reportPath, "Home kept for screenshots:", home);
}
