// Actual source Electron acceptance for specs/plugin-surfaces.md, "File viewers". The test starts
// the checked-out desktop build with a private disposable home, an installed local plugin and a
// scripted local provider. The plugin iframe can report only through the real MCP Apps bridge.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  assertPluginFileViewerAcceptanceReceipt,
  preparePluginFileViewerStartupDiagnostic,
  seedPluginFileViewerAcceptancePlugin,
} from "./plugin-file-viewer-acceptance-helpers.mjs";
import {
  createAcpHome,
  startFakeModel,
} from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const execFileAsync = promisify(execFile);
const model = await startFakeModel([{ text: ["The local viewer acceptance task is ready."] }]);
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
const workspace = fixture.workspace;
const pluginName = "table-viewer";
const marketplaceName = "local-viewer-fixture";
const fileName = "viewer-report.csv";
const reportPath = join(workspace, fileName);
const canarySecret = `ghp_${"A".repeat(36)}`;
const fileContent = `label,value\nVIEWER_SAFE_MARKER,42\ncredential,${canarySecret}\n`;
const report = { checks: [], passed: false };
let buildProvenance;
const pluginFileViewerBuildGuardPaths = [
  "packages/ui/src/PreviewPane.tsx",
  "packages/ui/src/plugin-surfaces/OpenWithPluginViewerAction.tsx",
  "packages/ui/src/plugin-surfaces/PluginSurfaceView.tsx",
  "packages/ui/src/artifacts/McpAppView.tsx",
  "packages/ui/src/artifacts/mcpAppBridge.ts",
  "packages/ui/src/plugin-surfaces/pluginSurfaceBridge.ts",
  "packages/services/src/plugins/pluginSurfaces.ts",
  "packages/services/src/plugins/pluginManagementService.ts",
  "packages/desktop/src/main/artifacts/artifactSandboxPolicy.ts",
  "packages/desktop/src/main/artifacts/artifactMountStore.ts",
  "packages/desktop/src/preload/artifactMcpAppBridge.ts",
];
const pageErrors = [];
let app;
let page;
let appPid;
let startupCapture;
let guestId;
let guestUrl;
let networkHits = 0;

function killAppProcessGroup() {
  if (!appPid) return;
  try {
    process.kill(-appPid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

const watchdog = setTimeout(killAppProcessGroup, 240_000);
process.once("exit", killAppProcessGroup);

async function waitFor(read, label, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await read()) return;
    await delay(75);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function writeJson(path, value) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

const trap = createServer((_request, response) => {
  networkHits += 1;
  response.end("blocked network trap");
});
trap.listen(0, "127.0.0.1");
await once(trap, "listening");
const trapUrl = `http://127.0.0.1:${trap.address().port}/should-not-connect`;

async function launchApp() {
  const buildMeta = JSON.parse(
    await readFile(join(root, "packages/desktop/out/metadata/build-meta.json"), "utf8"),
  );
  const head = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
  const builtCommit = (
    await execFileAsync("git", ["rev-parse", "--verify", `${buildMeta.buildCommitId}^{commit}`], {
      cwd: root,
    })
  ).stdout.trim();
  assert.equal(
    builtCommit.slice(0, 8),
    buildMeta.buildCommitId,
    "desktop build commit must resolve in this checkout",
  );
  await execFileAsync("git", ["merge-base", "--is-ancestor", builtCommit, head], { cwd: root });
  await execFileAsync(
    "git",
    ["diff", "--quiet", builtCommit, "--", ...pluginFileViewerBuildGuardPaths],
    { cwd: root },
  );
  buildProvenance = {
    buildCommitId: buildMeta.buildCommitId,
    builtCommit,
    checkoutHead: head,
    guardedSourcePaths: pluginFileViewerBuildGuardPaths,
  };

  await writeFile(join(workspace, fileName), fileContent);
  await seedPluginFileViewerAcceptancePlugin({
    directory,
    marketplaceName,
    pluginName,
    trapUrl,
  });
  await writeJson(join(directory, ".orvlet/v2/setting.json"), {
    chromiumHardwareAcceleration: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [
      { kind: "local", workspacePath: workspace, workspacePurpose: "project" },
    ],
    recentProjects: [workspace],
  });

  const startupDiagnostic = await preparePluginFileViewerStartupDiagnostic({
    checkoutRoot: root,
    directory,
    electronExecutable: require("electron"),
  });

  app = await _electron.launch({
    executablePath: startupDiagnostic.executablePath,
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
    env: {
      ...fixture.env,
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet plugin viewer ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      ...startupDiagnostic.environment,
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 45_000,
  });
  appPid = app.process().pid;
  startupCapture = startupDiagnostic.attach(app);
  try {
    page = await app.firstWindow({ timeout: 30_000 });
  } catch (error) {
    console.error(
      "Electron first-window startup diagnostic:",
      JSON.stringify({
        pid: appPid,
        exitCode: app.process().exitCode,
        signalCode: app.process().signalCode,
        windowCount: app.windows().length,
        ...startupCapture.output,
        unhandledRejectionProbe: await startupCapture.readUnhandledRejections(),
        appLogTail: await startupCapture.readAppLogTail(),
      }),
    );
    throw error;
  }
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
}

async function guest(code) {
  return app.evaluate(
    ({ webContents }, { id, js }) => {
      const contents = webContents.fromId(id);
      if (!contents || contents.isDestroyed()) throw new Error("viewer guest is gone");
      return contents.executeJavaScript(js);
    },
    { id: guestId, js: code },
  );
}

async function findViewerGuest() {
  await waitFor(async () => {
    const record = await app.evaluate(({ webContents }) => {
      const contents = webContents
        .getAllWebContents()
        .find(
          (candidate) =>
            candidate.getType() === "webview" &&
            candidate.getURL().includes("orvlet-artifact://mcp-"),
        );
      return contents ? { id: contents.id, url: contents.getURL() } : null;
    });
    if (!record) return false;
    guestId = record.id;
    guestUrl = record.url;
    return true;
  }, "viewer artifact guest");
}

async function closeApp() {
  if (!app) return;
  const child = app.process();
  void app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
  await waitFor(
    () => child.exitCode !== null || child.signalCode !== null,
    "Electron exit",
    30_000,
  );
  assert.equal(child.exitCode, 0, "source-built Electron exits cleanly");
  killAppProcessGroup();
  appPid = undefined;
  app = undefined;
}

try {
  await launchApp();
  await page.getByTestId("v4-composer-input").fill("Start the local viewer acceptance task.");
  await page.getByTestId("v4-composer-send").click();
  await page
    .getByText("The local viewer acceptance task is ready.", { exact: true })
    .waitFor({ timeout: 30_000 });
  const workspaceItem = page.getByTestId(`workspace-item-${workspace}`);
  await workspaceItem.hover();
  await page.getByRole("button", { name: "Show files", exact: true }).click();

  const fileRow = page.getByRole("treeitem").filter({ hasText: fileName });
  await fileRow.waitFor({ timeout: 30_000 });
  await fileRow.click();
  await page.getByTestId("open-with-plugin-viewer").waitFor({ timeout: 30_000 });
  await page.getByTestId("open-with-plugin-viewer").click();
  try {
    await page.getByTestId("mcp-app-webview").waitFor({ timeout: 12_000 });
  } catch {
    const details = {
      body: (await page.locator("body").innerText()).slice(-5_000),
      appErrors: await page.getByTestId("mcp-app-error").allInnerTexts(),
      sidePaneTabs: await page.locator("[data-side-pane-tab-id]").allInnerTexts(),
    };
    console.log("Plugin viewer mount diagnostic:", JSON.stringify(details));
    await page.screenshot({
      path: join(directory, "plugin-file-viewer-debug.png"),
      fullPage: true,
    });
    throw new Error("The clicked plugin viewer did not mount its sandbox webview");
  }
  await findViewerGuest();

  assert.match(
    guestUrl,
    /^orvlet-artifact:\/\/mcp-[a-f0-9]{40}\/[a-f0-9]{64}\/index\.html$/u,
    "viewer is mounted at its isolated artifact origin",
  );
  const hostPage = await guest(`(() => {
    const frame = document.querySelector('#orvlet-mcp-app');
    return {
      protocol: location.protocol,
      frameSandbox: frame?.getAttribute('sandbox') ?? null,
      frameAllow: frame?.getAttribute('allow') ?? null,
      process: typeof process,
      require: typeof require,
      ipcRenderer: typeof ipcRenderer,
      orvlet: typeof window.orvlet,
    };
  })()`);
  assert.equal(hostPage.protocol, "orvlet-artifact:");
  assert.equal(
    hostPage.frameSandbox,
    "allow-scripts allow-forms",
    "plugin content runs in an opaque-origin sandboxed iframe",
  );
  assert.equal(hostPage.frameAllow, "", "the iframe has no browser capabilities delegated");
  for (const privilege of ["process", "require", "ipcRenderer", "orvlet"]) {
    assert.equal(hostPage[privilege], "undefined", `host page exposes no ${privilege}`);
  }

  const suggestion = page.getByTestId("mcp-app-suggestion");
  await suggestion.waitFor({ timeout: 30_000 });
  const renderedText = await suggestion.innerText();
  let viewerReceipt;
  try {
    viewerReceipt = JSON.parse(
      renderedText.slice(renderedText.indexOf("{")).replace(/\s*Copy message\s*$/u, ""),
    );
  } catch {
    // The UI adds a "Suggested message:" prefix and a separate copy control; read the bridge text
    // from the rendered paragraph itself, which keeps this assertion independent of toolbar copy.
    const paragraphs = await suggestion.locator("p").allInnerTexts();
    viewerReceipt = JSON.parse(paragraphs.join("\n").replace(/^Suggested message:\s*/u, ""));
  }

  assertPluginFileViewerAcceptanceReceipt({
    canarySecret,
    fileName,
    networkHits,
    viewerReceipt,
    workspace,
  });

  const webContents = await app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .map((contents) => ({ id: contents.id, type: contents.getType(), url: contents.getURL() })),
  );
  assert.equal(
    webContents.some(
      (contents) =>
        contents.url.startsWith("http://127.0.0.1:") && contents.url.includes("should-not-connect"),
    ),
    false,
    "the popup did not create another web contents",
  );
  assert.equal(pageErrors.length, 0, "renderer reported no page errors");
  assert.equal(
    await readFile(reportPath, "utf8"),
    fileContent,
    "opening the viewer did not modify the source file",
  );

  const screenshotPath = join(directory, "plugin-file-viewer-rendered.png");
  await page.screenshot({ path: screenshotPath, fullPage: true });
  report.checks.push(
    "PreviewPane offered and the user clicked the enabled local CSV viewer",
    "real Electron webview mounted the viewer under a dedicated orvlet-artifact MCP host and sandboxed iframe",
    "bridge delivered basename plus redacted text, accepted plugin storage and refused a Bash call",
    "sandbox exposed no Node or Orvlet bridge, blocked loopback fetch and popup, and preserved the file",
  );

  const tabIndex = await page
    .locator("[data-side-pane-tab-id]")
    .evaluateAll((tabs) => tabs.findIndex((tab) => tab.textContent?.includes("Safe Table")));
  assert.ok(tabIndex >= 0, "the opened viewer has a visible side-pane tab");
  await page.locator("[data-side-pane-tab-close]").nth(tabIndex).click();
  await page.getByTestId("mcp-app-webview").waitFor({ state: "detached", timeout: 15_000 });
  await waitFor(
    () =>
      app.evaluate(({ webContents }, id) => {
        const contents = webContents.fromId(id);
        return !contents || contents.isDestroyed();
      }, guestId),
    "closed viewer guest teardown",
  );
  report.checks.push(
    "closing the plugin viewer removed the webview and destroyed its guest WebContents",
  );

  await closeApp();
  report.passed = true;
  console.log(
    "Plugin file viewer receipt:",
    JSON.stringify({
      buildProvenance,
      packaged: false,
      checks: report.checks,
      screenshotPath: join(directory, "plugin-file-viewer-rendered.png"),
    }),
  );
  console.log("PLUGIN_FILE_VIEWER_ACCEPTANCE_PASS");
} finally {
  clearTimeout(watchdog);
  if (app) await closeApp().catch(() => killAppProcessGroup());
  trap.closeAllConnections();
  await new Promise((resolve) => trap.close(() => resolve()));
  await model.close();
  if (process.env.ORVLET_KEEP_PLUGIN_VIEWER_FIXTURE !== "1") await fixture.cleanup();
  process.removeListener("exit", killAppProcessGroup);
}
