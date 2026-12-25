// Real installed VS Code Insiders + the packaged companion VSIX (installed by VS Code's own CLI into
// a disposable extensions directory) + the source Orvlet desktop with its real authenticated bridge
// and normal Local Host (specs/ide-companion.md "Real-editor acceptance boundary"). Unlike the
// operator fixture (vscode-companion-host-ui.mjs), the editor and Orvlet UI actions are driven by
// keyboard and pointer input into the two real windows (both launched through Playwright's Electron
// launcher); nothing calls the VS Code API, the bridge or
// the extension on its behalf, and no bridge response is substituted. Orvlet's native confirmation
// sheets (Ask about selection → Start Task/Send) are native macOS sheets in Orvlet's own window
// (dialog.showMessageBox): they cannot be pressed this way, so the Ask flow is run up to that sheet
// and its buttons are pressed through Accessibility when ORVLET_NATIVE_SHEET_PRESS is set (else it is
// left unanswered, which Main ends after its time limit without starting anything).
// VS Code runs with --disable-workspace-trust (see launchEditor). Review Orvlet task diff is run on
// a task whose scripted Write the user approved in Orvlet.
// Scripted loopback model: no model-quality claim. Disposable profiles; fixture files are read-only.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { ANSWERS, SELECTION, SECRET, prepareCompanion, verifyCompanionFiles } from "./vscode-companion-fixture.mjs";
import { runAskAboutSelection } from "./vscode-companion-ask-steps.mjs";
import { openMcpServers } from "./open-mcp-servers.mjs";
import "./app-tree-guard.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const model = await startFakeModel(ANSWERS.map((text) => ({ text: [text] })));
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
await writeFile(
  join(directory, ".orvlet/v2/setting.json"),
  JSON.stringify({ chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true, lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }], recentProjects: [fixture.workspace] }),
);
const bridgeFile = join(directory, "electron-profile/mcp-bridge/bridge.json");
const report = {
  directory,
  project: fixture.workspace,
  scope: "Installed VS Code Insiders + packaged VSIX in disposable directories; editor and Orvlet driven by keyboard/pointer input into the real windows; real source desktop, Main bridge and Local Host; scripted loopback model. Native Start Task/Send sheets not exercised.",
  checks: [],
  errors: [],
  cleanupErrors: [],
  passed: false,
};
const logs = [];
const editorLogs = [];
let app, page, editorApp, code, prepared;
let extraTurns = 0;
let askTurns = 0;

async function until(read, label, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(200);
  }
  throw new Error(`Timed out: ${label}`);
}
async function check(name) {
  report.checks.push(name);
  console.log(`[vscode-companion] ✔ ${name}`);
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
}
const shot = (window, name) => window.screenshot({ path: join(directory, `${name}.png`), timeout: 10_000, animations: "allow", caret: "initial" }).catch((error) => report.cleanupErrors.push(`screenshot ${name}: ${error.message}`));
function body(index) {
  return model.turnRequests[index].messages
    .map(({ content }) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part.text ?? "").join("\n") : ""))
    .join("\n");
}
/** The selection as typed or as it appears inside the JSON `# userselect:` block. */
const carriesSelection = (text) => text.includes(SELECTION) || text.includes(JSON.stringify(SELECTION).slice(1, -1));
async function result(index) {
  await until(() => model.turnRequests.length >= index + 1, `provider turn ${index + 1}`, 60_000);
  await page.locator('[data-testid^="v4-row-"]').getByText(ANSWERS[index], { exact: true }).waitFor({ timeout: 45_000 });
  assert.equal(model.turnRequests.length, index + 1);
}

// ── Orvlet ──
const chip = () => page.locator('[data-ide-context-chip="true"]');
async function chipShows(text) {
  await until(async () => (await chip().count()) === 1 && (await chip().innerText()).includes(text), `chip shows ${text}`);
}
/** Answers a pending tool approval once with Allow once; false when nothing is asked. */
async function approveOnceIfAsked() {
  const allow = page.getByTestId("permission-panel").locator('[data-permission-option-kind="allowOnce"]');
  if (!(await allow.count())) return false;
  await allow.first().focus();
  await allow.first().press("Enter");
  return true;
}
async function send(text) {
  const composer = page.getByTestId("v4-composer-input");
  await composer.fill(text);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
}
async function bridge(enabled) {
  await openMcpServers(page);
  const toggle = page.getByTestId("settings-mcp-bridge-enabled");
  await toggle.waitFor();
  if ((await toggle.getAttribute("aria-checked")) !== String(enabled)) await toggle.click();
  await until(async () => (await toggle.getAttribute("aria-checked")) === String(enabled), "bridge switch");
  await until(async () => (await stat(bridgeFile).then(() => true, () => false)) === enabled, enabled ? "bridge file" : "bridge file removed");
  await page.getByTestId("settings-back-button").click();
  await page.getByTestId("v4-composer-input").waitFor();
}
async function launchDesktop() {
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
    env: { ...fixture.env, ORVLET_DESKTOP_HOME_DIR: directory, ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"), ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"), ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet IDE companion ${process.pid}`, ORVLET_HOME: join(directory, ".orvlet"), ORVLET_LOCAL_RUNTIME_DETECTION: "off", ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
    timeout: 60_000,
  });
  app.process().stdout.on("data", (value) => logs.push(String(value)));
  app.process().stderr.on("data", (value) => logs.push(String(value)));
  page = await app.firstWindow();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 60_000 });
}

// ── VS Code ──
/** Starts the installed editor through Playwright's Electron launcher and takes its workbench window. */
async function launchEditor() {
  editorApp = await _electron.launch({
    executablePath: prepared.executable,
    // Workspace Trust is disabled for this disposable profile: its startup prompt is a native
    // dialog, and the trust editor did not render reliably under automation (an independent
    // rerun timed out there). With trust disabled VS Code treats the folder as trusted; the
    // companion's refusal of untrusted workspaces stays covered by extensions/vscode/test.
    args: [...prepared.args, "--disable-workspace-trust", "--new-window", "--skip-welcome", "--skip-release-notes", "--disable-gpu", fixture.workspace],
    env: prepared.env,
    timeout: 60_000,
  });
  editorApp.process().stdout.on("data", (value) => editorLogs.push(String(value)));
  editorApp.process().stderr.on("data", (value) => editorLogs.push(String(value)));
  assert.equal(await editorApp.evaluate(({ app }) => app.getPath("userData")), prepared.profile, "the disposable VS Code profile is used");
  code = await until(async () => {
    for (const candidate of editorApp.windows()) {
      if (candidate.url().includes("workbench.html") && (await candidate.locator(".monaco-workbench").count().catch(() => 0))) return candidate;
    }
    return false;
  }, "VS Code workbench window", 60_000);
  code.setDefaultTimeout(20_000);
}
/** Waits until the workbench has rendered, its status bar shows the companion, and it paints. */
async function editorReady() {
  await until(async () => {
    await code.bringToFront().catch(() => undefined);
    const status = await code.locator(".part.statusbar").innerText({ timeout: 2_000 }).catch(() => "");
    return status.includes("Orvlet");
  }, "the VS Code status bar shows the Orvlet item", 60_000);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await code.bringToFront().catch(() => undefined);
    const painted = await code.screenshot({ path: join(directory, "editor-ready.png"), timeout: 10_000 }).then(() => true, () => false);
    if (painted) return;
    report.renderRetries = attempt;
    await delay(2_000);
  }
  throw new Error("The VS Code window did not paint after three attempts");
}
async function palette(command) {
  await code.keyboard.press("F1");
  const input = code.locator(".quick-input-widget input.input");
  await input.waitFor();
  await input.fill(`>${command}`);
  await code.locator(".quick-input-list .monaco-list-row").filter({ hasText: command }).first().waitFor();
  await code.keyboard.press("Enter");
}
async function quickOpen(path) {
  await code.keyboard.press("Meta+P");
  const input = code.locator(".quick-input-widget input.input");
  await input.waitFor();
  await input.fill(path);
  const name = path.split("/").pop();
  // Wait until the list shows the result for this query, not the previous one.
  await until(async () => {
    const label = await code.locator(".quick-input-list .monaco-list-row").first().getAttribute("aria-label").catch(() => "");
    return (label ?? "").includes(name);
  }, `Quick Open lists ${name}`);
  await code.keyboard.press("Enter");
}
async function editorFocused(fileName) {
  await until(async () => ((await code.locator(".tab.active").first().getAttribute("aria-label").catch(() => "")) ?? "").startsWith(fileName), `${fileName} is the active tab`);
  await code.locator(".editor-group-container.active .monaco-editor .view-lines").first().click();
}
/** Selects the whole text of a line (without the line break), as a user would with the keyboard. */
async function selectLine(line) {
  await code.keyboard.press("Control+G");
  const input = code.locator(".quick-input-widget input.input");
  await input.waitFor();
  await input.fill(`:${line}`);
  await code.keyboard.press("Enter");
  await code.keyboard.press("Meta+ArrowLeft");
  await code.keyboard.press("Shift+End");
}
const status = () => code.locator(".statusbar-item").filter({ hasText: "Orvlet" }).first();
async function statusIncludes(text) {
  await until(async () => ((await status().innerText().catch(() => "")) ?? "").includes(text), `VS Code status shows ${text}`);
}

try {
  console.log("VS Code companion automated acceptance directory:", directory);
  prepared = await prepareCompanion(fixture);
  // Custom dialogs render the workspace-trust prompt in the workbench instead of a native alert.
  const settingsPath = join(prepared.profile, "User/settings.json");
  const settings = JSON.parse(await readFile(settingsPath, "utf8"));
  await writeFile(settingsPath, JSON.stringify({ ...settings, "window.dialogStyle": "custom", "workbench.tips.enabled": false, "chat.disableAIFeatures": true }));
  report.editor = prepared.evidence;
  await writeFile(join(fixture.workspace, "src/notes.md"), "# Review notes\nTo be written.\n");
  await check(`VS Code ${prepared.evidence.version} CLI installed the packaged VSIX into a disposable extensions directory (${prepared.evidence.installed})`);

  await launchDesktop();
  assert.equal(await stat(bridgeFile).then(() => true, () => false), false, "the bridge is off by default");
  await launchEditor();
  await editorReady();
  await quickOpen("src/helper.ts");
  await editorFocused("helper.ts");
  await quickOpen("src/app.ts");
  await editorFocused("app.ts");
  await selectLine(2);
  await statusIncludes("not connected");
  assert.equal(await chip().count(), 0);
  await shot(code, "editor-not-connected");
  await check("With Orvlet's bridge off the extension shows \"Orvlet: not connected\" and nothing reaches Orvlet");

  await bridge(true);
  await code.bringToFront();
  await editorFocused("app.ts");
  await selectLine(3);
  await selectLine(2);
  await chipShows("src/app.ts:2");
  assert.equal(await chip().getAttribute("data-ide-context-included"), "false");
  await chipShows("From VS Code: src/app.ts:2");
  await statusIncludes("Orvlet");
  await shot(page, "orvlet-chip-excluded");
  await check("After Settings → MCP → Use Orvlet from other apps, a real line selection in VS Code shows the chip \"From VS Code: src/app.ts:2\", not included");

  await send("VS Code omitted selection check.");
  await result(0);
  assert.ok(!carriesSelection(body(0)), "an excluded selection is not sent");
  await check("A message sent without Include carries no editor context");

  await chipShows("src/app.ts:2");
  await chip().locator("button").first().hover();
  await until(async () => (await page.getByText(/src\/helper\.ts/u).count()) > 0, "hover lists the open file helper.ts");
  await page.locator('[data-ide-context-include="true"]').click();
  assert.equal(await chip().getAttribute("data-ide-context-included"), "true");
  await send("VS Code included selection check.");
  await result(1);
  assert.ok(carriesSelection(body(1)), "the included selection text is sent");
  assert.match(body(1), /src\/app\.ts:2/u);
  assert.match(body(1), /src\/helper\.ts/u);
  assert.match(body(1), /userselect/u);
  await until(async () => (await chip().count()) === 0, "included context consumed once");
  await shot(page, "orvlet-included-result");
  await check("Include sends the real selection (src/app.ts:2), the active file and the open file src/helper.ts once, as # userselect: items; the chip is consumed");

  await code.bringToFront();
  await editorFocused("app.ts");
  await selectLine(3);
  await chipShows("src/app.ts:3");
  await palette("Orvlet: Pause sharing");
  await until(async () => (await chip().count()) === 0, "pause clears the chip");
  await statusIncludes("paused");
  await selectLine(2);
  await delay(1_500);
  assert.equal(await chip().count(), 0, "nothing is shared while paused");
  await palette("Orvlet: Resume sharing");
  await chipShows("src/app.ts:2");
  await page.getByRole("button", { name: "Remove the context from VS Code" }).click();
  await until(async () => (await chip().count()) === 0, "× removes the chip");
  assert.equal(model.turnRequests.length, 2);
  await check("Pause sharing clears the chip and stops publishing; Resume shares the current selection again; × removes it without a model turn");

  await code.bringToFront();
  await quickOpen(".env");
  await editorFocused(".env");
  await selectLine(1);
  await chipShows(".env");
  assert.ok(!(await chip().innerText()).includes(SECRET));
  await page.locator('[data-ide-context-include="true"]').click();
  await send("VS Code secret filename check.");
  await result(2);
  assert.ok(!body(2).includes(SECRET), "secret text never reaches the request");
  assert.match(body(2), /\.env/u);
  await check("A selection in the workspace's .env shares only the file name; the synthetic secret never reaches the model request");

  await code.bringToFront();
  await quickOpen("src/app.ts");
  await editorFocused("app.ts");
  await selectLine(2);
  await chipShows("src/app.ts:2");
  await quickOpen(join(directory, "outside.ts"));
  await editorFocused("outside.ts");
  await selectLine(1);
  await until(async () => (await chip().count()) === 0, "a file outside the folder clears the context");
  assert.equal(model.turnRequests.length, 3);
  await check("Moving to a file outside the workspace folder clears the shared context");

  await quickOpen("src/app.ts");
  await editorFocused("app.ts");
  const taskId = await page.locator("[data-session-id]").filter({ has: page.getByTestId("v4-composer-input") }).getAttribute("data-session-id");
  await page.getByTestId("v4-composer-input").fill("/new");
  await page.getByTestId("v4-composer-input").press("Escape");
  await page.getByTestId("v4-composer-send").click();
  await until(async () => (await page.locator("[data-session-id]").filter({ has: page.getByTestId("v4-composer-input") }).getAttribute("data-session-id")) === "draft", "a new task draft");
  await code.bringToFront();
  const taskTitle = (await page.locator(`[data-task-item-key*="${taskId}"]`).first().innerText()).split("\n")[0].trim();
  report.openedTask = { taskId, title: taskTitle };
  await palette("Orvlet: Open task in Orvlet");
  const taskRow = code.locator(".quick-input-list .monaco-list-row").filter({ hasText: taskTitle }).first();
  await taskRow.waitFor();
  await taskRow.click();
  await until(async () => (await page.locator("[data-session-id]").filter({ has: page.getByTestId("v4-composer-input") }).getAttribute("data-session-id")) === taskId, "Open task in Orvlet shows the task");
  await check("\"Orvlet: Open task in Orvlet\" lists the project's task and Orvlet opens it");

  // A task that changes a file, then the real editor's Review Orvlet task diff on that task.
  const diffFile = join(fixture.workspace, "src/notes.md");
  const turnsBefore = model.turnRequests.length;
  // An existing, writable file (not one of the hashed read-only fixtures): rewriting it records a
  // structured patch, which is what the task diff projects. The agent reads it first.
  model.script.unshift(
    { toolCall: { id: "read_review_notes", name: "Read", arguments: { file_path: diffFile } } },
    { toolCall: { id: "write_review_notes", name: "Write", arguments: { file_path: diffFile, content: "# Review notes\nDIFF_FIXTURE_LINE_42\n" } } },
    { text: ["Review notes written."] },
  );
  await send("Add a review notes file.");
  await until(async () => (await approveOnceIfAsked()) || (await page.getByText("Review notes written.", { exact: true }).count()) > 0, "Write approved or finished", 60_000);
  await page.getByText("Review notes written.", { exact: true }).waitFor({ timeout: 45_000 });
  assert.match(await readFile(diffFile, "utf8"), /DIFF_FIXTURE_LINE_42/u);
  extraTurns = model.turnRequests.length - turnsBefore;
  await code.bringToFront();
  await editorFocused("app.ts");
  await palette("Orvlet: Review Orvlet task diff");
  const diffRow = code.locator(".quick-input-list .monaco-list-row").filter({ hasText: taskTitle }).first();
  await diffRow.waitFor();
  await diffRow.click();
  const diffText = await until(async () => {
    const text = await code.locator(".editor-group-container.active .monaco-editor .view-lines").first().innerText().catch(() => "");
    return text.includes("DIFF_FIXTURE_LINE_42") ? text : false;
  }, "the task diff document shows the written line", 30_000);
  report.diffDocument = { activeTab: await code.locator(".tab.active").first().getAttribute("aria-label"), excerpt: diffText.replace(/\u00a0/gu, " ").slice(0, 400) };
  assert.match(diffText.replace(/\u00a0/gu, " "), /notes\.md/u);
  // Read-only and diff language: the language indicator says Diff, typing changes nothing and
  // marks nothing dirty, and closing the tab asks nothing.
  const statusText = await code.locator(".part.statusbar").innerText();
  report.diffDocument.statusBar = statusText.replace(/\s+/gu, " ").trim();
  assert.match(statusText, /\bDiff\b/u, "the diff document has the diff language");
  const activeLabel = report.diffDocument.activeTab ?? "";
  assert.doesNotMatch(activeLabel, /Untitled/u, "not an untitled, savable editor");
  await code.locator(".editor-group-container.active .monaco-editor .view-lines").first().click();
  await code.keyboard.type("EDIT_ATTEMPT");
  await delay(500);
  const afterTyping = await code.locator(".editor-group-container.active .monaco-editor .view-lines").first().innerText();
  assert.ok(!afterTyping.includes("EDIT_ATTEMPT"), "typing does not change the read-only diff");
  assert.equal(await code.locator(".tab.active.dirty").count(), 0, "the diff tab is never dirty");
  report.diffDocument.readOnlyNotice = await code.locator(".monaco-editor-overlaymessage, .monaco-editor .message").first().innerText({ timeout: 2_000 }).catch(() => null);
  await shot(code, "editor-task-diff");
  await code.keyboard.press("Meta+W");
  await delay(1_000);
  assert.equal(await code.locator(".monaco-dialog-box").count(), 0, "closing the diff asks nothing");
  await until(async () => !((await code.locator(".tab").allInnerTexts()).join("\n").includes("diff.diff")), "the diff tab closed");
  await check("\"Orvlet: Review Orvlet task diff\" on the task opens a read-only Diff document (orvlet-diff: content provider) with the approved scripted rewrite of src/notes.md; typing changes nothing and closing asks nothing");

  askTurns = await runAskAboutSelection({ code, page, app, model, report, answer: ANSWERS[3], until, check, shot, body, carriesSelection, quickOpen, editorFocused, selectLine, chipShows, palette });

  await bridge(false);
  await code.bringToFront();
  // The task diff document is the active tab now; return to the source file.
  await quickOpen("src/app.ts");
  await editorFocused("app.ts");
  await selectLine(3);
  await statusIncludes("not connected");
  assert.equal(await chip().count(), 0);
  assert.equal(model.turnRequests.length, 3 + extraTurns + askTurns);
  report.fileHashes = await verifyCompanionFiles(prepared);
  assert.deepEqual(report.errors, []);
  await check("Turning the bridge off removes the bridge file and the extension reports not connected; every fixture file is unchanged");
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  for (const [name, window] of [["orvlet", page], ["vscode", code]]) {
    if (window && !window.isClosed()) {
      await shot(window, `failure-${name}`);
      await writeFile(join(directory, `failure-${name}.txt`), await window.locator("body").innerText({ timeout: 3_000 }).catch(() => ""));
    }
  }
} finally {
  if (editorApp) {
    const child = editorApp.process();
    await editorApp.close().catch((error) => report.cleanupErrors.push(`editor: ${error.message}`));
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  if (app) {
    const child = app.process();
    await app.close().catch((error) => report.cleanupErrors.push(error.message));
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  await model.close().catch(() => {});
  await writeFile(join(directory, "desktop.log"), logs.join(""));
  await writeFile(join(directory, "editor.log"), editorLogs.join(""));
  report.providerRequests = model.turnRequests.map((_, index) => body(index).slice(-4000));
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, directory, checks: report.checks.length, failure: report.failure?.split("\n")[0] }));
}
if (!report.passed) process.exitCode = 1;
