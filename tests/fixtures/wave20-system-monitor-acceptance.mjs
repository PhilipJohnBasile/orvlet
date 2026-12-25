// Actual Electron acceptance for row 593. Starts/stops the native Engine through Settings, reads
// its real Host-sampled Resource Manager rows and observes sampler shutdown on window close.
// No model is loaded, no inference is made, and no external service or user data is used.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import {
  launchWave20Desktop,
  prepareWave20Home,
  waitFor,
} from "./wave20-editor-library-helpers.mjs";
import {
  killAppGroup,
  matchingEngineProcesses,
  observeGpuSamplerProcesses,
  observeHostProcessTable,
  resourceManagerPage,
  verifySystemMonitorBuild,
  verifyGpuMonitorRows,
} from "./wave20-system-monitor-helpers.mjs";

const run = promisify(execFile);

async function engineResidentBytes(pid) {
  const { stdout } = await run("/bin/ps", ["-o", "rss=", "-p", String(pid)]);
  const rssKb = Number(stdout.trim());
  assert.ok(
    Number.isFinite(rssKb) && rssKb > 0,
    `ps reported resident memory for Engine PID ${pid}`,
  );
  return rssKb * 1024;
}

function parseResourceBytes(value) {
  const match = /^(\d+(?:\.\d+)?)\s+(B|KB|MB|GB|TB)$/u.exec(value.trim());
  assert.ok(match, `Resource Manager memory is formatted as a process sample: ${value}`);
  return Number(match[1]) * 1024 ** { B: 0, KB: 1, MB: 2, GB: 3, TB: 4 }[match[2]];
}

function formatResourceBytes(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : value >= 100 ? 0 : 1)} ${units[unit]}`;
}

function parseEngineFootprint(cardText) {
  const match = /Memory: engine ([\d.]+\s+(?:MB|GB)|unknown)/u.exec(cardText);
  assert.ok(match, "Engine card exposes its native process-footprint state");
  return match[1] === "unknown" ? undefined : parseResourceBytes(match[1]);
}

async function readEngineRow(manager, metric, expectedPid, waitFor) {
  const row = manager.locator('[data-process-name="Orvlet Engine"]');
  await waitFor(async () => (await row.count()) === 1, `Engine row on ${metric}`, 20_000);
  const values = await row
    .first()
    .evaluate((element) => [...element.children].map((child) => child.textContent?.trim() ?? ""));
  assert.equal(values[0], "Orvlet Engine");
  assert.equal(Number(values[1]), expectedPid, "row PID is the actual native Engine process");
  assert.notEqual(values[2], "—", `${metric} is Host sampled`);
  assert.ok(await manager.getByTestId("resource-manager-group-base").count());
  assert.match(
    values[2],
    metric === "cpu" ? /^\d+(?:\.\d+)?%$/u : /^\d+(?:\.\d+)?\s+(?:B|KB|MB|GB|TB)$/u,
  );
  return { name: values[0], pid: Number(values[1]), value: values[2] };
}

assert.equal(process.platform, "darwin", "This acceptance fixture is scoped to macOS");
assert.equal(process.arch, "arm64", "This acceptance fixture requires Apple Silicon");
const root = fileURLToPath(new URL("../../", import.meta.url));
const sourceRoot = resolve(process.env.ORVLET_WAVE20_SOURCE_ROOT ?? root);
const desktopPath = resolve(
  process.env.ORVLET_WAVE20_DESKTOP_DIR ?? join(sourceRoot, "packages/desktop"),
);
const output = resolve(
  process.env.ORVLET_FIXTURE_OUTPUT ?? (await mkdtemp(join(tmpdir(), "orvlet-wave20-monitor-"))),
);
await mkdir(output, { recursive: true });
const enginePath = join(desktopPath, "resources/orvlet-engine/orvlet-engine");
const fakeModel = await startFakeModel([]);
const fixture = await prepareWave20Home(fakeModel.port, "README.md", "ROW593_DISPOSABLE_PROJECT\n");
const report = {
  row: 593,
  scope:
    "Actual unpackaged Apple Silicon macOS Electron UI: Settings → Local models normal Engine Start/Stop, Help → Resource Manager, the real Host-sampled Engine PID/CPU/RSS row on CPU and Memory, actual AGX device-wide active/allocated shared-memory readings plus shared system capacity, and Resource Manager sampling shutdown when the window closes.",
  limitations: [
    "Engine runs idle with no model loaded. No inference load, model residency/offload, memory-pressure recovery, or adjacent resource rows are qualified.",
    "Apple GPU active and driver-allocated counters come from best-effort undocumented IORegistry properties. Shared system capacity is physical RAM, not dedicated VRAM, not a GPU-only maximum, and not a guaranteed GPU allocation budget.",
    "This run covers Apple Silicon AGX telemetry only. Other operating systems, Intel Macs, other GPU families, and third-party runtimes are not qualified.",
    "A keyless loopback scripted endpoint is used only for the disposable profile; no model turn, download, external inference, account, or entitlement is involved.",
    "This is an unpackaged source-build run, not installed, signed, notarized, or released-package acceptance.",
  ],
  output,
  home: fixture.home,
  project: fixture.workspace,
  desktopPath,
  enginePath,
  phase: "prepared",
  checks: [],
  pageErrors: [],
  samplerProcessObservations: {
    whileWindowOpen: [],
    afterWindowClose: [],
    gpuWhileWindowOpen: [],
    gpuAfterWindowClose: [],
  },
  gpu: { hostObservations: [], renderedSamples: [] },
  passed: false,
};
let app;
let appPid;
let mainPage;
let resourcePage;
const logs = [];
const watchdog = setTimeout(() => killAppGroup(appPid), 240_000);
process.once("exit", () => killAppGroup(appPid));

async function checkpoint(phase) {
  report.phase = phase;
  await writeFile(join(output, "run.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`wave20 system-monitor phase: ${phase}`);
}

function listen(page) {
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") logs.push(`${page.url()}: ${message.text()}`);
  });
}

async function launch() {
  app = await launchWave20Desktop({
    fixture,
    sourceRoot,
    desktopPath,
    name: "Wave 20 System Monitor acceptance",
  });
  appPid = app.process().pid;
  mainPage = await waitFor(
    async () => {
      for (const page of app.windows()) {
        if (
          await page
            .getByTestId("v4-composer-input")
            .count()
            .catch(() => 0)
        )
          return page;
      }
      return false;
    },
    "real desktop workspace window",
    60_000,
  );
  mainPage.setDefaultTimeout(30_000);
  for (const page of app.windows()) listen(page);
}

async function runAcceptance() {
  report.build = await verifySystemMonitorBuild({ sourceRoot, desktopPath });
  await checkpoint("full candidate build identity and source fingerprints verified");
  assert.deepEqual(
    await matchingEngineProcesses(enginePath),
    [],
    "candidate Engine is stopped before Start",
  );
  await launch();

  await mainPage.getByTestId("task-settings-button").click();
  await mainPage.getByTestId("settings-section-nav-localModels").click();
  await mainPage.getByTestId("local-models-section").waitFor();
  await mainPage.getByTestId("orvlet-engine-start").click();
  await mainPage.getByTestId("orvlet-engine-stop").waitFor({ timeout: 60_000 });
  await waitFor(
    async () =>
      /Running on this Mac only/u.test(
        await mainPage.getByTestId("orvlet-engine-headline").innerText(),
      ),
    "Engine running",
    60_000,
  );

  const [engine] = await waitFor(
    async () => {
      const processes = await matchingEngineProcesses(enginePath);
      return processes.length === 1 ? processes : false;
    },
    "one process from candidate Engine binary",
    30_000,
  );
  assert.ok(engine, "native Engine PID identified by its executable command path");
  await mainPage.getByTestId("orvlet-engine-card").waitFor();
  const footprintText = await mainPage.getByTestId("orvlet-engine-card").innerText();
  const footprintBytes = parseEngineFootprint(footprintText);
  report.engine = {
    pid: engine.pid,
    command: engine.command,
    executablePath: enginePath,
    executableSha256: report.build.engineBinarySha256,
    footprintBytesApprox: footprintBytes,
    modelLoaded: false,
  };
  await checkpoint("native Engine started through Settings");

  await mainPage.getByTestId("settings-page").getByTestId("workspace-help-menu-trigger").click();
  await mainPage.getByTestId("workspace-help-menu-resource-manager").click();
  resourcePage = await resourceManagerPage(app, report, logs, waitFor);
  resourcePage.setDefaultTimeout(30_000);
  const cpuTab = resourcePage.getByTestId("resource-manager-tab-cpu");
  await cpuTab.waitFor();
  const cpu = await readEngineRow(resourcePage, "cpu", engine.pid, waitFor);
  assert.equal(await cpuTab.getAttribute("data-state"), "active");
  await resourcePage.screenshot({ path: join(output, "resource-manager-cpu.png"), fullPage: true });
  report.cpu = { ...cpu, visibleTab: "CPU", hostSampled: true, processCommand: engine.command };
  await checkpoint("real Resource Manager CPU row observed");

  await resourcePage.getByTestId("resource-manager-tab-memory").click();
  const memory = await readEngineRow(resourcePage, "memory", engine.pid, waitFor);
  const residentBytes = await engineResidentBytes(engine.pid);
  const expectedDisplay = formatResourceBytes(Math.max(residentBytes, footprintBytes ?? 0));
  assert.equal(
    memory.value,
    expectedDisplay,
    "Memory is the larger of Host RSS and Engine footprint",
  );
  await resourcePage.screenshot({
    path: join(output, "resource-manager-memory.png"),
    fullPage: true,
  });
  report.memory = {
    ...memory,
    hostResidentBytes: residentBytes,
    nativeFootprintBytesApprox: footprintBytes,
    expectedDisplay,
  };
  report.checks.push({
    name: "Memory showed the Engine PID with the max of Host RSS and native footprint.",
    passed: true,
  });
  await checkpoint("real Resource Manager Memory row matched RSS/footprint");

  await verifyGpuMonitorRows({ resourcePage, report, output, waitFor });
  report.samplerProcessObservations.gpuWhileWindowOpen = await observeGpuSamplerProcesses(3_500);
  assert.ok(
    report.samplerProcessObservations.gpuWhileWindowOpen.length > 0,
    "Main ran actual local ioreg sampling while the Resource Manager window was open",
  );
  await checkpoint("GPU readings matched independent local OS identity and capacity checks");

  await resourcePage.getByTestId("resource-manager-tab-memory").click();
  assert.equal(
    await resourcePage.getByTestId("resource-manager-tab-memory").getAttribute("data-state"),
    "active",
  );
  await readEngineRow(resourcePage, "memory", engine.pid, waitFor);
  await resourcePage.locator('[data-process-name="Orvlet Engine"]').waitFor({ state: "visible" });
  await mainPage.bringToFront();
  await mainPage.getByTestId("orvlet-engine-stop").click();
  await mainPage.getByTestId("orvlet-engine-start").waitFor({ timeout: 60_000 });
  await waitFor(
    async () => (await matchingEngineProcesses(enginePath)).length === 0,
    "normal Engine Stop",
    30_000,
  );
  const engineRow = resourcePage.locator('[data-process-name="Orvlet Engine"]');
  let absentPolls = 0;
  const stoppedSamples = [];
  await waitFor(
    async () => {
      await new Promise((done) => setTimeout(done, 1_100));
      const snapshot = await resourcePage.evaluate(() => window.resourceManager.getSnapshot());
      const absent = !snapshot.processes.some((process) => process.pid === engine.pid);
      const previous = stoppedSamples.at(-1);
      if (absent && (await engineRow.count()) === 0 && (!previous || snapshot.sampledAt > previous)) {
        stoppedSamples.push(snapshot.sampledAt);
        absentPolls += 1;
      } else {
        absentPolls = 0;
        stoppedSamples.length = 0;
      }
      return absentPolls >= 2;
    },
    "Engine row absent from successive real snapshots",
    15_000,
  );
  await resourcePage.screenshot({
    path: join(output, "resource-manager-engine-stopped.png"),
    fullPage: true,
    animations: "disabled",
  });
  report.stopped = { normalSettingsStop: true, pid: engine.pid, processExited: true, absentPolls, stoppedSamples };
  report.checks.push({
    name: "Normal Stop exited the Engine and successive snapshots removed its row.",
    passed: true,
  });
  await checkpoint("normal Engine Stop removed the row from the open window");

  const activeSamplers = await observeHostProcessTable(5_000);
  report.samplerProcessObservations.whileWindowOpen = activeSamplers;
  assert.ok(
    activeSamplers.length > 0,
    "Host's actual process-table ps command was observed while the window was open",
  );
  await resourcePage.keyboard.press("Meta+W").catch(() => {});
  await waitFor(() => resourcePage.isClosed(), "actual Resource Manager window close", 5_000).catch(
    async () => {
      await resourcePage.close();
      await waitFor(() => resourcePage.isClosed(), "Resource Manager close", 5_000);
      report.windowCloseMethod = "Playwright closed the actual Electron BrowserWindow";
    },
  );
  report.windowCloseMethod ??= "macOS Meta+W on the actual Resource Manager window";
  const afterClose = await observeHostProcessTable(3_500);
  const gpuAfterClose = await observeGpuSamplerProcesses(3_500);
  report.samplerProcessObservations.afterWindowClose = afterClose;
  report.samplerProcessObservations.gpuAfterWindowClose = gpuAfterClose;
  assert.deepEqual(afterClose, [], "Host stopped ps sampling after the Resource Manager closed");
  assert.deepEqual(
    gpuAfterClose,
    [],
    "Main stopped ioreg sampling after the Resource Manager closed",
  );
  report.checks.push({
    name: "Closing the actual window stopped Host and GPU samplers.",
    passed: true,
  });
  await checkpoint("Resource Manager close stopped Host process-table sampling");

  assert.deepEqual(report.pageErrors, []);
  assert.deepEqual(fakeModel.turnRequests, [], "no scripted model turn was sent");
  const buildAfter = await verifySystemMonitorBuild({ sourceRoot, desktopPath });
  assert.deepEqual(
    buildAfter.sourceHashes,
    report.build.sourceHashes,
    "guarded sources stayed byte-identical during the run",
  );
  assert.deepEqual(
    buildAfter.buildAssetHashes,
    report.build.buildAssetHashes,
    "all main/preload/renderer/Engine assets stayed byte-identical during the run",
  );
  report.buildAfter = {
    buildCommitId: buildAfter.buildCommitId,
    sourceFiles: Object.keys(buildAfter.sourceHashes).length,
    assets: Object.keys(buildAfter.buildAssetHashes).length,
    rendererAssets: buildAfter.rendererAssetsHashed,
    sourceHashesUnchanged: true,
    buildAssetHashesUnchanged: true,
  };
  report.passed = true;
  await checkpoint("passed");
}

try {
  await runAcceptance();
} catch (error) {
  report.failure = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  for (const page of app?.windows() ?? []) {
    if (!page.isClosed())
      await page
        .screenshot({
          path: join(output, `failure-${page === resourcePage ? "resource-manager" : "main"}.png`),
          fullPage: true,
        })
        .catch(() => {});
  }
  await checkpoint("failed");
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  if (app) {
    if (
      mainPage &&
      !mainPage.isClosed() &&
      (await mainPage
        .getByTestId("orvlet-engine-stop")
        .count()
        .catch(() => 0))
    ) {
      await mainPage
        .getByTestId("orvlet-engine-stop")
        .click()
        .catch(() => {});
      await waitFor(
        async () => (await matchingEngineProcesses(enginePath)).length === 0,
        "Engine cleanup",
        15_000,
      ).catch(() => {});
    }
    const child = app.process();
    await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
    await waitFor(
      () => child.exitCode !== null || child.signalCode !== null,
      "Electron cleanup",
      15_000,
    ).catch(() => {});
    await app.close().catch(() => {});
    killAppGroup(appPid);
  }
  await writeFile(join(output, "desktop.log"), logs.join("\n")).catch(() => {});
  await fakeModel.close().catch(() => {});
  await fixture.cleanup().catch(() => {});
  await checkpoint(report.passed ? "passed" : "finished cleanup");
}
if (!report.passed) process.exitCode = 1;
