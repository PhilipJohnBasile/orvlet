import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const exec = promisify(execFile);
const fixture = await createAcpHome(1); // No model request is made; this loopback endpoint is unused.
const directory = fixture.home;
const cwd = fixture.workspace;
const report = {
  directory,
  scope:
    "Source Electron Git Graph/Reflog controls through actual Host IGitService and real temporary Git repository; no model or synthetic Git adapter",
  checks: [],
  errors: [],
};
const logs = [];
async function git(...args) {
  return (
    await exec("git", args, {
      cwd,
      env: {
        ...fixture.env,
        GIT_AUTHOR_NAME: "Reflog UI Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Reflog UI Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    })
  ).stdout.trim();
}
async function state() {
  return {
    head: await git("rev-parse", "HEAD"),
    branch: await git("symbolic-ref", "HEAD"),
    index: (await readFile(join(cwd, ".git/index"))).toString("base64"),
    staged: await git("diff", "--cached"),
    unstaged: await git("diff"),
    status: await git("status", "--porcelain=v1"),
    untracked: await readFile(join(cwd, "keep-untracked.txt"), "utf8"),
  };
}
await git("init", "-q", "-b", "main");
await git("config", "commit.gpgsign", "false");
await writeFile(join(cwd, "tracked.txt"), "initial\n");
await git("add", ".");
await git("commit", "-qm", "Initial reflog fixture");
await git("commit", "--allow-empty", "-qm", "Lost commit for UI recovery");
const lost = await git("rev-parse", "HEAD");
await git("reset", "--hard", "HEAD~1");
await writeFile(join(cwd, "tracked.txt"), "staged\n");
await git("add", "tracked.txt");
await writeFile(join(cwd, "tracked.txt"), "unstaged\n");
await writeFile(join(cwd, "keep-untracked.txt"), "preserve untracked contents\n");
await writeFile(
  join(directory, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: cwd, workspacePurpose: "project" }],
    recentProjects: [cwd],
  }),
);
const before = await state();
let app, page, pid;
function kill() {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}
const watchdog = setTimeout(kill, 150_000);
process.once("exit", kill);
try {
  console.log("Reflog UI acceptance directory:", directory);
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
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet reflog acceptance ${process.pid}`,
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
  await page.getByTestId("v4-composer-input").fill("Keep this unsent task draft.");
  await page.getByRole("button", { name: "Switch Git branch", exact: true }).first().click();
  await page.getByRole("button", { name: "Git Graph", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Git Graph", exact: true });
  await dialog.waitFor();
  await dialog.getByRole("button", { name: "Reflog", exact: true }).click();
  await dialog.getByRole("heading", { name: "Local reflog", exact: true }).waitFor();
  const entry = dialog
    .locator(`[data-reflog-commit="${lost}"]`)
    .filter({ hasText: "Lost commit for UI recovery" })
    .first();
  await entry.click();
  await dialog.getByLabel("New branch name", { exact: true }).fill("main");
  await dialog.getByRole("button", { name: "Create recovery branch", exact: true }).click();
  await dialog.getByRole("alert").filter({ hasText: "must not already exist" }).waitFor();
  assert.deepEqual(await state(), before);
  report.checks.push({
    name: "Existing branch refusal through real controls leaves dirty checkout intact",
    passed: true,
  });
  await dialog.getByLabel("New branch name", { exact: true }).fill("recovered/from-reflog-ui");
  await dialog.getByRole("button", { name: "Create recovery branch", exact: true }).click();
  await dialog
    .getByRole("status")
    .filter({ hasText: "Created recovered/from-reflog-ui" })
    .waitFor();
  assert.equal(await git("rev-parse", "refs/heads/recovered/from-reflog-ui"), lost);
  assert.deepEqual(await state(), before);
  report.checks.push({
    name: "Selected lost commit recovered into explicit new branch via actual Host",
    passed: true,
    commitId: lost,
  });
  report.checks.push({
    name: "HEAD, index bytes, staged and unstaged patches, status and untracked bytes unchanged",
    passed: true,
  });
  await page.screenshot({ path: join(directory, "recovered-branch.png"), fullPage: true });
  await dialog.getByRole("button", { name: "Refresh reflog", exact: true }).click();
  await dialog
    .locator(`[data-reflog-commit="${lost}"]`)
    .filter({ hasText: "Orvlet reflog recovery" })
    .first()
    .waitFor();
  assert.equal(await dialog.getByLabel("New branch name", { exact: true }).count(), 0);
  report.checks.push({
    name: "Explicit refresh reads new Git reflog and clears selection",
    passed: true,
  });
  await page.keyboard.press("Escape");
  assert.equal(
    await page.getByTestId("v4-composer-input").innerText(),
    "Keep this unsent task draft.",
  );
  report.checks.push({
    name: "Closing recovery returns to unchanged unsent task draft",
    passed: true,
  });
  assert.deepEqual(report.errors, []);
  console.log("Reflog joined UI acceptance:", report.checks.length, "passed");
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  if (page)
    await page.screenshot({ path: join(directory, "failure.png"), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  await writeFile(join(directory, "desktop.log"), logs.join(""));
  await app?.close().catch(() => {});
  kill();
  clearTimeout(watchdog);
  process.removeListener("exit", kill);
  console.log("Receipt:", join(directory, "receipt.json"));
}
