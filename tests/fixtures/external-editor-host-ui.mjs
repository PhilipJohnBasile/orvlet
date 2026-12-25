// Observes the real composer/Main/editor path. Native UI actions are performed separately.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const model = await startFakeModel([]);
const fixture = await createAcpHome(model.port), directory = fixture.home;
// Keep UNIX socket paths below macOS's limit as well as isolating draft files.
const temporary = await mkdtemp("/private/tmp/orvlet-editor-");
await writeFile(join(directory, ".orvlet/v2/setting.json"), JSON.stringify({
  chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
  lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
  recentProjects: [fixture.workspace],
}));
const report = { directory, scope: "Actual source desktop and native TextEdit; observer-only fixture, no platform/editor replacement, no model request", checks: [], errors: [], passed: false };
const original = "External editor acceptance draft.";
const edited = "Edited in the real TextEdit window.\nReturned to Orvlet without sending.";
let app, page;
const logs = [];
async function record(phase) {
  report.phase = phase;
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ phase, directory, original, edited }));
}
async function until(read, label, timeout = 150_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await read()) return; await delay(100); }
  throw Error(`Timed out: ${label}`);
}
async function drafts() { return (await readdir(temporary)).filter((name) => name.startsWith("orvlet-draft-")); }
async function inspectDraft(expected) {
  const folders = await drafts(); assert.equal(folders.length, 1);
  const folder = join(temporary, folders[0]), file = join(folder, "draft.md");
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(await readFile(file, "utf8"), expected);
  assert.equal(await page.getByTestId("v4-composer-input").getAttribute("contenteditable"), "false");
  assert.equal(model.turnRequests.length, 0);
  report.currentDraft = file;
}
try {
  app = await _electron.launch({ executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
    env: { ...fixture.env, TMPDIR: temporary, VISUAL: "/usr/bin/open -W -n -a TextEdit", EDITOR: "",
      ORVLET_DESKTOP_HOME_DIR: directory, ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet external editor ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"), LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" }, timeout: 45_000 });
  report.pid = app.process().pid;
  app.process().stdout.on("data", (chunk) => logs.push(String(chunk)));
  app.process().stderr.on("data", (chunk) => logs.push(String(chunk)));
  page = await app.firstWindow(); page.on("pageerror", (error) => report.errors.push(error.message));
  const composer = page.getByTestId("v4-composer-input");
  const status = page.getByTestId("composer-external-editor-status");
  await composer.waitFor({ timeout: 45_000 });
  await record("awaiting native composer entry and Control+G");
  await status.waitFor({ timeout: 150_000 });
  await inspectDraft(original); await record("awaiting native TextEdit edit, save and quit");
  await status.waitFor({ state: "hidden", timeout: 150_000 });
  await until(async () => (await composer.innerText()).trim() === edited, "edited composer text");
  assert.equal(await composer.getAttribute("contenteditable"), "true");
  assert.deepEqual(await drafts(), []); assert.equal(model.turnRequests.length, 0);
  await page.screenshot({ path: join(directory, "returned-draft.png"), fullPage: true });
  report.checks.push("Real native edit/save/quit returns changed draft, restores editing, removes private file and sends no model request");
  await record("awaiting second native Control+G and unchanged TextEdit quit");
  await status.waitFor({ timeout: 150_000 });
  await inspectDraft(edited); await record("awaiting unchanged TextEdit quit");
  await status.waitFor({ state: "hidden", timeout: 150_000 });
  assert.equal((await composer.innerText()).trim(), edited);
  assert.equal(await composer.getAttribute("contenteditable"), "true");
  assert.deepEqual(await drafts(), []); assert.equal(model.turnRequests.length, 0);
  report.checks.push("Unchanged native editor round preserves draft and restores editing with private temporary cleanup");
  assert.deepEqual(report.errors, []); report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  if (page) await page.screenshot({ path: join(directory, "failure.png"), fullPage: true, timeout: 5_000 }).catch(() => undefined);
} finally {
  if (app) await app.close().catch((error) => report.errors.push(error.message));
  await model.close();
  await writeFile(join(directory, "desktop.log"), logs.join(""));
  await record(report.passed ? "passed" : "failed");
}
if (!report.passed) process.exitCode = 1;
