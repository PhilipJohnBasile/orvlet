// Opt-in Electron acceptance for the Tune for this Mac v2 screen (specs/engine-model-tuning.md, tuner v2), built on the
// v1 flow for rows 2303 and 2304: the real desktop app with a real release Orvlet Engine
// (built into packages/desktop/resources/orvlet-engine by the caller) and a small MLX model cloned into the
// disposable home. It loads the model in Settings → Local models, shows the model-card sampling sources,
// clicks "Tune for this Mac", waits for the before/after table, reads the profile file the Engine saved,
// and clicks Revert. Nothing is downloaded; the engine is reached only on loopback.
//   ORVLET_ACCEPTANCE_MODEL_DIR=<MLX model folder> ORVLET_FIXTURE_OUTPUT=<dir> \
//     node --import tsx tests/fixtures/model-tuning-real-app.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createAcpHome,
  startFakeModel,
} from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const desktopAppPath = join(root, "packages/desktop");
const require = createRequire(join(desktopAppPath, "package.json"));
const { _electron } = require("playwright-core");
const sourceModel = process.env.ORVLET_ACCEPTANCE_MODEL_DIR;
const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(sourceModel && output, "ORVLET_ACCEPTANCE_MODEL_DIR and ORVLET_FIXTURE_OUTPUT are required");
const report = { output, phase: "prepared", states: {}, passed: false };
let app;
let page;
let model;
let fixture;

async function waitFor(read, label, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function phase(name) {
  report.phase = name;
  await writeFile(join(output, "run.json"), `${JSON.stringify(report, null, 2)}\n`);
}

const card = () => page.getByTestId("orvlet-engine-card");
const statusText = () => card().getByTestId("orvlet-engine-status").innerText().catch(() => "");

/** Screenshots the Engine card's status (loaded model line) or, for the preset steps, the presets. */
async function shot(name) {
  const target = name.startsWith("preset") ? card().getByTestId("orvlet-engine-presets") : card().getByTestId("orvlet-engine-status");
  await target.scrollIntoViewIfNeeded().catch(() => {});
  await target.screenshot({ path: join(output, `${name}.png`) }).catch(() => page.screenshot({ path: join(output, `${name}.png`) }));
}

async function openLocalModels() {
  const settings = page.getByTestId("task-settings-button");
  if (await settings.count()) await settings.click({ timeout: 5_000 }).catch(() => {});
  await page.getByRole("button", { name: "Local models", exact: true }).click();
  await card().waitFor({ timeout: 30_000 });
}

async function loadModelRow() {
  const rows = card().getByTestId("orvlet-engine-model");
  await rows.first().waitFor({ timeout: 60_000 });
  report.modelRows = await rows.allInnerTexts();
  // The cloned folder is the only model (a library folder, listed as library/mlx/_root).
  assert.equal(report.modelRows.length, 1, "exactly one model is listed");
  const row = rows.first();
  report.modelId = (await row.locator("p").first().innerText()).trim();
  await row.getByTestId("orvlet-engine-load").click();
  return waitFor(async () => {
    const text = await statusText();
    return /loaded in [\d.]+ s/u.test(text) ? text : false;
  }, "model loaded", 180_000);
}

/** The card lists models only when asked ("Show models on this Mac"), again after Settings remounts it. */
async function listModels() {
  const list = card().getByTestId("orvlet-engine-list-models");
  if (await list.count()) await list.click();
  await card().getByTestId("orvlet-engine-load-options").waitFor({ timeout: 120_000 });
}

async function runAcceptance() {
  await phase("list-models");
  await openLocalModels();
  await listModels();
  report.states.loaded = await loadModelRow();

  await phase("sampling-sources");
  const sources = card().getByTestId("orvlet-engine-sampling-sources");
  await sources.waitFor({ timeout: 30_000 });
  report.states.sampling = await sources.innerText();
  assert.match(report.states.sampling, /top_p [\d.]+ \(model card\)/u, "the model card's top_p is shown with its source");
  assert.match(report.states.sampling, /top_k [\d.]+ \(model card\)/u);
  await shot("sampling-sources");

  await phase("tune");
  const panel = card().getByTestId("orvlet-engine-tuning");
  assert.match(await panel.innerText(), /No tuning saved/u);
  assert.equal(await panel.getByTestId("orvlet-engine-tuning-badge").count(), 0, "no badge before tuning");
  // Time-budget picker: the three choices are offered with their length; pick Quick explicitly.
  const budget = panel.getByTestId("orvlet-engine-tuning-budget");
  await budget.click();
  report.states.budgetChoices = await page.getByRole("option").allInnerTexts();
  for (const label of [/^Quick/u, /^Standard/u, /^Deep/u]) assert.ok(report.states.budgetChoices.some((text) => label.test(text)), `budget choice ${label}`);
  const budgetName = process.env.ORVLET_FIXTURE_BUDGET ?? "Quick";
  report.states.budget = budgetName;
  await page.getByRole("option", { name: new RegExp(`^${budgetName}`, "u") }).click();
  await panel.getByTestId("orvlet-engine-tuning-goal").click();
  await page.getByRole("option", { name: "Balanced", exact: true }).click();
  await panel.getByTestId("orvlet-engine-tune").click();
  // Live progress per stage: the stage line, the setting count and the time bar against the budget.
  report.states.progress = await waitFor(async () => {
    const text = await panel.getByTestId("orvlet-engine-tuning-progress").innerText().catch(() => "");
    // The stage line ("coarse (stage 1 of 3) · Trying setting …") appears once the engine names its stage.
    return /Trying setting \d+ of \d+/u.test(text) && /\(stage \d of 3\)/u.test(text) ? text : false;
  }, "tuning progress with a stage line", 120_000);
  report.states.progressBar = await panel.getByRole("progressbar", { name: "Tuning time used" }).count();
  report.states.stageLine = /stage \d of 3/u.test(report.states.progress);
  assert.ok(report.states.stageLine, "the progress shows stage x of y");
  await shot("tuning-running");
  report.states.result = await waitFor(async () => {
    const text = await panel.getByTestId("orvlet-engine-tuning-result").innerText().catch(() => "");
    return /Applied:/u.test(text) ? text : false;
  }, "tuning result", 1_200_000);
  assert.match(report.states.result, /goal balanced/u, "the chosen goal is recorded on the applied profile");
  await panel.getByTestId("orvlet-engine-tuning-badge").waitFor({ timeout: 10_000 });
  assert.match(report.states.result, /Before/u);
  assert.match(report.states.result, /Prompt, 16K tokens/u);
  // The changed-settings table, the speed-vs-quality chart and the explain panel.
  const changes = panel.getByTestId("orvlet-engine-tuning-changes");
  await changes.waitFor({ timeout: 10_000 });
  report.states.changes = await changes.innerText();
  report.states.chartPoints = await panel.getByTestId("orvlet-engine-tuning-point").count();
  report.states.chartOnFront = await panel.locator('[data-testid="orvlet-engine-tuning-point"][data-on-front="true"]').count();
  report.states.chosenLabels = await panel.locator('[data-testid="orvlet-engine-tuning-point"]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-goals")).filter(Boolean));
  report.states.applyRow = await panel.getByTestId("orvlet-engine-tuning-apply-row").count();
  await panel.getByTestId("orvlet-engine-tuning-explain-toggle").click();
  const explain = panel.getByTestId("orvlet-engine-tuning-explain");
  await explain.waitFor({ timeout: 10_000 });
  report.states.explain = await explain.innerText();
  assert.ok(report.states.explain.trim().length > 0, "Explain my settings shows lines");
  await shot("tuning-result");
  report.states.profileFiles = await findProfiles(fixture.home);
  assert.ok(report.states.profileFiles.length >= 1, "the engine saved a profile file under its state folder");
  if (report.states.applyRow > 0) {
    // Apply another goal's pick when the search found a different one, then confirm the badge stays and the applied goal changed.
    const other = panel.locator('[data-testid^="orvlet-engine-tuning-apply-"]:not([disabled])').first();
    if (await other.count()) {
      const before = await panel.getByTestId("orvlet-engine-tuning-result").innerText();
      await other.click();
      await waitFor(async () => (await panel.getByTestId("orvlet-engine-tuning-result").innerText()) !== before, "applied goal changes", 120_000);
      report.states.afterApply = (await panel.getByTestId("orvlet-engine-tuning-result").innerText()).slice(0, 200);
      await shot("tuning-applied-other");
    }
  }

  await phase("revert");
  await panel.getByTestId("orvlet-engine-tune-revert").click();
  await waitFor(async () => /No tuning saved/u.test(await panel.innerText()), "reverted", 60_000);
  assert.equal(await panel.getByTestId("orvlet-engine-tuning-badge").count(), 0, "Revert removes the badge");
  report.states.profileFilesAfterRevert = await findProfiles(fixture.home);
  assert.equal(report.states.profileFilesAfterRevert.length, 0, "revert deletes the profile file");
  report.passed = true;
  await phase("passed");
}

async function findProfiles(dir) {
  const found = [];
  async function walk(path, depth) {
    if (depth > 6) return;
    for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "tuning") {
          for (const file of await readdir(full).catch(() => [])) if (file.endsWith(".json")) found.push(join(full, file));
        } else if (!["models", "electron-profile", "electron-session", "node_modules"].includes(entry.name)) await walk(full, depth + 1);
      }
    }
  }
  await walk(dir, 0);
  return found;
}

try {
  await mkdir(output, { recursive: true });
  model = await startFakeModel([]);
  fixture = await createAcpHome(model.port);
  const libraryModel = join(fixture.home, "models", "tune-model");
  await mkdir(join(fixture.home, "models"), { recursive: true });
  // APFS clone of the already-downloaded snapshot (symlinks dereferenced); the cache is not touched.
  await run("/bin/cp", ["-cRL", sourceModel, libraryModel]);
  // The cached snapshot has no model card sampling file; add one to the disposable clone only.
  await writeFile(join(libraryModel, "generation_config.json"), JSON.stringify({ do_sample: true, top_p: 0.95, top_k: 20, temperature: 0.6 }));
  await mkdir(join(fixture.home, ".orvlet/v2"), { recursive: true });
  await writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({
    chromiumHardwareAcceleration: false,
    computerUseEnabled: false,
    browserUseChromeEnabled: false,
    companionPetEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    orvletModelsDirectory: join(fixture.home, "managed"),
    orvletModelLibraryFolders: [{ id: "mlx", path: libraryModel }],
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }));
  report.source = {
    buildMeta: JSON.parse(await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8")),
  };
  await phase("launch");
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", desktopAppPath],
    cwd: desktopAppPath,
    env: {
      ...fixture.env,
      ORVLET_DESKTOP_HOME_DIR: fixture.home,
      ORVLET_DESKTOP_USER_DATA_DIR: join(fixture.home, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(fixture.home, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet model tuning acceptance ${process.pid}`,
      ORVLET_HOME: join(fixture.home, ".orvlet"),
      ORVLET_LOCAL_RUNTIME_DETECTION: "off",
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 180_000,
  });
  report.appLog = [];
  app.process().stdout?.on("data", (chunk) => report.appLog.push(String(chunk).slice(0, 2_000)));
  app.process().stderr?.on("data", (chunk) => report.appLog.push(String(chunk).slice(0, 2_000)));
  page = await waitFor(async () => {
    for (const candidate of app.windows()) {
      if (await candidate.getByTestId("v4-composer-input").count().catch(() => 0)) return candidate;
    }
    return false;
  }, "main window", 180_000);
  page.setDefaultTimeout(25_000);
  await runAcceptance();
} catch (error) {
  report.failure = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  if (page) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  await phase("failed");
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  if (report.appLog) report.appLog = report.appLog.slice(-40);
  await writeFile(join(output, "run.json"), `${JSON.stringify(report, null, 2)}\n`).catch(() => {});
  if (app) {
    const pid = app.process().pid;
    await Promise.race([app.close().catch(() => {}), delay(15_000)]);
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  await model?.close();
  await fixture?.cleanup();
}
