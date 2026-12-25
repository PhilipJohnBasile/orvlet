// Source Electron acceptance for specs/browser-use.md, "Browser subagent and /browser". An
// isolated profile and scripted local provider exercise the shipped command, real child runtime,
// permission UI, BrowserControlPort and actual in-app browser against a localhost page.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import {
  BROWSER_SUBAGENT_MARKER,
  BROWSER_SUBAGENT_TOOL_NAMES,
  createBrowserSubagentModel,
} from "./browser-subagent-model.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const electronRequire = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = electronRequire("playwright-core");
const pageHtml = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Browser subagent fixture</title>
<h1>Before click</h1><button type="button" onclick="document.querySelector('h1').textContent='After click'">Change heading</button></html>`;
const pageServer = createServer((_request, response) => {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(pageHtml);
});
await new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`;
const flow = await createBrowserSubagentModel(pageUrl);
const model = flow.model;
const fixture = await createAcpHome(model.port, undefined, {
  modelProperties: {
    promptProfile: "full",
    contextWindow: 200000,
    inputFormat: { supportsText: true, supportsImage: true },
  },
});
const directory = fixture.home;
const realDirectory = await realpath(directory);
const output =
  process.env.ORVLET_FIXTURE_OUTPUT ||
  (await mkdtemp(join(tmpdir(), "orvlet-browser-subagent-e2e-")));
await mkdir(output, { recursive: true });
const settingsPath = join(directory, ".orvlet/v2/setting.json");
await writeFile(
  settingsPath,
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    computerUseEnabled: false,
    browserUseChromeEnabled: false,
    voiceWakeWordEnabled: false,
    voiceConversationApprovals: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [
      { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
    ],
    recentProjects: [fixture.workspace],
  }),
);

const report = {
  directory,
  output,
  pageUrl,
  checks: [],
  errors: [],
  logs: [],
  passed: false,
  phase: "prepared",
};
let app;
let page;
let pid;
let watchdog;
function kill() {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}
process.once("exit", kill);
async function writeReport() {
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
}
async function phase(name) {
  report.phase = name;
  console.log("phase:", name);
  await writeReport();
}
async function waitFor(read, label, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}`);
}
async function send(text) {
  const composer = page.getByTestId("v4-composer-input");
  await composer.click();
  await composer.fill(text);
  await page.getByTestId("v4-composer-send").click();
}
async function approveWhileRunning(timeout = 180_000) {
  const end = Date.now() + timeout;
  const approvalBadges = new Set();
  let approvals = 0;
  while (Date.now() < end) {
    const final = page.getByText(/BROWSER_SUBAGENT_E2E_(?:COMPLETE|FAILED)/u).last();
    if (await final.count()) {
      return {
        approvals,
        approvalBadges: [...approvalBadges],
        finalText: await final.innerText(),
      };
    }
    const badges = page.locator('[data-interaction-origin-badge="subagent"]');
    if (await badges.count()) {
      const label = await badges.last().getAttribute("title");
      if (label) approvalBadges.add(label);
    }
    const option = page
      .getByTestId("permission-panel")
      .locator('[data-permission-option-kind="allowOnce"]');
    if (await option.count()) {
      const siteOption = page.getByTestId("permission-panel").getByText(/Allow browser steps on /u);
      assert.equal(await siteOption.count(), 0, "a subagent ask must not offer a per-site grant");
      await option.first().focus();
      await option.first().press("Enter");
      approvals += 1;
      await delay(200);
    }
    await delay(100);
  }
  throw new Error("Timed out waiting for the browser subagent result");
}

try {
  await phase("launch");
  app = await _electron.launch({
    executablePath: electronRequire("electron"),
    args: ["--use-mock-keychain", join(root, "packages/desktop")],
    env: {
      ...fixture.env,
      ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1",
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(realDirectory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(realDirectory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet browser subagent ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 60_000,
  });
  pid = app.process().pid;
  report.pid = pid;
  app.process().stdout.on("data", (chunk) => report.logs.push(String(chunk).slice(0, 400)));
  app.process().stderr.on("data", (chunk) => report.logs.push(String(chunk).slice(0, 400)));
  page = await app.firstWindow();
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => report.errors.push(error.message));
  watchdog = setTimeout(() => {
    report.failure = `watchdog during ${report.phase}`;
    void writeReport().finally(() => {
      kill();
      process.exit(124);
    });
  }, 300_000);

  await phase("browser-subagent");
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
  await page.getByTestId("side-pane-toggle").filter({ visible: true }).first().click();
  await send(
    `/browser ${pageUrl} Inspect the DOM snapshot, click the Change heading button, and verify the heading becomes After click. ${BROWSER_SUBAGENT_MARKER}`,
  );
  const approval = await approveWhileRunning();
  report.approvals = approval.approvals;
  report.subagentApprovalLabels = approval.approvalBadges;
  report.finalText = approval.finalText;
  assert.match(approval.finalText, /BROWSER_SUBAGENT_E2E_COMPLETE/u, approval.finalText);
  await waitFor(
    async () => report.subagentApprovalLabels.length > 0,
    "browser permission labelled with subagent origin",
    5_000,
  );
  assert.ok(
    report.subagentApprovalLabels.includes("Request from subagent: browser"),
    JSON.stringify(report.subagentApprovalLabels),
  );

  assert.ok(flow.parentDelegated, "the /browser command delegated to the Agent tool");
  assert.ok(flow.browserRequests.length > 0, "a child runtime requested the Browser Use tool");
  assert.equal(
    flow.skillCalls,
    3,
    "the child loaded both skills and verified their returned content",
  );
  assert.equal(
    flow.browserStep,
    8,
    `browser child completed all calls; step=${flow.browserStep}, failure=${flow.browserFailure ?? "none"}`,
  );
  assert.equal(flow.browserFailure, undefined, flow.browserFailure);
  assert.equal(flow.browserObservations.targetTab?.url, pageUrl);
  assert.match(flow.browserObservations.beforeSnapshot, /Before click/u);
  assert.match(flow.browserObservations.beforeSnapshot, /Change heading/u);
  assert.match(flow.browserObservations.afterSnapshot, /After click/u);
  assert.ok(
    flow.browserToolCalls.some((call) => call.title === "Read the target tab's DOM snapshot"),
  );
  assert.ok(
    flow.browserToolCalls.some(
      (call) => call.title === "Click the snapshot-proven button and read the result",
    ),
  );
  assert.ok(
    flow.browserToolSets.every(
      (names) => names.join(",") === BROWSER_SUBAGENT_TOOL_NAMES.join(","),
    ),
    `browser child tools were: ${flow.browserToolSets.map((names) => names.join(",")).join("; ")}`,
  );
  report.checks.push(
    "/browser expanded to its bundled command and delegated through the Agent tool",
  );
  report.checks.push(
    "The browser child loaded both declared browser skills and had only browser and coordinator tools",
  );
  report.checks.push(
    "The subagent permission showed its browser profile and offered no per-site grant",
  );
  report.checks.push(
    `The child observed Before click, clicked Change heading, then observed After click at ${pageUrl}`,
  );
  const toolNames = (body) => (body.tools ?? []).map((tool) => tool.function?.name).filter(Boolean);
  report.modelEvidence = {
    parentToolNames: [...new Set(flow.parentRequests.flatMap(toolNames))].sort(),
    parentRequests: flow.parentRequests.length,
    browserRequests: flow.browserRequests.length,
    browserCalls: flow.browserToolCalls.map(({ title }) => title),
  };
  report.browserObservations = flow.browserObservations;
  await page.screenshot({ path: join(output, "browser-subagent.png") });
  report.passed = true;
  await phase("passed");
} catch (error) {
  if (app) {
    report.electronDiagnostics = await Promise.race([
      app
        .evaluate(({ app: electronApp, BrowserWindow }) => ({
          ready: electronApp.isReady(),
          appPath: electronApp.getAppPath(),
          windows: BrowserWindow.getAllWindows().map((window) => ({
            title: window.getTitle(),
            visible: window.isVisible(),
            destroyed: window.isDestroyed(),
          })),
        }))
        .catch((diagnosticError) => ({ error: String(diagnosticError) })),
      delay(5_000).then(() => ({ timedOut: true })),
    ]);
    report.electronProcess = {
      exitCode: app.process().exitCode,
      signalCode: app.process().signalCode,
    };
    const logDirectory = join(directory, ".orvlet/v2/logs");
    const logNames = await readdir(logDirectory).catch(() => []);
    report.startupLogs = Object.fromEntries(
      await Promise.all(
        logNames
          .filter((name) => name.endsWith(".log"))
          .map(async (name) => [
            name,
            (await readFile(join(logDirectory, name), "utf8").catch(() => "")).slice(-12_000),
          ]),
      ),
    );
  }
  report.failure =
    error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
  if (page) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  await writeReport();
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  if (app) {
    const quit = app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
    await Promise.race([quit, delay(5_000)]);
  }
  kill();
  pageServer.close();
  await model.close();
  await writeFile(join(output, "electron-logs.txt"), report.logs.join(""));
  await writeReport();
  await fixture.cleanup();
  console.log(
    JSON.stringify(
      { passed: report.passed, checks: report.checks, failure: report.failure ?? null, output },
      null,
      2,
    ),
  );
}
