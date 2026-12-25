// Actual Electron acceptance for row 858's per-task Economy/Standard/Priority selection. A scripted model on
// loopback records OpenAI-compatible request bodies; the fixture makes no external model calls.
import { exactSendFailureBanner } from "./task-send-banner.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAcpHome,
  startFakeModel,
} from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchWave20Desktop, waitFor } from "./wave20-editor-library-helpers.mjs";
import { verifyTaskTierBuild } from "./wave20-task-tier-helpers.mjs";

assert.equal(process.platform, "darwin", "This acceptance fixture is scoped to macOS");
assert.equal(
  process.arch,
  "arm64",
  "This acceptance fixture requires the qualified Apple Silicon build",
);

const root = fileURLToPath(new URL("../../", import.meta.url));
const sourceRoot = resolve(process.env.ORVLET_WAVE20_SOURCE_ROOT ?? root);
const desktopPath = resolve(
  process.env.ORVLET_WAVE20_DESKTOP_DIR ?? join(sourceRoot, "packages/desktop"),
);
const output = resolve(
  process.env.ORVLET_FIXTURE_OUTPUT ?? (await mkdtemp(join(tmpdir(), "orvlet-wave20-fast-mode-"))),
);
await mkdir(output, { recursive: true });

const markerTexts = [
  "WAVE20_ECONOMY_DRAFT_FIRST",
  "WAVE20_ECONOMY_RESUMED",
  "WAVE20_STANDARD",
  "WAVE20_PRIORITY",
  "WAVE20_SEPARATE_INHERITED",
  "WAVE20_ORIGINAL_PRIORITY",
];
const savedServiceTier = "default";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const model = await startFakeModel([], {
  respond(body) {
    const serialized = JSON.stringify(body.messages ?? []);
    const marker = markerTexts.findLast((text) => serialized.includes(text));
    return marker ? { text: [`Loopback fixture completed ${marker}.`] } : undefined;
  },
});
const fixture = await createAcpHome(model.port, undefined, {
  apiExtra: { requestOptions: { serviceTier: savedServiceTier } },
});
// Each disposable app owns its Playwright debugging port, including during the restart gate.
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const providerConfigPath = join(fixture.home, ".orvlet/v2/provider_config.json");
const settingsPath = join(fixture.home, ".orvlet/v2/setting.json");
await writeFile(
  settingsPath,
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    computerUseEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [
      { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
    ],
    recentProjects: [fixture.workspace],
  }),
);

const report = {
  row: 858,
  scope:
    "Actual unpackaged macOS Electron UI, real per-task Economy/Standard/Priority persistence and resume, and loopback OpenAI-compatible request bodies.",
  limitations: [
    "The model server is a keyless scripted loopback fixture. No external inference, provider account, model capacity, billing, response-speed, or entitlement is tested.",
    "The fixture qualifies explicit task-local Economy, Standard and Priority request selection; it does not measure actual provider speed, discounts or capacity.",
    "This is an unpackaged Electron source-build acceptance, not an installed, signed, notarized, or released-package gate.",
  ],
  output,
  home: fixture.home,
  workspace: fixture.workspace,
  providerConfigPath,
  savedServiceTier,
  phase: "prepared",
  checks: [],
  requests: [],
  pageErrors: [],
  consoleDiagnostics: [],
  providerConfigHashes: [],
  appLaunches: 0,
  passed: false,
};

let app;
let page;
let appPid;

function killAppGroup() {
  if (!appPid) return;
  try {
    process.kill(-appPid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") {
      try {
        process.kill(appPid, "SIGKILL");
      } catch (fallbackError) {
        if (fallbackError.code !== "ESRCH") throw fallbackError;
      }
    }
  }
}

process.once("exit", killAppGroup);
const watchdog = setTimeout(killAppGroup, 300_000);

async function checkpoint(phase) {
  report.phase = phase;
  await writeFile(join(output, "run.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`wave20 fast-mode phase: ${phase}`);
}

async function launch() {
  app = await launchWave20Desktop({
    fixture,
    sourceRoot,
    desktopPath,
    name: "Wave 20 fast-mode acceptance",
  });
  appPid = app.process().pid;
  page = await waitFor(
    async () => {
      for (const candidate of app.windows()) {
        if (
          await candidate
            .getByTestId("v4-composer-input")
            .count()
            .catch(() => 0)
        ) {
          return candidate;
        }
      }
      return false;
    },
    "real desktop task composer",
    60_000,
  );
  report.appLaunches += 1;
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  page.on("console", (message) => {
    if (["warning", "error"].includes(message.type()) && report.consoleDiagnostics.length < 100) {
      report.consoleDiagnostics.push({ type: message.type(), text: message.text().slice(0, 2000) });
    }
  });
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
}

async function quit() {
  if (!app) return;
  const child = app.process();
  await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
  await waitFor(
    () => child.exitCode !== null || child.signalCode !== null,
    "clean Electron shutdown",
    30_000,
  );
  assert.equal(child.exitCode, 0, "source Electron exits cleanly");
  await app.close().catch(() => {});
  killAppGroup();
  app = undefined;
  page = undefined;
  appPid = undefined;
}

const pane = () =>
  page.locator("[data-session-id]").filter({ has: page.getByTestId("v4-composer-input") });
const taskRow = (sessionId) => page.locator(`[data-task-item-key*="${sessionId}"]`).first();
const fastModeButton = () => page.getByTestId("v4-composer-fast-mode");

async function readProviderConfigHash() {
  return sha256(await readFile(providerConfigPath));
}

async function assertProviderConfigUnchanged(phase) {
  const current = await readProviderConfigHash();
  report.providerConfigHashes.push({ phase, sha256: current });
  assert.equal(
    current,
    report.providerConfigInitialHash,
    "Fast mode never rewrites provider config",
  );
}

// Control grouping: the tier selector now lives in the composer's Options popover; its
// innerText only reads while the popover is open.
async function openComposerOptions() {
  if (!(await fastModeButton().isVisible().catch(() => false))) {
    await page.getByTestId("v4-composer-options").click();
    await fastModeButton().waitFor();
  }
}

async function setTier(label) {
  await openComposerOptions();
  const button = fastModeButton();
  await button.waitFor();
  await button.click();
  await page.getByRole("option", { name: label, exact: true }).click();
  await waitFor(async () => (await button.innerText()).includes(label), `Task tier ${label}`);
  await assertProviderConfigUnchanged(`tier-${label}`);
}

async function submit(text) {
  const composer = page.getByTestId("v4-composer-input");
  await composer.fill(text);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
}

async function submitAndCheckTier(marker, expectedTier) {
  const before = model.turnRequests.length;
  await submit(`${marker}: reply with the scripted local fixture response.`);
  const request = await waitFor(
    async () => {
      const request = model.turnRequests
        .slice(before)
        .find((body) => JSON.stringify(body.messages ?? []).includes(marker));
      if (request) return request;
      if (await page.getByText(exactSendFailureBanner).count()) {
        throw new Error(`Task creation failed before loopback request for ${marker}`);
      }
      return false;
    },
    `loopback request containing ${marker}`,
    60_000,
  );
  assert.equal(request.service_tier, expectedTier, `${marker} uses the expected HTTP tier`);
  const reply = `Loopback fixture completed ${marker}.`;
  await page.getByText(reply, { exact: true }).waitFor({ timeout: 45_000 });
  report.requests.push({ marker, service_tier: request.service_tier });
  await assertProviderConfigUnchanged(`request-${marker}`);
  return request;
}

async function activeSessionId() {
  return pane().getAttribute("data-session-id");
}

try {
  report.providerConfigInitialHash = await readProviderConfigHash();
  report.providerConfigHashes.push({ phase: "initial", sha256: report.providerConfigInitialHash });
  report.build = await verifyTaskTierBuild({ sourceRoot, desktopPath });
  await checkpoint("supervised build identity, source pins, and provider baseline verified");

  await launch();
  await waitFor(async () => (await fastModeButton().count()) === 1, "initial task tier selector");
  await openComposerOptions();
  assert.match(await fastModeButton().innerText(), /Provider setting/u);
  await setTier("Economy");
  await submitAndCheckTier(markerTexts[0], "flex");
  const sessionId = await waitFor(async () => {
    const id = await activeSessionId();
    return id && id !== "draft" ? id : false;
  }, "first persisted task session id");
  report.sessionId = sessionId;
  await waitFor(() => taskRow(sessionId).count(), "persisted task row");
  report.checks.push({
    name: "Economy selected in draft applies before the first task request.",
    passed: true,
  });
  await page.screenshot({ path: join(output, "task-economy.png"), fullPage: true });
  await quit();
  await assertProviderConfigUnchanged("after-first-app-exit");

  await launch();
  await waitFor(() => taskRow(sessionId).count(), "same task after app relaunch");
  await taskRow(sessionId).click();
  await waitFor(async () => (await activeSessionId()) === sessionId, "exact original task resumed");
  await openComposerOptions();
  await waitFor(
    async () => (await fastModeButton().innerText()).includes("Economy"),
    "persisted Economy restored",
  );
  await submitAndCheckTier(markerTexts[1], "flex");
  report.checks.push({
    name: "Economy survives clean app restart and task resume before the next request.",
    passed: true,
  });

  await setTier("Standard");
  await submitAndCheckTier(markerTexts[2], "default");
  report.checks.push({
    name: "Explicit Standard uses default tier on the same task.",
    passed: true,
  });
  await setTier("Priority");
  await submitAndCheckTier(markerTexts[3], "priority");
  report.checks.push({
    name: "Explicit Priority uses priority tier on the same task.",
    passed: true,
  });
  await page.screenshot({ path: join(output, "task-priority.png"), fullPage: true });

  await submit("/new");
  await waitFor(async () => (await activeSessionId()) === "draft", "separate new-task draft");
  await openComposerOptions();
  assert.match(await fastModeButton().innerText(), /Provider setting/u);
  await submitAndCheckTier(markerTexts[4], savedServiceTier);
  const separateSessionId = await waitFor(async () => {
    const id = await activeSessionId();
    return id && id !== "draft" ? id : false;
  }, "separate persisted task session id");
  assert.notEqual(separateSessionId, sessionId);
  report.separateSessionId = separateSessionId;
  report.checks.push({
    name: "Second task independently inherits saved provider default.",
    passed: true,
  });
  await page.screenshot({ path: join(output, "separate-task-inherited.png"), fullPage: true });
  await taskRow(sessionId).click();
  await waitFor(async () => (await activeSessionId()) === sessionId, "original task reselected");
  await openComposerOptions();
  await waitFor(
    async () => (await fastModeButton().innerText()).includes("Priority"),
    "original task retains Priority",
  );
  await submitAndCheckTier(markerTexts[5], "priority");
  report.checks.push({
    name: "Returning to original task retains its independent Priority selection.",
    passed: true,
  });

  assert.equal(
    model.turnRequests.length,
    markerTexts.length,
    "only the six scripted task turns ran",
  );
  assert.deepEqual(
    report.requests.map(({ marker }) => marker),
    markerTexts,
  );
  assert.deepEqual(report.pageErrors, []);
  await assertProviderConfigUnchanged("final");
  const finalBuild = await verifyTaskTierBuild({ sourceRoot, desktopPath });
  assert.deepEqual(finalBuild.sourceHashes, report.build.sourceHashes);
  assert.deepEqual(finalBuild.buildAssetHashes, report.build.buildAssetHashes);
  report.passed = true;
  await checkpoint("passed");
} catch (error) {
  report.failure = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
    report.failureText = await page
      .locator("body")
      .innerText()
      .catch(() => "");
    const details = page.getByText("Show details", { exact: true });
    if (await details.count()) {
      await details
        .first()
        .click()
        .catch(() => {});
      report.failureDetailsText = await page
        .locator("body")
        .innerText()
        .catch(() => "");
      await page
        .screenshot({ path: join(output, "failure-details.png"), fullPage: true })
        .catch(() => {});
    }
    report.failureTierText = await fastModeButton()
      .innerText()
      .catch(() => null);
    report.failureSessionId = await activeSessionId().catch(() => null);
  }
  await checkpoint("failed");
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  if (app) {
    const child = app.process();
    await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
    await waitFor(
      () => child.exitCode !== null || child.signalCode !== null,
      "Electron cleanup",
      15_000,
    ).catch(() => {});
    await app.close().catch(() => {});
    killAppGroup();
  }
  await model.close().catch(() => {});
  report.failureProfilePreserved =
    !report.passed && process.env.ORVLET_FIXTURE_PRESERVE_FAILURE === "1";
  if (!report.failureProfilePreserved) await fixture.cleanup().catch(() => {});
  await checkpoint(report.passed ? "passed" : "finished cleanup");
}
