// Real source app, Files editor, workspace Host and subprocesses; no replacement service or UI.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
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
const model = await startFakeModel([]);
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
const fileName = ("selection " + String.fromCodePoint(0x6587) + ".txt");
const file = join(fixture.workspace, fileName);
const original = "KEEP\r\nbanana\r\napple\r\nKEEP";
const normalized = original.replaceAll("\r\n", "\n");
const replaced = "KEEP\napple\nbanana\nKEEP";
await writeFile(file, original);
await writeFile(
  join(directory, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [
      { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
    ],
    recentProjects: [fixture.workspace],
  }),
);
const report = { directory, file, checks: [], errors: [], passed: false };
const logs = [];
let app, page, pid;
const kill = () => {
  if (pid)
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
};
const watchdog = setTimeout(kill, 150_000);
process.once("exit", kill);
async function waitFor(read, label) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await read()) return;
    await delay(75);
  }
  throw Error(`Timed out: ${label}`);
}
// The editor is a CodeMirror view (specs/file-editor.md); its text is the rendered lines.
const editor = () => page.getByTestId("file-editor-content");
const editorText = () =>
  page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="file-editor-content"] .cm-line')]
      .map((line) => line.textContent)
      .join("\n"),
  );
async function fillEditor(text) {
  await editor().click();
  await page.keyboard.press("Meta+a");
  await page.keyboard.insertText(text);
}
async function select(start = 5, end = 18) {
  await editor().click();
  await page.keyboard.press("Meta+ArrowUp");
  for (let index = 0; index < start; index += 1) await page.keyboard.press("ArrowRight");
  for (let index = start; index < end; index += 1) await page.keyboard.press("Shift+ArrowRight");
  await waitFor(
    () => page.getByTestId("file-editor-filter").isEnabled(),
    "selection action enabled",
  );
}
async function start(command, doubleRun = false) {
  await select();
  await page.getByTestId("file-editor-filter").click();
  await page.getByTestId("selection-filter-command").fill(command);
  const button = page.getByTestId("selection-filter-run");
  if (doubleRun)
    await button.evaluate((element) => {
      element.click();
      element.click();
    });
  else await button.click();
}
async function success(command, expected, doubleRun = false) {
  await start(command, doubleRun);
  await page.getByTestId("selection-filter-output").waitFor();
  assert.equal(await page.getByTestId("selection-filter-output").textContent(), expected);
}
async function closeDialog() {
  await page
    .getByTestId("selection-filter-dialog")
    .locator('[data-slot="dialog-footer"]')
    .getByRole("button", { name: "Close", exact: true })
    .click();
  await page.getByTestId("selection-filter-dialog").waitFor({ state: "hidden" });
}
try {
  console.log("Selection filter acceptance directory:", directory);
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
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet selection filter acceptance ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 45_000,
  });
  pid = app.process().pid;
  app.process().stdout.on("data", (data) => logs.push(String(data)));
  app.process().stderr.on("data", (data) => logs.push(String(data)));
  page = await app.firstWindow();
  page.on("pageerror", (error) => report.errors.push(error.message));
  page.on("console", (message) => logs.push(`renderer:${message.type()}: ${message.text()}\n`));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
  await page.getByTestId(`workspace-item-${fixture.workspace}`).hover();
  await page.getByRole("button", { name: "Show files", exact: true }).click();
  const fileRow = page.getByRole("treeitem").filter({ hasText: fileName });
  await fileRow.click();
  await editor().waitFor();
  assert.equal(await editorText(), normalized);
  const sourceTab = await page
    .locator("[data-side-pane-tab-id]")
    .first()
    .getAttribute("data-side-pane-tab-id");

  await success("printf x >> selection-admission-count; sort", "apple\nbanana\n", true);
  assert.equal(
    await readFile(join(fixture.workspace, "selection-admission-count"), "utf8"),
    "x",
    "rapid Run activation must admit exactly one side-effecting command",
  );
  assert.equal(await readFile(file, "utf8"), original, "Run never saves the source");
  await page.screenshot({ path: join(directory, "review-filter-output.png"), fullPage: true });
  await page.getByTestId("selection-filter-replace").click();
  await waitFor(
    async () => (await editorText()) === replaced,
    "replacement updates actual draft",
  );
  assert.equal(await readFile(file, "utf8"), original, "replacement remains unsaved");
  await editor().press("Meta+z");
  await waitFor(
    async () => (await editorText()) === normalized,
    "editor Undo restores selected text",
  );
  report.checks.push({
    name: "Files tree → real editor → Host stdin sort → exact newline preview → unsaved replacement → editor Undo",
  });

  await success("sort", "apple\nbanana\n");
  await page.getByTestId("selection-filter-replace").click();
  await waitFor(async () => (await editorText()) === replaced, "second replacement");
  await page.getByTestId("file-editor-save").click();
  const saved = replaced.replaceAll("\n", "\r\n");
  await waitFor(
    async () => (await readFile(file, "utf8")) === saved,
    "explicit Save preserves CRLF and missing final newline",
  );
  report.checks.push({
    name: "Only explicit Save commits replacement through existing file hash-precondition path",
  });

  await success("tr '[:lower:]' '[:upper:]'", "APPLE\nBANANA\n");
  const tabsBefore = await page.locator("[data-side-pane-tab-id]").count();
  await page.getByTestId("selection-filter-open-output").click();
  await waitFor(
    async () => (await page.locator("[data-side-pane-tab-id]").count()) > tabsBefore,
    "separate output tab",
  );
  // The code preview renders inside a shadow root; body.innerText excludes that visible text.
  await page.getByText("APPLE", { exact: true }).waitFor({ state: "visible" });
  await page.getByText("BANANA", { exact: true }).waitFor({ state: "visible" });
  await page.screenshot({ path: join(directory, "separate-filter-output.png"), fullPage: true });
  assert.equal(await readFile(file, "utf8"), saved);
  await page.locator(`[data-side-pane-tab-id="${sourceTab}"]`).click();
  assert.equal(await editorText(), replaced);
  report.checks.push({
    name: "Open output uses separate preview tab and preserves source draft and bytes",
  });

  for (const command of ["printf partial; exit 7", "printf '\\377'"]) {
    await start(command);
    await page.getByTestId("selection-filter-error").waitFor();
    assert.equal(await page.getByTestId("selection-filter-replace").count(), 0);
    await closeDialog();
    assert.equal(await editorText(), replaced);
    assert.equal(await readFile(file, "utf8"), saved);
  }
  report.checks.push({
    name: "Nonzero and invalid UTF-8 command output cannot replace the actual draft",
  });

  await start("sleep 30 & echo $! > selection-child.pid; wait");
  await waitFor(
    async () =>
      Boolean(
        await readFile(join(fixture.workspace, "selection-child.pid"), "utf8").catch(() => ""),
      ),
    "owned child started",
  );
  const childPid = Number(await readFile(join(fixture.workspace, "selection-child.pid"), "utf8"));
  await page.getByTestId("selection-filter-cancel").click();
  await page.getByTestId("selection-filter-error").waitFor();
  await waitFor(() => {
    try {
      process.kill(childPid, 0);
      return false;
    } catch {
      return true;
    }
  }, "Cancel terminates owned child");
  await closeDialog();
  assert.equal(await editorText(), replaced);
  report.checks.push({
    name: "Actual Cancel control terminates Host command and child without modifying draft",
    childPid,
  });

  await start("sleep 1; cat");
  await closeDialog();
  await fillEditor("New draft after closing filter\n");
  await delay(1300);
  assert.equal(await editorText(), "New draft after closing filter\n");
  assert.equal(await readFile(file, "utf8"), saved);
  report.checks.push({ name: "Closed filter completion cannot overwrite a later user draft" });
  assert.equal(model.turnRequests.length, 0);
  report.modelTurns = model.turnRequests.length;
  report.passed = report.errors.length === 0;
  if (!report.passed) process.exitCode = 1;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await page?.screenshot({ path: join(directory, "failure.png"), fullPage: true }).catch(() => {});
  if (page)
    await writeFile(
      join(directory, "failure-body.txt"),
      await page
        .locator("body")
        .innerText()
        .catch(() => ""),
    );
  process.exitCode = 1;
} finally {
  await app?.close().catch(() => {});
  kill();
  await model.close();
  clearTimeout(watchdog);
  process.off("exit", kill);
  report.limitations =
    "Source-built macOS app with real local workspace Host and shell commands. No actual remote Host or packaged-app acceptance; isolated provider received no agent turns.";
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  await writeFile(join(directory, "process.log"), logs.join(""));
  console.log(JSON.stringify(report, null, 2));
}
