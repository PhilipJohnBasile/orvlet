// Actual packaged Settings, Host service and exact local checkpoint; synthetic profile only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir, readdir, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join, resolve } from "node:path";
import { connect } from "node:net";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./fixtures/desktop-acceptance-helpers.mjs";
import { frozenRerankReference, originalRerankScores, validateRerankArtifactNames } from "./fixtures/rerank-acceptance-helpers.mjs";
const output = resolve(process.env.ORVLET_RELEVANCE_OUTPUT ?? "");
const executable = process.env.ORVLET_PACKAGED_EXECUTABLE;
const checkpoint = process.env.ORVLET_RELEVANCE_CHECKPOINT;
assert.ok(
  process.env.ORVLET_RELEVANCE_OUTPUT && executable && checkpoint,
  "Supply an explicit output, packaged app and exact checkpoint",
);
assert.equal(
  await stat(join(output, "run.json")).catch(() => null),
  null,
  "Retain previous receipts; use a fresh output directory",
);
await mkdir(join(output, "traces"), { recursive: true });
const run = promisify(execFile);
async function hash(path) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}
const referencePath = resolve(process.env.ORVLET_RELEVANCE_REFERENCE ??
  "docs/parity-workstreams/receipts/hf2000-and-ai-options-2026-10-07/bert-reference.json");
const reference = JSON.parse(await readFile(referencePath, "utf8"));
const coverageRows = (await readFile("docs/model-coverage/hf2000-2026-10-06/coverage.jsonl", "utf8"))
  .trim().split("\n").map((line) => JSON.parse(line));
const qualification = frozenRerankReference(reference, coverageRows);
const appCases = qualification.cases;
const selector = `bert-reranker:${checkpoint}`;
const backgroundAcceptance = process.env.ORVLET_RELEVANCE_BACKGROUND !== "0";
const workOffline = process.env.ORVLET_RELEVANCE_WORK_OFFLINE === "1";
const gpuCapture = process.env.ORVLET_RELEVANCE_CAPTURE !== "0";
const report = {
  passed: false,
  sourceCommit: process.env.ORVLET_SOURCE_COMMIT,
  repository: reference.repository,
  revision: reference.revision,
  rank: qualification.row.rank,
  activation: qualification.activation,
  scoring: qualification.scoring,
  checkpoint,
  executable,
  executableSha256: await hash(executable),
  referenceSha256: await hash(referencePath),
  fixtureSha256: await hash(new URL(import.meta.url)),
  qualificationHelperSha256: await hash(resolve("tests/fixtures/rerank-acceptance-helpers.mjs")),
  launcherSha256: await hash(resolve("tests/fixtures/desktop-acceptance-helpers.mjs")),
  backgroundAcceptance,
  workOffline,
  gpuCapture,
  omittedReferenceCases: qualification.omittedCases,
  cases: [],
  checks: [],
  limitations: [
    "This fixture does not qualify the native folder picker or normal window focus.",
    "Chromium uses --disable-gpu for this fixture. The separate native engine still uses Metal.",
    "Process RSS samples include GPU trace overhead and are not an exact GPU allocation peak.",
    "No other checkpoint, architecture, hardware or public release is qualified.",
  ],
};
report.artifactHashes = {};
validateRerankArtifactNames(qualification.artifactHashes, await readdir(checkpoint));
for (const [name, expected] of Object.entries(qualification.artifactHashes)) {
  assert.equal((await stat(join(checkpoint, name))).isFile(), true);
  const actual = await hash(join(checkpoint, name));
  assert.equal(actual, expected, `Exact frozen checkpoint changed: ${name}`);
  report.artifactHashes[name] = actual;
}
const bundle = dirname(dirname(dirname(executable)));
report.nativeHelperSha256 = await hash(
  join(bundle, "Contents/Resources/orvlet-engine/orvlet-engine"),
);
report.hardware = {
  cpu: (await run("sysctl", ["-n", "machdep.cpu.brand_string"])).stdout.trim(),
  memoryBytes: Number((await run("sysctl", ["-n", "hw.memsize"])).stdout),
  os: (await run("sw_vers", ["-productVersion"])).stdout.trim(),
  arch: process.arch,
};
if (process.env.ORVLET_RELEVANCE_REQUIRE_OFFLINE === "1") {
  const code = await new Promise((done) => {
    const socket = connect({ host: "203.0.113.1", port: 443 });
    socket.once("error", (error) => {
      socket.destroy();
      done(error.code);
    });
    socket.once("connect", () => {
      socket.destroy();
      done("CONNECTED");
    });
    socket.setTimeout(1_000, () => {
      socket.destroy();
      done("TIMEOUT");
    });
  });
  assert.equal(code, "EPERM", "The process-family offline sandbox must refuse external networking");
  report.offlineProbe = code;
}
const fixture = await createAcpHome(9);
Object.assign(fixture.env, { ORVLET_DATA_BASE_DIR: fixture.home, USERPROFILE: fixture.home });
report.profile = fixture.home;
const settingsPath = join(fixture.home, ".orvlet/v2/setting.json");
await writeFile(
  settingsPath,
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    computerUseEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    companionPetEnabled: false,
    offlineMode: workOffline,
    orvletRerankModel: selector,
    orvletEngineGpuCapture: gpuCapture,
    orvletEngineGpuCaptureDirectory: join(output, "traces"),
    lastWorkspaceSession: [
      { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
    ],
    recentProjects: [fixture.workspace],
  }),
);
let desktop;
let peakRssKiB = 0;
let sampler;
let watchdog;
const pageErrors = [];
const processOutput = [];
const retain = async () =>
  writeFile(
    join(output, "run.json"),
    JSON.stringify({ ...report, peakProcessRssKiB: peakRssKiB, pageErrors, processOutput }, null, 2) + "\n",
  );
async function launch() {
  desktop = await launchDesktop(fixture, "Orvlet relevance acceptance", {
    backgroundAcceptance,
    chromiumSoftwareRenderer: true,
    packagedExecutable: { path: executable, sha256: report.executableSha256 },
    onApp: (app) => {
      desktop = { app };
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => { app.process().kill("SIGKILL"); }, 180_000);
      for (const stream of ["stdout", "stderr"]) app.process()[stream]?.on("data", (data) => {
        if (processOutput.reduce((size, item) => size + item.text.length, 0) < 128 * 1024)
          processOutput.push({ stream, text: String(data).slice(0, 16 * 1024) });
      });
      const observe = (page) => page.on("pageerror", (error) => pageErrors.push(error.message));
      app.windows().forEach(observe);
      app.on("window", observe);
      // A clean independent workbench can show its first-run welcome before it renders a composer.
      void waitFor(async () => {
        for (const page of app.windows()) {
          const welcome = page.getByRole("button", { name: "Start Orvlet", exact: true });
          if (await welcome.isVisible().catch(() => false)) { await welcome.click(); return true; }
          if (await page.getByTestId("v4-composer-input").count().catch(() => 0)) return true;
        }
        return false;
      }, "first-run welcome or composer", 25_000).catch(() => {});
    },
  });
  desktop.page.on("pageerror", (error) => pageErrors.push(error.message));
  await desktop.page.getByTestId("task-settings-button").click();
  await desktop.page.getByTestId("settings-section-nav-modelLibrary").click();
  await desktop.page.getByTestId("model-library-tab-relevance").click();
  assert.ok(
    (await desktop.page.getByTestId("relevance-checkpoint").textContent()).includes(checkpoint),
  );
}
async function fill(query, documents) {
  const page = desktop.page;
  await page.getByLabel("Relevance query", { exact: true }).fill(query);
  while ((await page.getByLabel(/^Relevance document \d+$/).count()) < documents.length)
    await page.getByRole("button", { name: "Add document", exact: true }).click();
  while ((await page.getByLabel(/^Relevance document \d+$/).count()) > documents.length) {
    const count = await page.getByLabel(/^Relevance document \d+$/).count();
    await page.getByRole("button", { name: `Remove document ${count}`, exact: true }).click();
  }
  for (let index = 0; index < documents.length; index++)
    await page
      .getByLabel(`Relevance document ${index + 1}`, { exact: true })
      .fill(documents[index]);
}
async function rank(example, label) {
  await fill(example.query, example.documents);
  const started = performance.now();
  await desktop.page.getByRole("button", { name: "Rank documents", exact: true }).click();
  await desktop.page.getByTestId("relevance-results").waitFor({ timeout: 90_000 });
  const actual = await desktop.page
    .getByTestId("relevance-results")
    .evaluate((section) => ({
      text: section.textContent,
      rows: [...section.querySelectorAll("li")].map((row) => ({
        label: row.querySelector(".font-medium").textContent,
        score: Number(row.querySelector(".tabular-nums").textContent),
        text: row.querySelector(".whitespace-pre-wrap").textContent,
      })),
    }));
  const expectedScores = originalRerankScores(example, qualification.activation);
  const ordered = expectedScores
    .map((score, index) => ({ score, index }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  assert.equal(actual.rows.length, ordered.length);
  for (let rank = 0; rank < ordered.length; rank++) {
    const expected = ordered[rank],
      row = actual.rows[rank];
    assert.equal(row.label, `${rank + 1}. Document ${expected.index + 1}`);
    assert.equal(row.text, example.documents[expected.index]);
    assert.ok(
      Math.abs(row.score - expected.score) <= 0.001,
      `${label}: fixed independent-reference tolerance`,
    );
  }
  assert.ok(actual.text.includes(`${example.promptTokens} pair tokens`));
  report.cases.push({
    label,
    actual,
    referenceLogits: example.logits,
    referenceScores: expectedScores,
    promptTokens: example.promptTokens,
    endToEndMs: performance.now() - started,
  });
  await retain();
}
async function engineTab() {
  await desktop.page.getByTestId("model-library-tab-engine").click();
  await desktop.page.getByTestId("engine-monitor-memory").waitFor();
}
async function armCapture() {
  await engineTab();
  await desktop.page.getByTestId("engine-gpu-capture-arm").click();
  await desktop.page.getByTestId("engine-gpu-capture-cancel").waitFor();
  await desktop.page.getByTestId("model-library-tab-relevance").click();
}
try {
  await launch();
  if (workOffline) {
    const refused = await desktop.app.evaluate(async () => {
      try { await fetch("http://203.0.113.1:443/", { signal: AbortSignal.timeout(2_000) }); return "CONNECTED"; }
      catch (error) { return { code: error.code ?? error.cause?.code, message: error.cause?.message ?? error.message }; }
    });
    assert.equal(refused.code, "EOFFLINE", "The application's ordinary Work offline guard must refuse non-loopback");
    report.workOfflineProbe = refused;
  }
  const helperPid = await waitFor(async () => {
    const value = await run("pgrep", [
      "-P",
      String(desktop.app.process().pid),
      "-f",
      "/orvlet-engine",
    ]).catch(() => null);
    return value?.stdout.trim() ? Number(value.stdout.trim()) : false;
  }, "this app's owned native helper");
  report.helperPid = helperPid;
  sampler = setInterval(() => {
    void run("ps", ["-o", "rss=", "-p", String(helperPid)])
      .then(({ stdout }) => {
        peakRssKiB = Math.max(peakRssKiB, Number(stdout.trim()) || 0);
      })
      .catch(() => {});
  }, 50);
  if (gpuCapture) await armCapture();
  await rank(appCases[0], gpuCapture ? "cold captured checkpoint" : "cold checkpoint");
  await desktop.page.screenshot({ path: join(output, "relevance-results.png") });
  for (let index = 1; index < appCases.length; index++)
    await rank(appCases[index], `reference ${index + 1}`);
  await engineTab();
  report.afterRepeatedMemory = await desktop.page
    .getByTestId("engine-monitor-memory")
    .textContent();
  if (gpuCapture) {
    await desktop.page.getByTestId("engine-monitor-request-gpu-trace").waitFor();
    report.traceAssociation = await desktop.page
      .getByTestId("engine-monitor-request")
      .filter({ has: desktop.page.getByTestId("engine-monitor-request-gpu-trace") })
      .textContent();
  }
  await desktop.page.getByTestId("model-library-tab-relevance").click();
  assert.equal(
    await desktop.page.getByTestId("relevance-results").count(),
    0,
    "leaving discards transient results",
  );
  await fill(
    appCases[0].query,
    Array.from({ length: 64 }, () => appCases[0].documents[0].repeat(5)),
  );
  await desktop.page.getByRole("button", { name: "Rank documents", exact: true }).click();
  const stop = desktop.page.getByRole("button", { name: "Stop ranking", exact: true });
  await stop.waitFor();
  await stop.click();
  await desktop.page.getByRole("button", { name: "Rank documents", exact: true }).waitFor();
  assert.equal(await desktop.page.getByTestId("relevance-results").count(), 0);
  await engineTab();
  await waitFor(
    async () =>
      (await desktop.page.getByTestId("engine-monitor-request").allTextContents()).some(
        (text) => text.includes("/v1/rerank") && text.includes("cancelled"),
      ),
    "native cancellation cleanup",
  );
  report.cancellation = (
    await desktop.page.getByTestId("engine-monitor-request").allTextContents()
  ).find((text) => text.includes("/v1/rerank") && text.includes("cancelled"));
  await desktop.page.getByTestId("model-library-tab-relevance").click();
  await rank(appCases[0], "repeat after cancellation");
  report.checks.push("Actual UI/native cancellation and successful subsequent run");
  for (const width of [320, 450, 680]) {
    await desktop.page.getByTestId("model-library-section").evaluate((element, width) => {
      element.style.width = `${width}px`;
      element.style.maxWidth = "100%";
    }, width);
    const tabs = await desktop.page
      .getByRole("tablist", { name: "Model library" })
      .evaluate((list) => {
        const outer = list.getBoundingClientRect();
        return [...list.querySelectorAll('[role="tab"]')].map((tab) => {
          const rect = tab.getBoundingClientRect();
          return {
            name: tab.textContent,
            width: rect.width,
            height: rect.height,
            inside:
              rect.left >= outer.left - 1 &&
              rect.right <= outer.right + 1 &&
              rect.top >= outer.top - 1 &&
              rect.bottom <= outer.bottom + 1,
          };
        });
      });
    assert.ok(tabs.length === 9 && tabs.some((tab) => tab.name.trim() === "Image analysis"));
    assert.ok(tabs.every((tab) => tab.inside && tab.width > 20 && tab.height >= 28));
    report.checks.push({ width, tabs });
  }
  await desktop.page.getByTestId("model-library-section").evaluate((element) => {
    element.style.width = "";
  });
  clearInterval(sampler);
  sampler = undefined;
  assert.equal(await quitDesktop(desktop.app), 0);
  desktop = undefined;
  assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).orvletRerankModel, selector);
  await launch();
  assert.equal(await desktop.page.getByLabel("Relevance query", { exact: true }).inputValue(), "");
  await rank(appCases[0], "same-profile cold restart");
  report.checks.push(
    "Checkpoint preserved across a normal app quit/relaunch of the same isolated profile",
  );
  assert.equal(await quitDesktop(desktop.app), 0);
  desktop = undefined;
  report.traces = [];
  async function files(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await files(child);
      else
        report.traces.push({
          path: child.slice(output.length + 1),
          bytes: (await stat(child)).size,
          sha256: await hash(child),
        });
    }
  }
  await files(join(output, "traces"));
  if (gpuCapture) assert.ok(report.traces.length > 0);
  else report.limitations.push("App GPU capture was explicitly disabled; accelerator execution requires its separate live trace.");
  assert.equal(pageErrors.length, 0);
  report.passed = true;
  await retain();
  console.log(
    JSON.stringify({
      passed: true,
      cases: report.cases.length,
      traceFiles: report.traces.length,
      peakProcessRssKiB: peakRssKiB,
      output,
    }),
  );
} catch (error) {
  report.failure = String(error.stack ?? error);
  if (desktop?.app) report.startupState = await Promise.race([
    desktop.app.evaluate(({ app }) => ({ ready: app.isReady(), metrics: app.getAppMetrics() })).catch((error) => ({ diagnosticError: String(error) })),
    new Promise((done) => setTimeout(() => done({ diagnosticError: "Main diagnostic timed out" }), 2_000)),
  ]);
  if (desktop?.app) report.windows = await Promise.race([
    desktop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((window) => ({ url: window.webContents.getURL(), loading: window.webContents.isLoading() }))).catch(() => []),
    new Promise((done) => setTimeout(() => done([]), 2_000)),
  ]);
  if (desktop?.app) report.windowText = await Promise.all(desktop.app.windows().map((page) => page.locator("body").innerText({ timeout: 2_000 }).catch(() => "unreadable")));
  await retain();
  if (desktop?.page) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  throw error;
} finally {
  if (watchdog) clearTimeout(watchdog);
  if (sampler) clearInterval(sampler);
  if (desktop?.app) await quitDesktop(desktop.app).catch(() => {});
}
