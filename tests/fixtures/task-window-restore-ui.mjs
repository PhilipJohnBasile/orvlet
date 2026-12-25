import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAcpHome,
  startFakeModel,
} from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const model = await startFakeModel([{ text: ["Persisted pop-out target."] }]);
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
const workspace = join(directory, ('Unicode ' + String.fromCodePoint(0x6587) + ' "pop-out" project'));
const settingsPath = join(directory, ".orvlet/v2/setting.json");
await mkdir(workspace);
await writeFile(
  settingsPath,
  JSON.stringify({
    desktopChromiumHardwareAccelerationEnabled: false, settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [
      { kind: "local", workspacePath: workspace, workspacePurpose: "project" },
    ],
    recentProjects: [workspace],
  }),
);
const report = { directory, workspace, checks: [], errors: [], processes: [], passed: false };
const logs = [];
let app,
  page,
  pid,
  launchLogStart = 0;
const kill = () => {
  if (pid) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
};
const watchdog = setTimeout(kill, 240_000);
process.once("exit", kill);
const settings = async () => JSON.parse(await readFile(settingsPath, "utf8"));
async function waitFor(read, label, milliseconds = 25_000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    if (await read()) return;
    await delay(75);
  }
  throw Error(`Timed out: ${label}`);
}
const role = (window) => new URL(window.url()).searchParams.get("windowRole");
const popouts = () =>
  app.windows().filter((window) => !window.isClosed() && role(window) === "task");
async function launch() {
  launchLogStart = logs.length;
  app = await _electron.launch({
    executablePath: require("electron"),
    args: [
      "--use-mock-keychain",
      "--disable-gpu",
      join(root, "packages/desktop/out/main/index.js"),
    ],
    env: {
      ...fixture.env,
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet pop-out acceptance ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 45_000,
  });
  pid = app.process().pid;
  assert.ok(!report.processes.includes(pid), "each launch must be a new Electron process");
  report.processes.push(pid);
  app.process().stdout.on("data", (value) => logs.push(String(value)));
  app.process().stderr.on("data", (value) => logs.push(String(value)));
  await waitFor(
    () =>
      app.windows().some((window) => window.url().startsWith("file:") && role(window) !== "task"),
    "main window",
  );
  page = app
    .windows()
    .find((window) => window.url().startsWith("file:") && role(window) !== "task");
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
  await waitFor(() => page.getByTestId("v4-composer-input").isEditable(), "main composer ready");
}
async function quit() {
  const child = app.process();
  void app.evaluate(({ app }) => app.quit()).catch(() => {});
  await waitFor(
    () => child.exitCode !== null || child.signalCode !== null,
    "approved quit flushes and exits",
    20_000,
  );
  assert.equal(child.signalCode, null, "normal quit must not be killed");
  assert.equal(child.exitCode, 0);
  kill();
  pid = undefined;
  app = undefined;
  page = undefined;
}
async function restored(taskId) {
  await waitFor(() => popouts().length === 1, "exactly one task pop-out");
  const target = popouts()[0];
  target.on("pageerror", (error) => report.errors.push(error.message));
  await target.getByText("Persisted pop-out target.", { exact: true }).waitFor({ timeout: 35_000 });
  const pane = target
    .locator("[data-session-id]")
    .filter({ has: target.getByTestId("v4-composer-input") });
  assert.equal(await pane.getAttribute("data-session-id"), taskId);
  assert.equal(model.turnRequests.length, 1, "restoration must not run another model turn");
  await waitFor(
    () =>
      /\[task-window\] attached to owner Host .*pid=\d+/.test(logs.slice(launchLogStart).join("")),
    "current Host service-port attachment",
  );
  const matches = [
    ...logs
      .slice(launchLogStart)
      .join("")
      .matchAll(/\[task-window\] attached to owner Host .*pid=(\d+)/g),
  ];
  const hostPid = Number(matches.at(-1)[1]);
  const metrics = await app.evaluate(({ app }) =>
    app
      .getAppMetrics()
      .map(({ pid, type, name, serviceName }) => ({ pid, type, name, serviceName })),
  );
  assert.ok(
    metrics.some((metric) => metric.pid === hostPid),
    "attached Host must belong to this Electron process",
  );
  const hosts = metrics.filter((metric) =>
    /\bhost\b/i.test(`${metric.name ?? ""} ${metric.serviceName ?? ""}`),
  );
  assert.equal(hosts.length, 1, "a pop-out must not create a second task Host");
  assert.equal(hosts[0].pid, hostPid);
  return { target, hostPid, metrics };
}
async function nativeTaskWindow(action) {
  return app.evaluate(({ BrowserWindow, screen }, operation) => {
    const win = BrowserWindow.getAllWindows().find(
      (window) => new URL(window.webContents.getURL()).searchParams.get("windowRole") === "task",
    );
    if (!win) throw Error("No native task window");
    if (operation === "resize") {
      const area = screen.getDisplayMatching(win.getBounds()).workArea;
      const width = Math.min(810, area.width), height = Math.min(700, area.height);
      win.setBounds({
        x: area.x + Math.min(60, area.width - width),
        y: area.y + Math.min(40, area.height - height), width, height,
      });
    }
    if (operation === "close") {
      win.close();
      return null;
    }
    return win.getNormalBounds();
  }, action);
}
try {
  console.log(`Task-window restoration acceptance directory: ${directory}`);
  await launch();
  await page
    .getByTestId("v4-composer-input")
    .fill("Create saved task for pop-out restoration acceptance.");
  await page.getByTestId("v4-composer-input").press("Escape");
  await page.getByTestId("v4-composer-send").click();
  await page.getByText("Persisted pop-out target.", { exact: true }).waitFor();
  const pane = page
    .locator("[data-session-id]")
    .filter({ has: page.getByTestId("v4-composer-input") });
  const taskId = await pane.getAttribute("data-session-id");
  assert.ok(taskId && taskId !== "draft");
  await page.getByTestId("workspace-more-button").click();
  await page.getByRole("menuitem", { name: "Open in new window", exact: true }).click();
  const initial = await restored(taskId);
  const bounds = await nativeTaskWindow("resize");
  await waitFor(async () => {
    const entries = (await settings()).desktopTaskWindows;
    return (
      entries?.length === 1 &&
      entries[0].bounds.width === bounds.width &&
      entries[0].bounds.x === bounds.x
    );
  }, "open and resized descriptor persisted");
  const descriptor = (await settings()).desktopTaskWindows[0];
  assert.equal(descriptor.kind, "local");
  assert.equal(descriptor.workspacePath, workspace);
  assert.equal(descriptor.taskId, taskId);
  assert.deepEqual(Object.keys(descriptor).sort(), [
    "bounds",
    "kind",
    "taskId",
    "title",
    "workspacePath",
  ]);
  await initial.target.screenshot({ path: join(directory, "initial-popout.png"), fullPage: true });
  report.checks.push({
    name: "Actual task action opens one native view attached to the existing Host and persists geometry",
    taskId,
    descriptor,
    hostPid: initial.hostPid,
  });
  await quit();
  assert.deepEqual(
    (await settings()).desktopTaskWindows,
    [descriptor],
    "quit-induced closes retain descriptors",
  );
  report.checks.push({
    name: "Approved application quit flushes descriptors before Host and native window teardown",
  });

  await writeFile(
    join(directory, ".orvlet/v2/provider_config.json"),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: { providerRules: [] },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      },
    }),
  );
  await launch();
  const second = await restored(taskId);
  assert.notEqual(second.hostPid, initial.hostPid);
  assert.deepEqual(await nativeTaskWindow("read"), bounds);
  await second.target.screenshot({ path: join(directory, "restored-popout.png"), fullPage: true });
  report.checks.push({
    name: "Fresh Electron and Host restore the saved task and geometry with provider removed and no new turn",
    hostPid: second.hostPid,
  });

  process.kill(second.hostPid, "SIGKILL");
  await waitFor(() => popouts().length === 0, "Host crash closes its task views");
  assert.equal((await settings()).desktopTaskWindows[0].taskId, taskId);
  await quit();
  assert.equal((await settings()).desktopTaskWindows[0].taskId, taskId);
  await launch();
  const third = await restored(taskId);
  assert.notEqual(third.hostPid, second.hostPid);
  report.checks.push({
    name: "Unexpected owning Host exit preserves the descriptor and a fresh process restores it",
    previousHostPid: second.hostPid,
    hostPid: third.hostPid,
  });
  await nativeTaskWindow("close");
  await waitFor(
    async () => popouts().length === 0 && (await settings()).desktopTaskWindows?.length === 0,
    "explicit task-window close removes descriptor",
  );
  await quit();
  assert.deepEqual((await settings()).desktopTaskWindows, []);
  report.checks.push({
    name: "Explicit native pop-out close removes the target while leaving the task in the main Host",
  });

  const pending = { ...descriptor, workspacePath: join(directory, "not-admitted-project") };
  const deleted = { ...descriptor, taskId: "missing-saved-popout-task" };
  await writeFile(
    settingsPath,
    JSON.stringify({ ...(await settings()), desktopTaskWindows: [pending, deleted] }),
  );
  await launch();
  await waitFor(
    async () => (await settings()).desktopTaskWindows?.length === 1,
    "missing task pruned after actual loaded-source lookup",
  );
  assert.equal(popouts().length, 0);
  assert.deepEqual((await settings()).desktopTaskWindows, [pending]);
  const preservedTask = page.locator(`[data-task-item-key*="${taskId}"]`).first();
  await preservedTask.click();
  await page.getByText("Persisted pop-out target.", { exact: true }).waitFor();
  assert.equal(popouts().length, 0, "selecting the preserved task does not reopen its closed pop-out");
  assert.equal(model.turnRequests.length, 1);
  report.checks.push({
    name: "Explicitly closed view stays closed; missing task is pruned and an unadmitted workspace stays pending without opening a folder or creating a task",
  });
  assert.deepEqual(report.errors, [], "no renderer errors in owner or pop-out windows");
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await page?.screenshot({ path: join(directory, "failure.png"), fullPage: true }).catch(() => {});
  await writeFile(
    join(directory, "failure-body.txt"),
    (await page
      ?.locator("body")
      .innerText()
      .catch(() => "")) ?? "",
  );
  process.exitCode = 1;
} finally {
  if (app) await quit().catch(() => {});
  kill();
  await model.close();
  clearTimeout(watchdog);
  process.off("exit", kill);
  report.modelTurns = model.turnRequests.length;
  report.limitations =
    "Actual source Electron app and local Host on macOS; disposable model creates one real task, then provider configuration is removed. No packaged signing/release, remote pop-out, or real cancelled native quit confirmation is claimed.";
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  await writeFile(join(directory, "process.log"), logs.join(""));
  console.log(JSON.stringify(report, null, 2));
}
