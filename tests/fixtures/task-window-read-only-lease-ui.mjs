// Real Electron acceptance for specs/task-window-read-only-leases-v153-row-1181.md: an owner
// window and one read-only task window attached to the same Local Host, on an isolated profile with
// a scripted loopback model. Run through scripts/verify-task-window-read-only-lease.mjs.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const model = await startFakeModel([
  { text: ["First answer visible in both windows."] },
  { text: ["Second answer sent from the owner while the viewer is attached."] },
  { text: ["Answer produced in the second owner window."] },
  { text: ["Third answer after the viewer reloaded."] },
]);
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
const workspace = join(directory, "read-only lease project");
const settingsPath = join(directory, ".orvlet/v2/setting.json");
await mkdir(workspace);
await writeFile(
  settingsPath,
  JSON.stringify({
    desktopChromiumHardwareAccelerationEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
    recentProjects: [workspace],
  }),
);
const report = { directory, workspace, checks: [], errors: [], consoleErrors: [], passed: false };
const logs = [];
let app;
let page;
let pid;
const kill = () => {
  if (pid) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
};
const watchdog = setTimeout(kill, 600_000);
process.once("exit", kill);
async function waitFor(read, label, milliseconds = 25_000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    if (await read()) return;
    await delay(75);
  }
  throw Error(`Timed out: ${label}`);
}
const role = (window) => new URL(window.url()).searchParams.get("windowRole");
const viewers = () => app.windows().filter((window) => !window.isClosed() && role(window) === "task");
async function send(text) {
  const input = page.getByTestId("v4-composer-input");
  await input.fill(text);
  await input.press("Escape");
  await page.getByTestId("v4-composer-send").click();
}
try {
  console.log(`Read-only lease acceptance directory: ${directory}`);
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop/out/main/index.js")],
    env: {
      ...fixture.env,
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet read-only lease acceptance ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 180_000,
  });
  pid = app.process().pid;
  app.process().stdout.on("data", (value) => logs.push(String(value)));
  app.process().stderr.on("data", (value) => logs.push(String(value)));
  await waitFor(() => app.windows().some((w) => w.url().startsWith("file:") && role(w) !== "task"), "main window");
  page = app.windows().find((w) => w.url().startsWith("file:") && role(w) !== "task");
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
  await waitFor(() => page.getByTestId("v4-composer-input").isEditable(), "main composer ready");

  await send("Create the task that will be viewed read-only.");
  await page.getByText("First answer visible in both windows.", { exact: true }).waitFor();
  await page.getByTestId("workspace-more-button").click();
  await page.getByRole("menuitem", { name: "Open in new window", exact: true }).click();
  await waitFor(() => viewers().length === 1, "one task window");
  let viewer = viewers()[0];
  viewer.on("pageerror", (error) => report.errors.push(error.message));
  viewer.on("console", (message) => {
    if (message.type() === "error") report.consoleErrors.push(message.text());
  });
  await viewer.getByText("First answer visible in both windows.", { exact: true }).waitFor({ timeout: 35_000 });
  await viewer.getByTestId("task-window-read-only-indicator").waitFor();
  assert.equal(await viewer.getByTestId("task-window-read-only-indicator").innerText(), "Read-only");
  await viewer.screenshot({ path: join(directory, "viewer-read-only.png"), fullPage: true });
  report.checks.push({ name: "Viewer shows the owner's live task view and a Read-only badge" });

  const composerCount = await viewer.getByTestId("v4-composer-input").count();
  const composerEditable = composerCount > 0 && (await viewer.getByTestId("v4-composer-input").first().isEditable());
  const sendCount = await viewer.getByTestId("v4-composer-send").count();
  const sendEnabled = sendCount > 0 && (await viewer.getByTestId("v4-composer-send").first().isEnabled());
  assert.ok(!composerEditable, "viewer composer must not be editable");
  assert.ok(!sendEnabled, "viewer send must not be enabled");
  report.checks.push({ name: "Viewer task controls are absent or disabled", composerCount, composerEditable, sendCount, sendEnabled });

  // Direct write attempt through a real UI path that reaches the Host: the terminal shortcut.
  await viewer.keyboard.press("Control+Backquote");
  await delay(1500);
  const terminalOpened = (await viewer.locator(".xterm").count()) > 0;
  assert.equal(terminalOpened, false, "viewer must not open a terminal");
  report.checks.push({ name: "Terminal creation shortcut in the viewer opens no terminal", terminalOpened });

  // The owner remains interactive and the viewer receives the same live events.
  await send("Owner message while the viewer is attached.");
  await page.getByText("Second answer sent from the owner while the viewer is attached.", { exact: true }).waitFor();
  await viewer
    .getByText("Second answer sent from the owner while the viewer is attached.", { exact: true })
    .waitFor({ timeout: 35_000 });
  assert.equal(model.turnRequests.length, 2);
  report.checks.push({ name: "Primary window stays interactive and the viewer receives the same live turn", modelTurns: model.turnRequests.length });

  // A second owner window (File > New Window, its own Local Host) stays fully interactive while
  // the viewer is attached: it accepts a prompt and runs a model turn.
  await app.evaluate(({ Menu }) => {
    const visit = (items) => {
      for (const item of items) {
        if (item.label === "New Window") return item;
        const nested = item.submenu ? visit(item.submenu.items) : undefined;
        if (nested) return nested;
      }
      return undefined;
    };
    const item = visit(Menu.getApplicationMenu()?.items ?? []);
    if (!item) throw new Error("File > New Window menu item not found");
    item.click();
  });
  await waitFor(() => app.windows().some((w) => w.url().includes("mainWindowKey=")), "second owner window", 60_000);
  const second = app.windows().find((w) => w.url().includes("mainWindowKey="));
  second.on("pageerror", (error) => report.errors.push(error.message));
  const secondInput = second.getByTestId("v4-composer-input");
  await secondInput.waitFor({ timeout: 60_000 });
  await waitFor(() => secondInput.isEditable(), "second owner composer ready", 60_000);
  await secondInput.fill("Message from the second owner window.");
  await secondInput.press("Escape");
  await second.getByTestId("v4-composer-send").click();
  await second.getByText("Answer produced in the second owner window.", { exact: true }).waitFor({ timeout: 60_000 });
  assert.equal(model.turnRequests.length, 3);
  assert.equal(await second.getByTestId("task-window-read-only-indicator").count(), 0, "second owner window is not read-only");
  assert.equal(await viewer.getByTestId("task-window-read-only-indicator").count(), 1, "viewer stays read-only");
  assert.equal(await viewer.getByText("Answer produced in the second owner window.", { exact: true }).count(), 0, "viewer is not a mirror of the second window");
  report.checks.push({ name: "A second owner window keeps full control and runs its own turn while the viewer is read-only", modelTurns: model.turnRequests.length });

  // Reload the viewer: a fresh attachment, owner state intact.
  await viewer.reload();
  await viewer.getByTestId("task-window-read-only-indicator").waitFor({ timeout: 35_000 });
  await viewer.getByText("Second answer sent from the owner while the viewer is attached.", { exact: true }).waitFor({ timeout: 35_000 });
  report.checks.push({ name: "Reloaded viewer receives a fresh read-only attachment" });

  // Close the viewer: the owner and task are intact.
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(
      (w) => new URL(w.webContents.getURL()).searchParams.get("windowRole") === "task",
    );
    win?.close();
  });
  await waitFor(() => viewers().length === 0, "viewer closed");
  await send("Owner message after the viewer closed.");
  await page.getByText("Third answer after the viewer reloaded.", { exact: true }).waitFor();
  assert.equal(model.turnRequests.length, 4);
  report.checks.push({ name: "Closing the viewer leaves the owner interactive and the task intact" });

  const hostLines = logs.join("").match(/\[task-window\] attached to owner Host[^\n]*/g) ?? [];
  assert.ok(hostLines.length >= 2, "initial and reload attachments both logged");
  const pids = new Set(hostLines.map((line) => /pid=(\d+)/.exec(line)?.[1]));
  assert.equal(pids.size, 1, "every attachment used the one owner Host");
  report.checks.push({ name: "Every attachment used the single owner Host", attachments: hostLines.length });
  // Every Host refusal of the viewer must be a write; a refused read means the viewer loads degraded.
  const failed = [...logs.join("").matchAll(/\[orvlet-host\] \[rpc:call\] ([\w.-]+) FAIL[^\n]*read-only access/g)].map((m) => m[1]);
  report.viewerDeniedCalls = [...new Set(failed)].sort();
  // Workspace-scoped settings reads for another project or the global view are refused by design.
  report.viewerScopedRefusals = [...new Set([...logs.join("").matchAll(/\[orvlet-host\] \[rpc:call\] ([\w.-]+) FAIL[^\n]*its own project only/g)].map((m) => m[1]))].sort();
  const allowedDenials = new Set(["orvlet-agent.syncAppRuntimePreferences", "orvlet-agent.listExtensionWidgets"]);
  assert.deepEqual(report.viewerDeniedCalls.filter((name) => !allowedDenials.has(name)), [], "viewer reads refused by the lease");
  assert.deepEqual(report.errors, [], "no renderer page errors");
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await page?.screenshot({ path: join(directory, "failure.png"), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  if (app) {
    const child = app.process();
    void app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, "quit", 20_000).catch(() => {});
  }
  kill();
  await model.close();
  clearTimeout(watchdog);
  process.off("exit", kill);
  report.limitations =
    "Source Electron app on macOS, disposable profile and scripted loopback model. Direct renderer-forged RPC is not claimed; Host-side refusal is covered by tests/task-window-read-only-lease-v153-row-1181.test.ts.";
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  await writeFile(join(directory, "process.log"), logs.join(""));
  console.log(JSON.stringify(report, null, 2));
}
