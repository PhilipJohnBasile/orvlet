// Actual packaged Settings, Host service and exact local checkpoint; synthetic profile only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join, resolve } from "node:path";
import { connect } from "node:net";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./fixtures/desktop-acceptance-helpers.mjs";
import {
  fillTextTaskInput,
  evaluateTextTask,
  collectTextTaskTraces,
  verifyFrozenBertIdentity,
} from "./fixtures/bert-task-acceptance-helpers.mjs";

const output = resolve(process.env.ORVLET_BERT_OUTPUT ?? "");
const executable = process.env.ORVLET_PACKAGED_EXECUTABLE;
const checkpoint = process.env.ORVLET_BERT_CHECKPOINT;
assert.ok(
  process.env.ORVLET_BERT_OUTPUT && executable && checkpoint,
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
const referencePath = resolve(
  process.env.ORVLET_BERT_REFERENCE ?? "/private/tmp/orvlet-bert-tasks-20261007/reference.json",
);
const reference = JSON.parse(await readFile(referencePath, "utf8"));
const classification = reference.cases.every((item) => item.task === "classify");
const discriminator = reference.cases.every((item) => item.task === "detect-replaced");
const selector = `bert-task:${checkpoint}`;
const backgroundAcceptance = process.env.ORVLET_BERT_BACKGROUND !== "0";
const workOffline = process.env.ORVLET_BERT_WORK_OFFLINE === "1";
const report = {
  passed: false,
  sourceCommit: process.env.ORVLET_SOURCE_COMMIT,
  repository: reference.repository,
  revision: reference.revision,
  checkpoint,
  executable,
  executableSha256: await hash(executable),
  referenceSha256: await hash(referencePath),
  fixtureSha256: await hash(new URL(import.meta.url)),
  numericalHelperSha256: await hash(resolve("tests/fixtures/bert-task-acceptance-helpers.mjs")),
  launcherSha256: await hash(resolve("tests/fixtures/desktop-acceptance-helpers.mjs")),
  backgroundAcceptance,
  workOffline,
  cases: [],
  checks: [],
  limitations: [
    "This fixture does not qualify the native folder picker or normal window focus.",
    "Chromium uses --disable-gpu for this fixture. The separate native engine still uses Metal.",
    "Process RSS samples include GPU trace overhead and are not an exact GPU allocation peak.",
    "No other checkpoint, architecture, hardware or public release is qualified.",
  ],
};
await verifyFrozenBertIdentity(reference);
report.artifactHashes = {};
for (const [name, expected] of Object.entries(reference.artifactHashes)) {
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
if (process.env.ORVLET_BERT_REQUIRE_OFFLINE === "1") {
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
    orvletBertTaskModel: selector,
    orvletEngineGpuCapture: true,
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
    JSON.stringify(
      { ...report, peakProcessRssKiB: peakRssKiB, pageErrors, processOutput },
      null,
      2,
    ) + "\n",
  );
async function launch() {
  desktop = await launchDesktop(fixture, "Orvlet text analysis acceptance", {
    backgroundAcceptance,
    chromiumSoftwareRenderer: true,
    packagedExecutable: { path: executable, sha256: report.executableSha256 },
    onApp: (app) => {
      desktop = { app };
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        app.process().kill("SIGKILL");
      }, 180_000);
      for (const stream of ["stdout", "stderr"])
        app.process()[stream]?.on("data", (data) => {
          if (processOutput.reduce((size, item) => size + item.text.length, 0) < 128 * 1024)
            processOutput.push({ stream, text: String(data).slice(0, 16 * 1024) });
        });
      const observe = (page) => page.on("pageerror", (error) => pageErrors.push(error.message));
      app.windows().forEach(observe);
      app.on("window", observe);
      // A clean independent workbench can show its first-run welcome before it renders a composer.
      void waitFor(
        async () => {
          for (const page of app.windows()) {
            const welcome = page.getByRole("button", { name: "Start Orvlet", exact: true });
            if (await welcome.isVisible().catch(() => false)) {
              await welcome.click();
              return true;
            }
            if (await page.getByTestId("v4-composer-input").count().catch(() => 0)) return true;
          }
          return false;
        },
        "first-run welcome or composer",
        25_000,
      ).catch(() => {});
    },
  });
  desktop.page.on("pageerror", (error) => pageErrors.push(error.message));
  await desktop.page.getByTestId("task-settings-button").click();
  await desktop.page.getByTestId("settings-section-nav-modelLibrary").click();
  await desktop.page.getByTestId("model-library-tab-text-analysis").click();
  assert.ok(
    (await desktop.page.getByTestId("text-analysis-checkpoint").textContent()).includes(checkpoint),
  );
}
async function fill(example) {
  await fillTextTaskInput(desktop.page, example);
}
async function rank(example, label) {
  report.cases.push(await evaluateTextTask(desktop.page, example, label, reference));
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
  await desktop.page.getByTestId("model-library-tab-text-analysis").click();
}
try {
  await launch();
  if (workOffline) {
    const refused = await desktop.app.evaluate(async () => {
      try {
        await fetch("http://203.0.113.1:443/", { signal: AbortSignal.timeout(2_000) });
        return "CONNECTED";
      } catch (error) {
        return {
          code: error.code ?? error.cause?.code,
          message: error.cause?.message ?? error.message,
        };
      }
    });
    assert.equal(
      refused.code,
      "EOFFLINE",
      "The application's ordinary Work offline guard must refuse non-loopback",
    );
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
  await armCapture();
  await rank(reference.cases[0], "cold captured checkpoint");
  await desktop.page.screenshot({ path: join(output, "text-analysis-results.png") });
  let capturedRelationship = reference.cases[0].task === "next-sentence";
  for (let index = 1; index < reference.cases.length; index++) {
    const nextRelationship = !classification && !discriminator && !capturedRelationship && reference.cases[index].task === "next-sentence";
    if ((index === 3 && (classification || discriminator)) || nextRelationship) {
      await armCapture();
      if (nextRelationship) capturedRelationship = true;
    }
    await rank(reference.cases[index], `reference ${index + 1}`);
  }
  await engineTab();
  report.afterRepeatedMemory = await desktop.page
    .getByTestId("engine-monitor-memory")
    .textContent();
  await desktop.page.getByTestId("engine-monitor-request-gpu-trace").waitFor();
  report.traceAssociation = await desktop.page
    .getByTestId("engine-monitor-request")
    .filter({ has: desktop.page.getByTestId("engine-monitor-request-gpu-trace") })
    .textContent();
  await desktop.page.getByTestId("model-library-tab-text-analysis").click();
  assert.equal(
    await desktop.page.getByTestId("text-analysis-results").count(),
    0,
    "leaving discards transient results",
  );
  await fill(
    classification || discriminator
      ? reference.cases.at(-1)
      : reference.cancellationCase ?? {
          task: "fill-mask",
          text: "city ".repeat(495) + "[MASK] ".repeat(8) + ".",
          top_k: 50,
        },
  );
  await desktop.page.getByRole("button", { name: "Run prediction", exact: true }).click();
  const stop = desktop.page.getByRole("button", { name: "Stop prediction", exact: true });
  await stop.waitFor();
  await stop.click();
  await desktop.page.getByRole("button", { name: "Run prediction", exact: true }).waitFor();
  assert.equal(await desktop.page.getByTestId("text-analysis-results").count(), 0);
  await engineTab();
  await waitFor(
    async () =>
      (await desktop.page.getByTestId("engine-monitor-request").allTextContents()).some(
        (text) => text.includes("/v1/encoder/predict") && text.includes("cancelled"),
      ),
    "native prediction cancellation cleanup",
  );
  report.cancellation = (
    await desktop.page.getByTestId("engine-monitor-request").allTextContents()
  ).find((text) => text.includes("/v1/encoder/predict") && text.includes("cancelled"));
  await desktop.page.getByTestId("model-library-tab-text-analysis").click();
  await rank(reference.cases[0], "repeat after cancellation");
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
  assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).orvletBertTaskModel, selector);
  await launch();
  assert.equal(
    await desktop.page.getByLabel("Text with missing words", { exact: true }).inputValue(),
    "",
  );
  await rank(reference.cases[0], "same-profile cold restart");
  report.checks.push(
    "Checkpoint preserved across a normal app quit/relaunch of the same isolated profile",
  );
  assert.equal(await quitDesktop(desktop.app), 0);
  desktop = undefined;
  report.traces = await collectTextTaskTraces(join(output, "traces"), output, hash);
  assert.ok(report.traces.length > 0);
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
  if (desktop?.app)
    report.startupState = await Promise.race([
      desktop.app
        .evaluate(({ app }) => ({ ready: app.isReady(), metrics: app.getAppMetrics() }))
        .catch((error) => ({ diagnosticError: String(error) })),
      new Promise((done) =>
        setTimeout(() => done({ diagnosticError: "Main diagnostic timed out" }), 2_000),
      ),
    ]);
  if (desktop?.app)
    report.windows = await Promise.race([
      desktop.app
        .evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().map((window) => ({
            url: window.webContents.getURL(),
            loading: window.webContents.isLoading(),
          })),
        )
        .catch(() => []),
      new Promise((done) => setTimeout(() => done([]), 2_000)),
    ]);
  if (desktop?.app)
    report.windowText = await Promise.all(
      desktop.app.windows().map((page) =>
        page
          .locator("body")
          .innerText({ timeout: 2_000 })
          .catch(() => "unreadable"),
      ),
    );
  await retain();
  if (desktop?.page)
    await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  throw error;
} finally {
  if (watchdog) clearTimeout(watchdog);
  if (sampler) clearInterval(sampler);
  if (desktop?.app) await quitDesktop(desktop.app).catch(() => {});
}
