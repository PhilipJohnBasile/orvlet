// Real source app + built CLI + private bridge + Host/agent. Native confirmations are never replaced.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { CLI_BUNDLE } from "../../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { createSendFixtureProvider } from "./cli-send-provider.mjs";
import { openMcpServers } from "./open-mcp-servers.mjs";
import "./app-tree-guard.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const model = await createSendFixtureProvider();
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
const userData = join(directory, "electron-profile");
const bridgeFile = join(userData, "mcp-bridge", "bridge.json");
const report = {
  directory,
  scope:
    "Actual source desktop, native approval sheet, built CLI/private socket, real Local Host/stdio agent, scripted local provider",
  checks: [],
  errors: [],
  passed: false,
};
const logs = [];
let app,
  page,
  pid,
  activeCli,
  gateIndex = 0;
const kill = () => {
  activeCli?.kill("SIGKILL");
  if (pid)
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
};
process.once("exit", kill);
const watchdog = setTimeout(kill, 600_000);
const persist = async () => {
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  await writeFile(join(directory, "app.log"), logs.join(""));
};
async function waitFor(read, label, timeout = 25_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await read();
    if (value) return value;
    await delay(75);
  }
  throw Error(`Timed out: ${label}`);
}
await writeFile(
  join(directory, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
    memoryEnabled: false,
    orvletInteractionBehavior: "queue",
    lastWorkspaceSession: [
      { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
    ],
    recentProjects: [fixture.workspace],
  }),
);
await writeFile(join(fixture.workspace, "README.md"), "# Disposable CLI send acceptance\n");
async function launch(label) {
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
      ORVLET_DESKTOP_USER_DATA_DIR: userData,
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet CLI send acceptance ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 45_000,
  });
  pid = app.process().pid;
  app.process().stdout.on("data", (data) => logs.push(`${label}:stdout:${String(data)}`));
  app.process().stderr.on("data", (data) => logs.push(`${label}:stderr:${String(data)}`));
  page = await app.firstWindow();
  page.on("pageerror", (error) => report.errors.push(error.message));
  page.on("console", (message) =>
    logs.push(`${label}:renderer:${message.type()}: ${message.text()}\n`),
  );
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
  await waitFor(() => page.getByTestId("v4-composer-input").isEditable(), "composer ready");
  console.log(JSON.stringify({ event: "fixture-app", directory, pid, label }));
}
async function closeApp() {
  if (app) await app.close();
  kill();
  app = undefined;
  pid = undefined;
}
const pane = () =>
  page.locator("[data-session-id]").filter({ has: page.getByTestId("v4-composer-input") });
const row = (id) => page.locator(`[data-task-item-key*="${id}"]`).first();
const controls = async () => ({
  mode: await page.getByTestId("chat-mode-select-trigger").textContent(),
  model: await page.getByTestId("chat-model-select-trigger").textContent(),
});
async function submit(text) {
  await page.getByTestId("v4-composer-input").fill(text);
  await page.getByTestId("v4-composer-input").press("Escape");
  await page.getByTestId("v4-composer-send").click();
}
async function settings(enabled) {
  await openMcpServers(page);
  const toggle = page.getByTestId("settings-mcp-bridge-enabled");
  await toggle.waitFor();
  if ((await toggle.getAttribute("aria-checked")) !== String(enabled)) await toggle.click();
  await waitFor(
    async () => (await toggle.getAttribute("aria-checked")) === String(enabled),
    "bridge switch",
  );
  if (enabled)
    await waitFor(
      () =>
        access(bridgeFile).then(
          () => true,
          () => false,
        ),
      "real bridge file",
    );
  else
    await waitFor(
      () =>
        access(bridgeFile).then(
          () => false,
          () => true,
        ),
      "bridge file removed",
    );
  await page.getByTestId("settings-back-button").click();
  await page.getByTestId("v4-composer-input").waitFor();
}
function cli(taskId, message, stdin) {
  assert.equal(activeCli, undefined);
  const child = spawn(
    process.execPath,
    [CLI_BUNDLE, "send", taskId, message, "--bridge-file", bridgeFile],
    { cwd: fixture.workspace, env: fixture.env, stdio: ["pipe", "pipe", "pipe"] },
  );
  activeCli = child;
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (data) => {
    stdout += String(data);
  });
  child.stderr.on("data", (data) => {
    stderr += String(data);
  });
  child.stdin.end(stdin ?? "");
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => child.kill("SIGKILL"), 85_000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      activeCli = undefined;
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      activeCli = undefined;
      resolve({ code, signal, stdout, stderr });
    });
  });
}
async function nativeSend(button, taskId, message, stdin) {
  gateIndex++;
  const continueFile = join(directory, `continue-${gateIndex}`);
  const gate = {
    event: "native-gate-ready",
    index: gateIndex,
    pid,
    expectedButton: button,
    taskId,
    text: stdin ?? message,
    continueFile,
  };
  await writeFile(join(directory, "native-gate.json"), JSON.stringify(gate, null, 2));
  console.log(JSON.stringify(gate));
  await persist();
  await waitFor(
    () =>
      access(continueFile).then(
        () => true,
        () => false,
      ),
    "operator ready for native sheet",
    150_000,
  );
  console.log(
    JSON.stringify({
      event: "native-sheet-requested",
      index: gateIndex,
      pid,
      expectedButton: button,
    }),
  );
  const result = await cli(taskId, message, stdin);
  report.checks.push({ gate: gateIndex, nativeButton: button, result });
  await persist();
  return result;
}
const matchingTurn = (text) => model.turns.find((turn) => turn.user === text);
try {
  console.log(`CLI send acceptance directory: ${directory}`);
  await launch("create");
  await submit("SEND-SEED-SAVED");
  await page
    .getByText("Fixture reply: SEND-SEED-SAVED", { exact: true })
    .waitFor({ timeout: 30_000 });
  const first = await pane().getAttribute("data-session-id");
  assert.ok(first && first !== "draft");
  const initialControls = await controls();
  await submit("/new");
  await waitFor(async () => (await pane().getAttribute("data-session-id")) === "draft", "new task");
  await submit("SEND-SEED-OTHER");
  await page
    .getByText("Fixture reply: SEND-SEED-OTHER", { exact: true })
    .waitFor({ timeout: 30_000 });
  const second = await pane().getAttribute("data-session-id");
  assert.notEqual(first, second);
  await settings(true);
  const bridge = JSON.parse(await readFile(bridgeFile, "utf8"));
  assert.equal((await stat(bridgeFile)).mode & 0o777, 0o600);
  assert.equal((await stat(join(userData, "mcp-bridge"))).mode & 0o777, 0o700);
  assert.equal((await stat(bridge.socketPath)).mode & 0o777, 0o600);
  report.checks.push("Actual Settings enabled a private production bridge; two real tasks created");
  await closeApp();
  await launch("cold-send");
  await row(second).click();
  await waitFor(
    async () => (await pane().getAttribute("data-session-id")) === second,
    "other task selected",
  );
  await waitFor(
    () =>
      access(bridgeFile).then(
        () => true,
        () => false,
      ),
    "bridge restored after restart",
  );
  const before = model.turns.length;
  const unknown = await cli("missing-cli-send-task", "SHOULD-NOT-SEND-UNKNOWN");
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /No open Orvlet window has this task/);
  assert.equal(model.turns.length, before);
  const declined = await nativeSend("Don't Send", first, "SHOULD-NOT-SEND-DECLINED");
  assert.equal(declined.code, 1);
  assert.match(declined.stderr, /did not send/);
  assert.equal(model.turns.length, before);
  report.checks.push(
    "Unknown task and actual declined native confirmation create no provider turn",
  );
  const accepted = await nativeSend("Send", first, "SEND-ARGV-SAVED");
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.equal(accepted.stdout, `Sent to ${first}.\n`);
  await waitFor(() => matchingTurn("SEND-ARGV-SAVED"), "saved task provider delivery");
  assert.doesNotMatch(JSON.stringify(matchingTurn("SEND-ARGV-SAVED").body), /SEND-SEED-OTHER/);
  assert.equal(
    await pane().getAttribute("data-session-id"),
    second,
    "sending must not steal task selection",
  );
  await row(first).click();
  await page.getByText("Fixture reply: SEND-ARGV-SAVED", { exact: true }).waitFor();
  assert.deepEqual(await controls(), initialControls);
  report.checks.push(
    "Built CLI reaches cold saved nonselected task through real Host/agent and preserves selected task/model/mode",
  );

  model.holdNext();
  await submit("SEND-HOLD-ACTIVE");
  await waitFor(() => model.isHeld(), "active provider turn held");
  const queuedText = "SEND-STDIN-QUEUED\nsecond fixture line";
  const queued = await nativeSend("Send", first, "-", queuedText);
  assert.equal(queued.code, 0, queued.stderr);
  assert.equal(matchingTurn(queuedText), undefined);
  assert.equal(model.isHeld(), true);
  assert.deepEqual(await controls(), initialControls);
  model.release();
  await waitFor(() => matchingTurn(queuedText), "queued input after active turn");
  assert.ok(
    model.turns.findIndex((turn) => turn.user === "SEND-HOLD-ACTIVE") <
      model.turns.findIndex((turn) => turn.user === queuedText),
  );
  await page.getByText(`Fixture reply: ${queuedText}`, { exact: true }).waitFor();
  report.checks.push(
    "Actual CLI stdin message queued during active turn and reached provider only after release with task controls preserved",
  );
  await page.screenshot({ path: join(directory, "delivered.png"), fullPage: true });

  await settings(false);
  const count = model.turns.length;
  const off = await cli(first, "SHOULD-NOT-SEND-OFF");
  assert.equal(off.code, 1);
  assert.match(off.stderr, /Use Orvlet from other apps/);
  assert.equal(model.turns.length, count);
  await closeApp();
  await launch("persisted");
  await row(first).click();
  await page.getByText("Fixture reply: SEND-ARGV-SAVED", { exact: true }).waitFor();
  await page.getByText(`Fixture reply: ${queuedText}`, { exact: true }).waitFor();
  const text = await page.locator("body").innerText();
  assert.doesNotMatch(text, /SHOULD-NOT-SEND/);
  assert.equal(model.turns.length, count);
  assert.deepEqual(await controls(), initialControls);
  await page.screenshot({ path: join(directory, "restored.png"), fullPage: true });
  report.checks.push(
    "Bridge off refuses; fresh app/Host restored accepted transcript and task controls without declined text or extra turn",
  );
  report.taskIds = { first, second };
  report.turns = model.turns.map((turn) => ({ text: turn.user, model: turn.body.model }));
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  if (page) {
    report.ui = await page
      .locator("body")
      .innerText()
      .catch(() => "unavailable");
    await page
      .screenshot({ path: join(directory, "failure.png"), fullPage: true })
      .catch(() => undefined);
  }
} finally {
  model.release();
  activeCli?.kill("SIGKILL");
  if (app) await app.close().catch(() => undefined);
  kill();
  pid = undefined;
  app = undefined;
  clearTimeout(watchdog);
  await model.close();
  await persist();
  console.log(
    JSON.stringify({
      event: "complete",
      receipt: join(directory, "receipt.json"),
      passed: report.passed,
      checks: report.checks.length,
    }),
  );
}
if (!report.passed) process.exitCode = 1;
