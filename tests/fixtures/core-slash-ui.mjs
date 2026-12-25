import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createAcpHome,
  startFakeModel,
} from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const exec = promisify(execFile);
const model = await startFakeModel([]);
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
await exec("git", ["init", "-q"], { cwd: fixture.workspace });
await writeFile(join(fixture.workspace, "tracked.txt"), "staged fixture line\n");
await exec("git", ["add", "tracked.txt"], { cwd: fixture.workspace });
await writeFile(join(fixture.workspace, "tracked.txt"), "unstaged fixture line\n");
await writeFile(join(fixture.workspace, "reference.txt"), "Reference fixture content\n");
const attachmentPath = join(directory, "kept-attachment.txt");
await writeFile(attachmentPath, "Keep this attachment through every local command.\n");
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
const report = {
  directory,
  scope:
    "Actual source desktop composer, Git pane and mention picker; real Host/stdio agent; disposable local provider",
  checks: [],
  errors: [],
};
let app, page, pid;
const logs = [];
const kill = () => {
  if (pid)
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
};
const watchdog = setTimeout(kill, 210_000);
process.once("exit", kill);
async function waitFor(read, label) {
  for (let i = 0; i < 200; i++) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw Error(`Timed out: ${label}`);
}
async function launch() {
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
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet core slash acceptance ${process.pid}`,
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
  page.on("console", (message) => logs.push(`renderer:${message.type()}: ${message.text()}\n`));
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
  await waitFor(() => page.getByTestId("v4-composer-input").isEditable(), "composer editable");
}
const editor = () => page.getByTestId("v4-composer-input");
async function submit(text) {
  await editor().fill(text);
  await editor().press("Escape");
  await page.getByTestId("v4-composer-send").click();
}
async function retained() {
  assert.ok(
    await page.getByText("kept-attachment.txt", { exact: true }).count(),
    "draft attachment is retained",
  );
}
try {
  console.log("Core slash acceptance directory:", directory);
  await launch();
  await submit("Create the fixture task.");
  await page.getByText("Done.", { exact: true }).waitFor();
  await waitFor(() => page.locator("[data-task-item-key]").count(), "created task in sidebar");
  const oldTaskKey = await page
    .locator("[data-task-item-key]")
    .first()
    .getAttribute("data-task-item-key");
  const oldTaskTestId = await page
    .locator("[data-task-item-key]")
    .first()
    .getAttribute("data-testid");
  assert.ok(oldTaskTestId);
  assert.equal(model.turnRequests.length, 1);
  await page.locator('input[type="file"]').first().setInputFiles(attachmentPath);
  await waitFor(
    () => page.getByText("kept-attachment.txt", { exact: true }).count(),
    "attachment visible",
  );
  await submit("/status");
  await page.getByRole("dialog").filter({ hasText: "Context usage" }).waitFor();
  await retained();
  await page.screenshot({ path: join(directory, "status-with-attachment.png"), fullPage: true });
  await page.keyboard.press("Escape");
  await waitFor(async () => !(await page.getByRole("dialog").count()), "context closed");
  assert.equal((await editor().innerText()).trim(), "");
  report.checks.push({ name: "status opens actual context dialog and retains attachment" });

  for (const text of [
    "/status unexpected",
    "/diff unexpected",
    "/mention unexpected",
    "/model unexpected",
    "/new unexpected",
  ]) {
    await submit(text);
    assert.equal((await editor().innerText()).trim(), text);
    await retained();
  }
  report.checks.push({ name: "invalid arguments retain exact text and attachment" });

  await submit("/model");
  await page.getByRole("menuitemradio").filter({ hasText: "fixture-model" }).first().waitFor();
  await page.getByRole("menuitemradio").filter({ hasText: "fixture-model" }).first().click();
  await waitFor(
    () =>
      page
        .getByRole("menu")
        .count()
        .then((count) => count === 0),
    "model picker closes after selection",
  );
  await retained();
  report.checks.push({
    name: "literal model opens existing picker and selects configured model with attachment kept",
  });

  await submit("/diff");
  await page.getByText("tracked.txt", { exact: true }).first().waitFor();
  await page.getByText("tracked.txt", { exact: true }).first().click();
  await page.getByText("unstaged fixture line", { exact: true }).waitFor();
  await retained();
  await page.screenshot({ path: join(directory, "unstaged-diff.png"), fullPage: true });
  await submit("/diff staged");
  await page.getByText("Staged", { exact: true }).first().waitFor();
  await page.getByText("staged fixture line", { exact: true }).waitFor();
  await retained();
  report.checks.push({ name: "diff opens actual Git review with staged and unstaged changes" });

  await page.locator("[data-side-pane-tab-close]").first().click();
  await submit("/mention");
  await waitFor(
    async () => (await editor().innerText()).trim() === "@",
    "mention command becomes picker trigger",
  );
  await page.getByText("reference.txt", { exact: true }).first().waitFor();
  await page.getByText("reference.txt", { exact: true }).first().click();
  await waitFor(
    async () => (await editor().innerText()).includes("reference.txt"),
    "actual reference selected",
  );
  await retained();
  await page.screenshot({ path: join(directory, "mention-with-attachment.png"), fullPage: true });
  report.checks.push({
    name: "mention opens actual picker, selection stays in draft with attachment",
  });
  assert.equal(model.turnRequests.length, 1);
  await submit("/new");
  await waitFor(
    async () =>
      (await editor().innerText()).trim() === "" &&
      !(await page.getByText("kept-attachment.txt", { exact: true }).count()),
    "new empty task draft",
  );
  assert.equal(await page.locator('[data-session-id="draft"]').count(), 1);
  assert.equal(model.turnRequests.length, 1, "new never sends a command or summary");
  await submit("/new");
  assert.equal(
    (await editor().innerText()).trim(),
    "/new",
    "new in existing empty draft retains draft",
  );
  await page.getByTestId(oldTaskTestId).click();
  await waitFor(
    () => page.getByText("kept-attachment.txt", { exact: true }).count(),
    "old task attachment restored",
  );
  assert.equal(
    (await editor().innerText()).trim(),
    "",
    "old command does not reappear as a prompt",
  );
  await page.screenshot({ path: join(directory, "new-restored-old-draft.png"), fullPage: true });
  report.checks.push({
    name: "new opens empty draft via Root, retains old attachment on return and never sends command text",
    oldTaskKey,
  });

  await app.close();
  kill();
  pid = undefined;
  app = undefined;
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
  await submit("/status");
  await page.getByRole("dialog").filter({ hasText: "Context usage" }).waitFor();
  await page.keyboard.press("Escape");
  await submit("/mention");
  await waitFor(async () => (await editor().innerText()).trim() === "@", "picker without provider");
  await page.screenshot({ path: join(directory, "no-provider-mention.png"), fullPage: true });
  report.checks.push({
    name: "local status and mention remain reachable after provider removal/restart",
  });
  assert.equal(model.turnRequests.length, 1);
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
  await app?.close().catch((error) => report.errors.push(String(error)));
  kill();
  await model.close();
  clearTimeout(watchdog);
  process.off("exit", kill);
  await writeFile(
    join(directory, "receipt.json"),
    JSON.stringify({ ...report, modelTurns: model.turnRequests.length }, null, 2),
  );
  await writeFile(join(directory, "logs.txt"), logs.join(""));
  console.log(
    JSON.stringify({
      receipt: join(directory, "receipt.json"),
      checks: report.checks.length,
      errors: report.errors,
    }),
  );
}
