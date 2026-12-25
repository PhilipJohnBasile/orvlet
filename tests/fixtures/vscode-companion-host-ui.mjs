// Real packaged extension, installed editor, authenticated bridge and normal Local Host.
// This fixture observes UI and transport outcomes; the operator performs all UI actions.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { ANSWERS, SELECTION, SECRET, prepareCompanion, verifyCompanionFiles } from "./vscode-companion-fixture.mjs";
const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const model = await startFakeModel(ANSWERS.map((text) => ({ text: [text] })));
const fixture = await createAcpHome(model.port), directory = fixture.home;
const controlPath = join(directory, "operator-checkpoints.json");
await writeFile(controlPath, "[]");
await writeFile(join(directory, ".orvlet/v2/setting.json"), JSON.stringify({ chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true, lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }], recentProjects: [fixture.workspace] }));
const report = { directory, controlPath, project: fixture.workspace, scope: "Installed VS Code Insiders + packaged VSIX in disposable directories, native operator UI, real source desktop/Host/Main bridge. Observer only; scripted model transport, no model-quality claim.", checks: [], manualCheckpoints: [], errors: [], cleanupErrors: [], processes: [], passed: false, phase: "preparing" };
const logs = [], editorLogs = [];
let app, page, editor, code, prepared, watchdogFailure;
const bridgeFile = join(directory, "electron-profile/mcp-bridge/bridge.json");
async function bounded(promise, label, ms = 10_000) {
  let timer; try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(`Timed out: ${label}`)), ms); })]); } finally { clearTimeout(timer); }
}
async function record(phase, instructions) {
  report.phase = phase; report.instructions = instructions;
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ phase, instructions, directory, controlPath, project: fixture.workspace }));
}
async function until(read, label, timeout = 240_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (watchdogFailure) throw watchdogFailure; const value = await read(); if (value) return value; await delay(150); }
  throw Error(`Timed out: ${label}`);
}
async function manual(name) {
  await until(async () => JSON.parse(await readFile(controlPath, "utf8")).includes(name), `native operator checkpoint ${name}`);
  report.manualCheckpoints.push(name);
}
async function check(name) { report.checks.push(name); await record(name, "Next stage follows."); }
const chip = () => page.locator('[data-ide-context-chip="true"]');
async function selection(line = 2) {
  await until(async () => await chip().count() === 1 && (await chip().innerText()).includes(`src/app.ts:${line}`), `real IDE selection line ${line}`);
}
function body(index) {
  return model.turnRequests[index].messages.map(({ content }) => typeof content === "string"
    ? content : content.map((part) => part.text ?? "").join("\n")).join("\n");
}
async function result(index) {
  await until(() => model.turnRequests.length >= index + 1, `provider turn ${index + 1}`);
  await page.locator('[data-testid^="v4-row-"]').getByText(ANSWERS[index], { exact: true }).waitFor({ timeout: 45_000 });
  assert.equal(model.turnRequests.length, index + 1);
}
async function screenshot(name) { await page.screenshot({ path: join(directory, `${name}.png`), fullPage: true, timeout: 5_000 }); }
function exited(child) { return child.exitCode !== null || child.signalCode !== null; }
async function cleanupApplication(name, owner) {
  if (!owner) return;
  const child = owner.process();
  await bounded(owner.close(), `${name} close`, 10_000).catch((error) => report.cleanupErrors.push(error.message));
  if (!exited(child)) {
    report.cleanupErrors.push(`${name} required SIGTERM after close`);
    try { child.kill("SIGTERM"); } catch (error) { report.cleanupErrors.push(`${name}: ${error.message}`); }
  }
  await until(() => exited(child), `${name} process exit`, 5_000).catch((error) => report.cleanupErrors.push(error.message));
  const observed = report.processes.find((entry) => entry.pid === child.pid);
  if (observed) Object.assign(observed, { terminal: exited(child), exitCode: child.exitCode, signal: child.signalCode });
}
async function launchDesktop() {
  app = await _electron.launch({ executablePath: require("electron"), args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")], env: { ...fixture.env, ORVLET_DESKTOP_HOME_DIR: directory, ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"), ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"), ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet IDE companion ${process.pid}`, ORVLET_HOME: join(directory, ".orvlet"), LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" }, timeout: 45_000 });
  report.processes.push({ app: "Orvlet", pid: app.process().pid });
  app.process().stdout.on("data", (value) => logs.push(String(value))); app.process().stderr.on("data", (value) => logs.push(String(value)));
  page = await app.firstWindow(); page.setDefaultTimeout(20_000); page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
}
async function launchEditor() {
  editor = await _electron.launch({ executablePath: prepared.executable, args: [...prepared.args, "--new-window", "--skip-welcome", "--skip-release-notes", "--disable-gpu", fixture.workspace, "--goto", join(fixture.workspace, "src/app.ts") + ":2:1"], env: prepared.env, timeout: 60_000 });
  report.processes.push({ app: "VS Code Insiders", pid: editor.process().pid });
  editor.process().stdout.on("data", (value) => editorLogs.push(String(value))); editor.process().stderr.on("data", (value) => editorLogs.push(String(value)));
  code = await editor.firstWindow(); code.setDefaultTimeout(20_000);
  assert.equal(await editor.evaluate(({ app }) => app.getPath("userData")), prepared.profile);
}
const watchdog = setTimeout(() => {
  watchdogFailure = Error(`Observer watchdog expired during ${report.phase}`);
  report.failure ??= watchdogFailure.message;
  void record("watchdog", "Close only these disposable fixture applications.").catch(() => {});
  for (const owner of [editor, app]) if (owner) void owner.close().catch(() => {});
}, 25 * 60_000);
try {
  console.log("VS Code companion acceptance directory:", directory);
  prepared = await prepareCompanion(fixture); report.editor = prepared.evidence;
  await launchDesktop();
  assert.equal(await stat(bridgeFile).then(() => true).catch(() => false), false);
  await launchEditor();
  await record("bridge-off", "In native VS Code, trust ONLY the disposable project if asked. Open src/helper.ts as a retained tab, return to src/app.ts and select exactly line 2 (no edit). Confirm Orvlet status is not connected; add 'bridge-off' to operator-checkpoints.json. Then enable Orvlet Settings → MCP → Use Orvlet from other apps, return to composer, and change/reselect line 2 in VS Code to publish a new event.");
  await manual("bridge-off"); assert.equal(model.turnRequests.length, 0);
  await selection(); assert.equal(await chip().getAttribute("data-ide-context-included"), "false");
  await screenshot("excluded-context");
  await check("Real installed extension publishes active file/line selection through the actual bridge; no context is included and no model turn starts automatically");
  await record("send-excluded", "In Orvlet send 'VS Code omitted selection check.' without Include.");
  await result(0); assert.ok(!body(0).includes(SELECTION));
  await check("Normal task request omits the unselected IDE context");
  await record("send-included", "In VS Code change/reselect line 2 if needed. In Orvlet hover the chip and verify helper.ts is listed; click Include and send 'VS Code included selection check.'.");
  await result(1); assert.ok(body(1).includes(SELECTION)); assert.match(body(1), /src\/app\.ts:2/u); assert.match(body(1), /src\/helper\.ts/u); assert.match(body(1), /userselect/u);
  await until(async () => await chip().count() === 0, "included context consumed once");
  await screenshot("included-result");
  await check("Explicit Include serializes the real line selection and open-file list into one normal task request, then consumes the chip");
  await record("pause", "In VS Code select line 3, then wait for the Orvlet chip to show :3. Run command palette 'Orvlet: Pause sharing'. After Orvlet chip clears, add 'paused' to operator-checkpoints.json.");
  await manual("paused"); assert.equal(await chip().count(), 0); assert.equal(model.turnRequests.length, 2);
  await record("resume-remove", "Run 'Orvlet: Resume sharing' in VS Code; verify chip returns. In Orvlet remove the chip using its ×. Then add 'removed' to operator-checkpoints.json.");
  await manual("removed"); assert.equal(await chip().count(), 0); assert.equal(model.turnRequests.length, 2);
  await check("Native Pause/Resume and composer Remove clear received context without starting another task");
  await record("secret-file", "In VS Code open the fixture .env and select its single line. Orvlet must show only the filename, not the synthetic secret text. Click Include and send 'VS Code secret filename check.'.");
  await result(2); assert.ok(!body(2).includes(SECRET)); assert.match(body(2), /\.env/u);
  await check("Secret file supplies only its filename; synthetic secret text never reaches the task request");
  await record("outside-file", `In VS Code return to src/app.ts and select line2 until its chip appears. Then open ${join(directory, "outside.ts")} and select its text. Confirm chip clears, then add 'outside-cleared' to operator-checkpoints.json.`);
  await manual("outside-cleared"); assert.equal(await chip().count(), 0); assert.equal(model.turnRequests.length, 3);
  await check("Moving the real editor outside its workspace clears prior shared context");
  await record("decline-new", "Return to src/app.ts and select line2. Run 'Orvlet: Ask Orvlet about selection', choose New task…, question 'Cancelled IDE task must not run.', Ask before changes. In the REAL Orvlet sheet decline Start. Confirm the extension reports refusal, then add 'new-declined' to operator-checkpoints.json.");
  await manual("new-declined"); await delay(400); assert.equal(model.turnRequests.length, 3);
  await check("Declining the real new-task sheet starts no task request");
  await record("accept-new", "Repeat Ask about selection → New task…, question 'Approved IDE task with selection.', Ask before changes; click Start Task in Orvlet. Click the extension's Open in Orvlet offer.");
  await result(3); assert.ok(body(3).includes(SELECTION)); assert.match(body(3), /Approved IDE task with selection/u);
  await screenshot("approved-new-task");
  await check("Real command palette and approved Start Task sheet create a task with selected context; Open in Orvlet displays its completed turn");
  await record("decline-existing", "Ask about selection again, choose an existing fixture task, message 'Cancelled IDE follow-up must not run.'. Decline the REAL Orvlet Send sheet; confirm refusal and add 'send-declined' to operator-checkpoints.json.");
  await manual("send-declined"); await delay(400); assert.equal(model.turnRequests.length, 4);
  await check("Declining the existing-task Send sheet creates no follow-up request");
  await record("accept-existing", "Ask about selection → existing task, message 'Approved IDE follow-up.'. Confirm Send in Orvlet and click Open in Orvlet. Then run the separate 'Orvlet: Open task in Orvlet' command, choose that task and add 'open-task' to operator-checkpoints.json.");
  await result(4); assert.ok(body(4).includes(SELECTION)); assert.match(body(4), /Approved IDE follow-up/u); await manual("open-task");
  await check("Approved existing-task Send carries selected context once; separate native Open task command routes to the task");
  await record("bridge-off-final", "Turn Use Orvlet from other apps OFF in Orvlet Settings → MCP; return to composer. Trigger a new VS Code selection, verify not-connected status and add 'final-disconnected' to operator-checkpoints.json. Quit ONLY the disposable VS Code window/application using native UI.");
  await manual("final-disconnected"); await until(async () => !await stat(bridgeFile).then(() => true).catch(() => false), "bridge file removed");
  assert.equal(await chip().count(), 0); assert.equal(model.turnRequests.length, 5);
  report.fileHashes = await verifyCompanionFiles(prepared);
  assert.deepEqual(report.errors, []); await check("Disabling the real bridge clears context and disconnects companion; all fixture source bytes are unchanged");
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error); await record("failed", "Keep the primary failure; cleanup follows.");
  for (const [name, window] of [["orvlet", page], ["vscode", code]]) if (window && !window.isClosed()) {
    await bounded(window.screenshot({ path: join(directory, `failure-${name}.png`), fullPage: true, timeout: 3_000 }), "failure screenshot", 4_000).catch(() => {});
    await writeFile(join(directory, `failure-${name}.txt`), await bounded(window.locator("body").innerText({ timeout: 3_000 }), "failure text", 4_000).catch(() => ""));
  }
} finally {
  clearTimeout(watchdog);
  for (const [name, owner] of [["editor", editor], ["desktop", app]]) await cleanupApplication(name, owner);
  await bounded(model.close(), "scripted provider close", 5_000).catch((error) => report.cleanupErrors.push(error.message));
  await writeFile(join(directory, "desktop.log"), logs.join("")); await writeFile(join(directory, "editor.log"), editorLogs.join(""));
  report.providerRequests = model.turnRequests.map((request, index) => ({ index, messages: request.messages }));
  report.passed = report.passed && report.cleanupErrors.length === 0 && report.processes.every((entry) => entry.terminal === true);
  await record(report.passed ? "passed" : "failed", "No user profile or source file was changed.");
}
if (!report.passed) process.exitCode = 1;
