import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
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
const model = await startFakeModel([
  { text: ["First persisted link target."] },
  { text: ["Second persisted link target."] },
]);
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
const workspace = join(directory, ('Unicode ' + String.fromCodePoint(0x6587) + ' "task" project'));
await mkdir(workspace);
await writeFile(
  join(directory, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [
      { kind: "local", workspacePath: workspace, workspacePurpose: "project" },
    ],
    recentProjects: [workspace],
  }),
);
let app, page, pid;
const logs = [];
const report = { directory, workspace, checks: [], errors: [], passed: false };
const kill = () => {
  if (pid)
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
};
const watchdog = setTimeout(kill, 160_000);
process.once("exit", kill);
async function waitFor(read, label) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await read()) return;
    await delay(75);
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
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet task links acceptance ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 45_000,
  });
  pid = app.process().pid;
  app.process().stdout.on("data", (value) => logs.push(String(value)));
  app.process().stderr.on("data", (value) => logs.push(String(value)));
  page = await app.firstWindow();
  page.on("console", (message) => logs.push(`renderer:${message.type()}: ${message.text()}\n`));
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
  await waitFor(() => page.getByTestId("v4-composer-input").isEditable(), "composer ready");
  await app.evaluate(({ dialog }) => {
    globalThis.__taskLinkRefusals = [];
    const original = dialog.showMessageBox;
    dialog.showMessageBox = async (...args) => {
      const options = args.at(-1);
      if (options?.message === "Orvlet did not run the shortcut") {
        globalThis.__taskLinkRefusals.push(options.detail);
        return { response: 0, checkboxChecked: false };
      }
      return original(...args);
    };
  });
}
const pane = () =>
  page.locator("[data-session-id]").filter({ has: page.getByTestId("v4-composer-input") });
const row = (id) => page.locator(`[data-task-item-key*="${id}"]`).first();
async function submit(text) {
  await page.getByTestId("v4-composer-input").fill(text);
  await page.getByTestId("v4-composer-input").press("Escape");
  await page.getByTestId("v4-composer-send").click();
}
async function copyLink(id) {
  await row(id).click();
  await page.getByTestId("workspace-more-button").click();
  await page.getByRole("menu").waitFor();
  await page.getByTestId("task-copy-link").click();
  return app.evaluate(({ clipboard }) => clipboard.readText());
}
async function openLink(link) {
  return app.evaluate(({ app }, url) => {
    let prevented = false;
    app.emit(
      "open-url",
      {
        preventDefault() {
          prevented = true;
        },
      },
      url,
    );
    return prevented;
  }, link);
}
async function refuse(link, expression) {
  const before = await app.evaluate(() => globalThis.__taskLinkRefusals.length);
  const previous = await pane().getAttribute("data-session-id");
  assert.equal(await openLink(link), true);
  await waitFor(
    async () => (await app.evaluate(() => globalThis.__taskLinkRefusals.length)) > before,
    "bounded native refusal",
  );
  const message = await app.evaluate(() => globalThis.__taskLinkRefusals.at(-1));
  assert.match(message, expression);
  assert.equal(await pane().getAttribute("data-session-id"), previous);
  return message;
}
try {
  console.log(`Task links acceptance directory: ${directory}`);
  await launch();
  await submit("Create first saved task for task-link acceptance.");
  await pane().getByText("First persisted link target.", { exact: true }).waitFor();
  const first = await pane().getAttribute("data-session-id");
  assert.ok(first && first !== "draft");
  await waitFor(() => row(first).count(), "first saved task row");
  const firstLink = await copyLink(first);
  const parsed = new URL(firstLink);
  assert.equal(parsed.protocol, "orvlet:");
  assert.equal(parsed.searchParams.get("id"), first);
  assert.equal(parsed.searchParams.get("workspace"), workspace);
  assert.equal(parsed.searchParams.has("remoteSessionId"), false);
  report.checks.push({
    name: "Actual task menu copies scoped canonical link to macOS clipboard",
    firstLink,
  });

  await submit("/new");
  await waitFor(
    async () => (await pane().getAttribute("data-session-id")) === "draft",
    "new draft",
  );
  await submit("Create second saved task for task-link acceptance.");
  await pane().getByText("Second persisted link target.", { exact: true }).waitFor();
  const second = await pane().getAttribute("data-session-id");
  assert.notEqual(second, first);
  assert.equal(model.turnRequests.length, 2);
  const taskCount = await page.locator("[data-task-item-key]").count();
  assert.equal(await openLink(firstLink), true);
  await waitFor(
    async () => (await pane().getAttribute("data-session-id")) === first,
    "linked task selected",
  );
  await pane().getByText("First persisted link target.", { exact: true }).waitFor();
  assert.equal(model.turnRequests.length, 2, "opening does not send another agent turn");
  assert.equal(
    await page.locator("[data-task-item-key]").count(),
    taskCount,
    "opening does not create tasks",
  );
  await page.screenshot({ path: join(directory, "linked-task.png"), fullPage: true });
  report.checks.push({
    name: "Main open-url parser/controller/relay reaches existing saved Host task and renderer selection",
    first,
    second,
    taskCount,
  });

  const missing = new URL(firstLink);
  missing.searchParams.set("id", "missing-saved-task");
  report.checks.push({
    name: "Missing task refuses without changing selection",
    message: await refuse(missing.href, /no longer exists/i),
  });
  const other = new URL(firstLink);
  other.searchParams.set("workspace", "remote:ssh:disconnected:" + workspace);
  report.checks.push({
    name: "Same path with inaccessible remote identity cannot fall back to local Host",
    message: await refuse(other.href, /workspace is not available/i),
  });
  const forged = new URL(firstLink);
  forged.searchParams.set("remoteSessionId", "forged-owner");
  report.checks.push({
    name: "Serialized remote owner is rejected at URL boundary",
    message: await refuse(forged.href, /unsupported|repeated/i),
  });

  await row(first).click();
  await page.getByTestId("workspace-more-button").click();
  await page.getByRole("menuitem", { name: "Archive task", exact: true }).click();
  const archiveDialog = page.getByRole("dialog", { name: "Archive this task?", exact: true });
  await archiveDialog.waitFor();
  await archiveDialog.getByTestId("confirm-dialog-confirm").click();
  await waitFor(async () => !(await row(first).count()), "archived task removed from active list");
  await row(second).click();
  await waitFor(
    async () => (await pane().getAttribute("data-session-id")) === second,
    "different task selected before archived link",
  );
  assert.equal(await openLink(firstLink), true);
  await waitFor(
    async () => (await pane().getAttribute("data-session-id")) === first,
    "saved archived task selected through metadata",
  );
  await pane().getByText("First persisted link target.", { exact: true }).waitFor();
  assert.equal(model.turnRequests.length, 2);
  report.checks.push({
    name: "Archived task opens through persisted metadata without a recent-task listing",
  });
  await page.screenshot({ path: join(directory, "archived-linked-task.png"), fullPage: true });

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
  const secondLink = new URL(firstLink);
  secondLink.searchParams.set("id", second);
  assert.equal(await openLink(secondLink.href), true);
  await waitFor(
    async () => (await pane().getAttribute("data-session-id")) === second,
    "persisted link after fresh process with no provider",
  );
  await pane().getByText("Second persisted link target.", { exact: true }).waitFor();
  assert.equal(model.turnRequests.length, 2);
  report.checks.push({
    name: "Fresh Electron process and Host reopen copied target with provider removed and no extra turn",
  });
  report.passed = true;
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
  report.modelTurns = model.turnRequests.length;
  report.limitations =
    "Source app on macOS with disposable local provider. No packaged LaunchServices registration or actual SSH host acceptance. Native failure dialog text is intercepted to avoid blocking the fixture.";
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  await writeFile(join(directory, "process.log"), logs.join(""));
  console.log(JSON.stringify(report, null, 2));
}
