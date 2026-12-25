// Real-editor acceptance of the VS Code companion (specs/ide-companion.md, "Real-editor acceptance
// boundary"), driven end to end without an operator:
// - the installed VS Code Insiders, with a new temporary user-data and extensions directory, runs
//   the repository-packaged .vsix installed by the editor's own CLI (vscode-companion-fixture.mjs);
//   its workbench is driven through the editor's renderer (keyboard, command palette, quick picks);
// - the source Orvlet desktop (isolated profile, mock keychain) with its real Main bridge, Local
//   Host and stdio agent; its renderer is driven the same way;
// - Orvlet's native "Start Task" / "Send" sheets are answered by pressing the named button through
//   Accessibility (native-sheet-press.swift), as an assistive app would; no bridge answer, approval
//   or VS Code API call is substituted;
// - a scripted provider on 127.0.0.1 (no model-quality claim). Run: scripts/verify-vscode-companion-real-editor.mjs.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { approveOnceIfAsked, launchDesktop } from "./desktop-acceptance-helpers.mjs";
import { bodyText, closeApplication, startScriptedProvider, until, workbenchDriver } from "./vscode-companion-real-editor-drivers.mjs";
import { SECRET, digest, prepareCompanion, verifyCompanionFiles } from "./vscode-companion-fixture.mjs";
import { openMcpServers } from "./open-mcp-servers.mjs";
import "./app-tree-guard.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const sheetPress = process.env.ORVLET_NATIVE_SHEET_PRESS;
assert.ok(sheetPress, "Set ORVLET_NATIVE_SHEET_PRESS to the compiled tests/fixtures/native-sheet-press.swift");

// The selection arrives JSON-escaped inside the `# userselect:` block; match its unique token.
const SELECTED_TOKEN = "IDE_SELECTION_fixture_7c39";
const DIAGNOSTIC = "Type 'string' is not assignable to type 'number'.";
const ANSWERS = {
  excluded: "Companion excluded-context result.",
  included: "Companion included-context result.",
  diagnostics: "Companion diagnostics result.",
  secret: "Companion secret-filename result.",
  newTask: "Companion approved new task.",
  followUp: "Companion approved follow-up.",
};

// Title requests are named from the first user message, so VS Code's pickers tell the tasks apart.
const provider = await startScriptedProvider((body) => (bodyText(body).includes("IDE-NEW-TASK") ? "IDE companion task" : "Composer task"));
const { turnRequests, script } = provider;
const fixture = await createAcpHome(provider.port);
const directory = fixture.home;
// Playwright owns the debugging port; the development default 9229 may be taken by another process.
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const notesPath = join(fixture.workspace, "src/notes.ts");
script.push(
  { text: ANSWERS.excluded },
  { text: ANSWERS.included },
  { text: ANSWERS.diagnostics },
  { text: ANSWERS.secret },
  { toolCall: { id: "read_notes", name: "Read", arguments: { file_path: notesPath } } },
  { toolCall: { id: "edit_notes", name: "Edit", arguments: { file_path: notesPath, old_string: "export const notes = 1;", new_string: "export const notes = 2;" } } },
  { text: ANSWERS.newTask },
  { text: ANSWERS.followUp },
);

const report = {
  directory,
  scope:
    "Installed VS Code Insiders + repository-packaged VSIX in disposable directories; source Orvlet desktop, real Main bridge, Local Host and stdio agent; native sheets pressed through Accessibility; scripted provider (no model-quality claim).",
  checks: [],
  errors: [],
  cleanupErrors: [],
  processes: [],
  passed: false,
};
const desktopLogs = [], editorLogs = [];
let app, page, editor, code, prepared, vs;
const bridgeFile = join(directory, "electron-profile/mcp-bridge/bridge.json");

async function check(name) {
  report.checks.push(name);
  console.log(JSON.stringify({ check: name }));
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
}
const exists = (path) => access(path).then(() => true, () => false);

// ── Orvlet renderer ──
const chip = () => page.locator('[data-ide-context-chip="true"]');
const pane = () => page.locator("[data-session-id]").filter({ has: page.getByTestId("v4-composer-input") });
async function chipShowing(text) {
  await until(async () => (await chip().count()) === 1 && (await chip().innerText()).includes(text), `chip ${text}`);
}
async function submit(text) {
  await page.getByTestId("v4-composer-input").fill(text);
  await page.getByTestId("v4-composer-input").press("Escape");
  await page.getByTestId("v4-composer-send").click();
}
async function answered(index, answer) {
  await until(() => turnRequests.length >= index + 1, `provider turn ${index + 1}`, 60_000);
  await page.getByText(answer, { exact: true }).first().waitFor({ timeout: 60_000 });
}
const request = (index) => bodyText(turnRequests[index]);
async function bridgeSwitch(enabled) {
  await openMcpServers(page);
  const toggle = page.getByTestId("settings-mcp-bridge-enabled");
  await toggle.waitFor();
  if ((await toggle.getAttribute("aria-checked")) !== String(enabled)) await toggle.click();
  await until(async () => (await toggle.getAttribute("aria-checked")) === String(enabled), "bridge switch");
  await until(async () => (await exists(bridgeFile)) === enabled, enabled ? "bridge file" : "bridge file removed");
  await page.getByTestId("settings-back-button").click();
  await page.getByTestId("v4-composer-input").waitFor();
}
async function pressSheet(button, expectedText) {
  const { stdout } = await promisify(execFile)(sheetPress, [String(app.process().pid), button, "30"], { timeout: 40_000 }).catch((error) => error);
  const result = JSON.parse(String(stdout).trim() || "{}");
  assert.equal(result.pressed, true, `native sheet ${button}: ${stdout}`);
  if (expectedText) assert.ok(result.texts.some((text) => text.includes(expectedText)), `sheet text ${JSON.stringify(result.texts)}`);
  report.sheets ??= [];
  report.sheets.push({ button, texts: result.texts, buttons: result.buttons });
  return result;
}

// Never leave the disposable applications running: a stuck run is closed after 20 minutes.
const killLaunched = () => {
  for (const owner of [editor, app]) {
    try {
      owner?.process().kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }
};
const watchdog = setTimeout(() => {
  report.failure ??= "Watchdog: the run took longer than 20 minutes.";
  killLaunched();
}, 20 * 60_000);
process.once("SIGTERM", () => {
  killLaunched();
  process.exit(1);
});

try {
  console.log(`VS Code companion real-editor acceptance: ${directory}`);
  await writeFile(
    join(directory, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      settingsSyncFirstRunPromptHandled: true,
      memoryEnabled: false,
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
      recentProjects: [fixture.workspace],
    }),
  );
  prepared = await prepareCompanion(fixture);
  report.editor = prepared.evidence;
  // A file with a real type error for VS Code's TypeScript diagnostics, and a writable file the task
  // edits for the IDE task diff.
  const brokenPath = join(fixture.workspace, "src/broken.ts");
  const brokenText = 'export const broken: number = "IDE_DIAGNOSTIC_fixture";\n';
  await writeFile(brokenPath, brokenText, { mode: 0o444 });
  prepared.expectedHashes[brokenPath] = digest(brokenText);
  await writeFile(notesPath, "export const notes = 1;\n");
  await chmod(notesPath, 0o644);
  // Workbench dialogs (workspace trust) render in the page instead of as native dialogs.
  const settingsPath = join(prepared.profile, "User/settings.json");
  const settings = JSON.parse(await readFile(settingsPath, "utf8"));
  await writeFile(settingsPath, JSON.stringify({
    ...settings,
    "window.dialogStyle": "custom",
    "window.titleBarStyle": "custom",
    "workbench.tips.enabled": false,
    "git.enabled": false,
    "chat.disableAIFeatures": true,
    "workbench.welcomePage.walkthroughs.openOnInstall": false,
  }));

  ({ app, page } = await launchDesktop(fixture, "Orvlet IDE companion"));
  report.processes.push({ app: "Orvlet", pid: app.process().pid });
  app.process().stdout.on("data", (value) => desktopLogs.push(String(value)));
  app.process().stderr.on("data", (value) => desktopLogs.push(String(value)));
  page.on("pageerror", (error) => report.errors.push(error.message));
  assert.equal(await exists(bridgeFile), false, "the bridge is off by default");

  editor = await _electron.launch({
    executablePath: prepared.executable,
    args: [...prepared.args, "--new-window", "--skip-welcome", "--skip-release-notes", "--disable-gpu", fixture.workspace, "--goto", `${join(fixture.workspace, "src/app.ts")}:2:1`],
    env: prepared.env,
    timeout: 90_000,
  });
  report.processes.push({ app: "VS Code Insiders", pid: editor.process().pid });
  editor.process().stdout.on("data", (value) => editorLogs.push(String(value)));
  editor.process().stderr.on("data", (value) => editorLogs.push(String(value)));
  // The workbench window, not another window the editor opens first.
  code = await until(async () => {
    for (const candidate of editor.windows()) {
      if (candidate.url().includes("workbench.html") && (await candidate.locator(".monaco-workbench").count().catch(() => 0))) return candidate;
    }
    return false;
  }, "the VS Code workbench window", 90_000);
  code.setDefaultTimeout(30_000);
  vs = workbenchDriver(code);
  assert.equal(await editor.evaluate(({ app: electronApp }) => electronApp.getPath("userData")), prepared.profile);
  await code.locator(".monaco-workbench").waitFor({ timeout: 90_000 });

  // Workspace trust: the extension does not run in an untrusted (restricted) workspace.
  // The folder opens untrusted: either the trust prompt or Restricted Mode. Only this folder is trusted.
  await code.bringToFront();
  const prompt = code.getByRole("button", { name: "Yes, I trust the authors" });
  const restricted = async () => (await code.locator(".part.statusbar").innerText().catch(() => "")).includes("Restricted Mode");
  await until(async () => (await prompt.isVisible().catch(() => false)) || (await restricted()), "the trust prompt or Restricted Mode", 90_000);
  await delay(3_000);
  assert.equal(await vs.statusItem().count(), 0, "no Orvlet status before the workspace is trusted");
  if (await prompt.isVisible().catch(() => false)) {
    await prompt.click();
  } else {
    await vs.runCommand("Workspaces: Manage Workspace Trust");
    await code.locator(".workspace-trust-editor").getByRole("button", { name: "Trust", exact: true }).first().click();
    await code.getByText("You trust this folder").waitFor();
    await code.keyboard.press("Meta+W");
  }
  await until(async () => !(await restricted()), "the folder is trusted");
  await vs.status("Orvlet");
  // Sharing happens on editor events: the next selection finds the bridge off.
  await vs.openInEditor("app.ts");
  await vs.selectLine(2);
  await vs.status("not connected");
  await check("Real VS Code runs the packaged extension only after the disposable workspace is trusted; with Orvlet's bridge off it shows 'Orvlet: not connected'");

  await bridgeSwitch(true);
  await vs.openInEditor("helper.ts");
  await vs.openInEditor("app.ts");
  await vs.selectLine(2);
  await chipShowing("src/app.ts:2");
  assert.equal(await chip().getAttribute("data-ide-context-included"), "false");
  await vs.status("Orvlet");
  assert.equal(turnRequests.length, 0);
  await page.screenshot({ path: join(directory, "chip-excluded.png") });
  await check("A real line selection in VS Code reaches Orvlet's composer as a not-included chip through the real bridge; no model turn starts");

  await submit("VS Code omitted selection check.");
  await answered(0, ANSWERS.excluded);
  assert.ok(!request(0).includes(SELECTED_TOKEN));
  const composerTask = await pane().getAttribute("data-session-id");
  assert.ok(composerTask && composerTask !== "draft");
  await check("A message sent without Include carries none of the editor context");

  await chipShowing("src/app.ts:2");
  await chip().locator('[data-ide-context-include="true"]').click();
  assert.equal(await chip().getAttribute("data-ide-context-included"), "true");
  await submit("VS Code included selection check.");
  await answered(1, ANSWERS.included);
  assert.ok(request(1).includes(SELECTED_TOKEN));
  assert.match(request(1), /src\/app\.ts:2/u);
  assert.match(request(1), /src\/helper\.ts/u);
  assert.match(request(1), /userselect/u);
  await until(async () => (await chip().count()) === 0, "included context consumed once");
  await check("Include sends the real selection and the open-file list once, then the chip is consumed");

  await vs.openInEditor("broken.ts");
  await chipShowing("src/broken.ts");
  // VS Code's TypeScript server reports the error; the extension republishes on the diagnostics
  // event and the chip's hover card in Orvlet lists it.
  await until(async () => {
    await chip().hover();
    await delay(300);
    const shown = (await page.locator("body").innerText()).includes("is not assignable to type 'number'");
    await page.mouse.move(0, 0);
    return shown;
  }, "the real TypeScript diagnostic in Orvlet's chip", 120_000);
  await chip().locator('[data-ide-context-include="true"]').click();
  await submit("VS Code diagnostics check.");
  await answered(2, ANSWERS.diagnostics);
  assert.match(request(2), /Diagnostics from /u);
  assert.ok(request(2).includes(DIAGNOSTIC), "the real TypeScript diagnostic reaches the included message");
  assert.match(request(2), /src\/broken\.ts:1:\d+: error/u);
  await check("A real VS Code TypeScript diagnostic of the active file is shared and reaches the model only after Include");

  await vs.openInEditor("app.ts");
  await vs.selectLine(3);
  await chipShowing("src/app.ts:3");
  await vs.runCommand("Orvlet: Pause sharing");
  await vs.status("paused");
  await until(async () => (await chip().count()) === 0, "pause clears the chip");
  await vs.selectLine(2);
  await delay(1_500);
  assert.equal(await chip().count(), 0, "nothing is shared while paused");
  await vs.runCommand("Orvlet: Resume sharing");
  await chipShowing("src/app.ts:2");
  await chip().getByRole("button", { name: /Remove the context from/u }).click();
  await until(async () => (await chip().count()) === 0, "remove clears the chip");
  assert.equal(turnRequests.length, 3);
  await check("Pause clears and stops sharing, Resume shares again, and the composer's remove clears the context without a model turn");

  await vs.openInEditor(".env");
  await vs.selectLine(1);
  await chipShowing(".env");
  await chip().locator('[data-ide-context-include="true"]').click();
  await submit("VS Code secret filename check.");
  await answered(3, ANSWERS.secret);
  assert.ok(!request(3).includes(SECRET), "the synthetic secret never reaches the model");
  assert.match(request(3), /\.env/u);
  await check("A selection in a secret file shares only the file name");

  await vs.openInEditor("app.ts");
  await vs.selectLine(2);
  await chipShowing("src/app.ts:2");
  await vs.openInEditor(join(directory, "outside.ts"));
  await until(async () => (await chip().count()) === 0, "a file outside the workspace clears the shared context");
  assert.equal(turnRequests.length, 4);
  await check("Moving to a file outside the workspace clears the shared context");

  // Ask about selection: a declined and an accepted new task (Orvlet's native sheet).
  await vs.openInEditor("app.ts");
  await vs.selectLine(2);
  await chipShowing("src/app.ts:2");
  await vs.runCommand("Orvlet: Ask Orvlet about selection");
  await vs.pick("New task");
  await vs.answerInput("IDE-NEW-TASK declined, must not run.");
  await vs.pick("Ask before changes");
  await pressSheet("Don't Start", "src/app.ts");
  await vs.toast("The user did not start the task in Orvlet.");
  await delay(500);
  assert.equal(turnRequests.length, 4);
  await vs.dismissToasts();
  await check("Declining Orvlet's native Start Task sheet starts nothing");

  await vs.selectLine(2);
  await vs.runCommand("Orvlet: Ask Orvlet about selection");
  await vs.pick("New task");
  await vs.answerInput("IDE-NEW-TASK approved with selection.");
  await vs.pick("Ask before changes");
  const startSheet = await pressSheet("Start Task", "src/app.ts");
  assert.ok(startSheet.texts.some((text) => /lines? 2/u.test(text) || text.includes("src/app.ts")), JSON.stringify(startSheet.texts));
  const started = await vs.toast("Orvlet started the task.");
  await started.getByRole("button", { name: "Open in Orvlet" }).click();
  await until(() => turnRequests.length >= 5, "new task's first turn");
  assert.ok(request(4).includes(SELECTED_TOKEN));
  assert.match(request(4), /IDE-NEW-TASK approved with selection/u);
  await until(async () => (await pane().getAttribute("data-session-id")) !== composerTask, "Open in Orvlet shows the new task");
  const ideTask = await pane().getAttribute("data-session-id");
  await until(() => approveOnceIfAsked(page), "edit approval in Orvlet", 60_000);
  await answered(6, ANSWERS.newTask);
  assert.equal(await readFile(notesPath, "utf8"), "export const notes = 2;\n");
  await page.screenshot({ path: join(directory, "ide-task.png") });
  await check("Ask about selection → New task → Orvlet's Start Task sheet starts the task with the selection; Open in Orvlet shows it; its edit is approved in Orvlet");

  // The task's recorded diff shown in VS Code.
  await vs.runCommand("Orvlet: Review Orvlet task diff");
  await vs.pick("IDE companion task");
  await until(async () => {
    const text = (await code.locator(".editor-group-container.active .monaco-editor .view-lines").first().innerText().catch(() => "")).replace(/\u00a0/gu, " ");
    return text.includes("-export const notes = 1;") && text.includes("+export const notes = 2;");
  }, "task diff document in VS Code");
  const diffText = (await code.locator(".editor-group-container.active .monaco-editor .view-lines").first().innerText()).replace(/\u00a0/gu, " ");
  report.diffDocument = diffText.split("\n").slice(0, 20);
  assert.match(diffText, /src\/notes\.ts/u);
  await until(async () => (await code.locator(".statusbar-item").allInnerTexts()).some((value) => value.trim() === "Diff"), "diff language mode");
  await code.screenshot({ path: join(directory, "vscode-task-diff.png") });
  await check("Review Orvlet task diff opens the task's recorded file diff as a diff-language document in VS Code");

  // A message to the existing task: declined, then sent.
  await vs.openInEditor("app.ts");
  await vs.selectLine(2);
  await vs.runCommand("Orvlet: Ask Orvlet about selection");
  await vs.pick("IDE companion task");
  await vs.answerInput("Declined IDE follow-up must not run.");
  await pressSheet("Don't Send");
  await vs.toast("The user did not send the message in Orvlet.");
  await delay(500);
  assert.equal(turnRequests.length, 7);
  await vs.dismissToasts();
  await vs.selectLine(2);
  await vs.runCommand("Orvlet: Ask Orvlet about selection");
  await vs.pick("IDE companion task");
  await vs.answerInput("Approved IDE follow-up.");
  await pressSheet("Send");
  const sent = await vs.toast("Orvlet sent your message to the task.");
  await sent.getByRole("button", { name: "Open in Orvlet" }).click();
  await answered(7, ANSWERS.followUp);
  assert.ok(request(7).includes(SELECTED_TOKEN));
  assert.match(request(7), /Approved IDE follow-up/u);
  await check("Declining the native Send sheet sends nothing; Send carries the selection to the existing task once");

  await vs.runCommand("Orvlet: Open task in Orvlet");
  await vs.pick("Composer task");
  await until(async () => (await pane().getAttribute("data-session-id")) === composerTask, "Open task shows the composer task");
  assert.notEqual(composerTask, ideTask);
  await check("Open task in Orvlet opens the chosen task");

  await bridgeSwitch(false);
  await vs.selectLine(3);
  await vs.status("not connected");
  assert.equal(await chip().count(), 0);
  assert.equal(turnRequests.length, 8);
  report.fileHashes = await verifyCompanionFiles(prepared);
  await check("Turning the bridge off disconnects the extension; fixture files other than the task's edited file are unchanged");
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  for (const [name, window] of [["orvlet", page], ["vscode", code]]) {
    if (window && !window.isClosed()) {
      await window.screenshot({ path: join(directory, `failure-${name}.png`), timeout: 5_000 }).catch(() => {});
      await writeFile(join(directory, `failure-${name}.txt`), await window.locator("body").innerText({ timeout: 5_000 }).catch(() => ""));
    }
  }
} finally {
  clearTimeout(watchdog);
  await closeApplication("editor", editor, report);
  await closeApplication("desktop", app, report);
  await provider.close();
  await writeFile(join(directory, "desktop.log"), desktopLogs.join(""));
  await writeFile(join(directory, "editor.log"), editorLogs.join(""));
  report.providerTurns = turnRequests.length;
  report.passed = report.passed && report.cleanupErrors.length === 0 && report.processes.every((entry) => entry.exited === true);
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ complete: true, passed: report.passed, checks: report.checks.length, receipt: join(directory, "receipt.json") }));
}
if (!report.passed) process.exitCode = 1;
