import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const exec = promisify(execFile);
const fixture = await createAcpHome(1); // Unused loopback provider: no model turn is sent.
const directory = fixture.home,
  cwd = fixture.workspace;
const report = {
  directory,
  scope:
    "Source Electron Stashes controls through the actual workspace Host and real disposable Git repository; includes full app restart and existing conflict resolver; no model or synthetic Git adapter",
  checks: [],
  errors: [],
};
const logs = [];
const git = async (...args) =>
  (
    await exec("git", args, {
      cwd,
      timeout: 15_000,
      env: {
        ...fixture.env,
        GIT_AUTHOR_NAME: "Stash UI Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Stash UI Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    })
  ).stdout.trim();
await git("init", "-q", "-b", "main");
await git("config", "user.name", "Stash UI Fixture");
await git("config", "user.email", "fixture@example.invalid");
await git("config", "commit.gpgsign", "false");
await writeFile(join(cwd, "tracked.txt"), "base\n");
await writeFile(join(cwd, ".gitignore"), "ignored.txt\n");
await git("add", ".");
await git("commit", "-qm", "Initial stash fixture");
await writeFile(join(cwd, "tracked.txt"), "staged\n");
await git("add", "tracked.txt");
await writeFile(join(cwd, "tracked.txt"), "unstaged\n");
await writeFile(join(cwd, "untracked.txt"), "untracked contents\n");
await writeFile(join(cwd, "ignored.txt"), "ignored contents\n");
await writeFile(
  join(directory, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: cwd, workspacePurpose: "project" }],
    recentProjects: [cwd],
  }),
);
let app, page, pid, dialog;
function kill() {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}
const watchdog = setTimeout(kill, 240_000);
process.once("exit", kill);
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
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet stash acceptance ${process.pid}`,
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
}
async function openStashes() {
  await page.getByRole("button", { name: "Switch Git branch", exact: true }).first().click();
  await page.getByRole("button", { name: "Git Graph", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Git Graph", exact: true });
  await dialog.waitFor();
  await dialog.getByRole("button", { name: "Stashes", exact: true }).click();
  await dialog.getByRole("button", { name: "Refresh stashes", exact: true }).waitFor();
  await dialog.getByLabel("Stash name", { exact: true }).waitFor({ state: "visible" });
}
async function confirmation(action, name) {
  const modal = page.getByTestId(`git-stash-${action}-confirm`);
  const button = modal.getByTestId("confirm-dialog-confirm");
  await button.waitFor();
  assert.ok((await button.innerText()).includes(name));
  const layout = await modal.evaluate((element) => {
    const card = element.getBoundingClientRect();
    return [...element.querySelectorAll("p,button")].map((child) => {
      const rect = child.getBoundingClientRect();
      return {
        text: child.textContent,
        fits:
          rect.left >= card.left - 1 &&
          rect.right <= card.right + 1 &&
          child.scrollWidth <= child.clientWidth + 1,
      };
    });
  });
  assert.ok(
    layout.every((item) => item.fits),
    `Confirmation content must fit inside its card: ${JSON.stringify(layout)}`,
  );
  if (action === "create")
    await page.screenshot({ path: join(directory, "stash-create-confirm.png"), fullPage: true });
  await button.click();
}
async function status(text) {
  await dialog.getByRole("status").filter({ hasText: text }).waitFor();
}
async function refresh() {
  await dialog.getByRole("button", { name: "Refresh stashes", exact: true }).click();
  await dialog.getByRole("button", { name: "Refresh stashes", exact: true }).waitFor();
}
async function choose(commitId) {
  await dialog.locator(`[data-stash-commit="${commitId}"]`).first().click();
  await dialog.locator('[data-stash-preview="staged"]').waitFor();
}
async function create(name) {
  await dialog.getByLabel("Stash name", { exact: true }).fill(name);
  await dialog.getByRole("button", { name: "Create stash", exact: true }).click();
  await confirmation("create", "Create stash");
  await status("Created the named stash");
  return await git("rev-parse", "refs/stash");
}
try {
  console.log("Stash UI acceptance directory:", directory);
  await launch();
  await page.getByTestId("v4-composer-input").fill("Keep this unsent stash task draft.");
  await openStashes();
  await dialog.getByLabel("Include nonignored untracked files", { exact: true }).check();
  const stash = await create("UI separated changes");
  assert.equal(await git("status", "--porcelain"), "");
  assert.equal(await readFile(join(cwd, "ignored.txt"), "utf8"), "ignored contents\n");
  await choose(stash);
  assert.match(await dialog.locator('[data-stash-preview="staged"]').innerText(), /\+staged/);
  assert.match(
    await dialog.locator('[data-stash-preview="unstaged"]').innerText(),
    /-staged[\s\S]*\+unstaged/,
  );
  assert.match(
    await dialog.locator('[data-stash-preview="untracked"]').innerText(),
    /\+untracked contents/,
  );
  report.checks.push({
    name: "Actual named create with explicit untracked opt-in, ignored preservation and three real content previews",
    passed: true,
    stash,
  });
  await page.screenshot({ path: join(directory, "stash-preview.png"), fullPage: true });
  await dialog.getByRole("button", { name: "Apply", exact: true }).click();
  await confirmation("apply", "Apply stash");
  await status("Applied the stash. Its list entry");
  assert.match(await git("diff", "--cached"), /\+staged/);
  assert.match(await git("diff"), /\+unstaged/);
  assert.equal(await readFile(join(cwd, "untracked.txt"), "utf8"), "untracked contents\n");
  assert.equal(await git("rev-parse", "refs/stash"), stash);
  report.checks.push({
    name: "Actual Apply restores staged, unstaged and untracked data while keeping the entry",
    passed: true,
  });
  await choose(stash);
  await dialog.getByRole("button", { name: "Pop", exact: true }).click();
  await confirmation("pop", "Pop stash");
  await dialog.getByRole("alert").filter({ hasText: "clean checkout" }).waitFor();
  assert.equal(await git("rev-parse", "refs/stash"), stash);
  report.checks.push({
    name: "Dirty checkout refusal through real Pop control leaves the stash and applied files intact",
    passed: true,
  });
  // Reset only this fixture's checkout to exercise successful Pop independently.
  await git("reset", "--hard", "HEAD");
  await rm(join(cwd, "untracked.txt"));
  await refresh();
  await choose(stash);
  await dialog.getByRole("button", { name: "Pop", exact: true }).click();
  await confirmation("pop", "Pop stash");
  await status("Applied the stash and removed its list entry");
  assert.equal(await git("stash", "list"), "");
  assert.equal(await git("rev-parse", `refs/orvlet/stash-recovery/${stash}`), stash);
  report.checks.push({
    name: "Successful Pop applies changes, removes list entry and preserves durable recovery ref",
    passed: true,
  });
  const dropped = await create("UI dropped changes");
  await choose(dropped);
  const beforeDrop = {
    head: await git("rev-parse", "HEAD"),
    index: (await readFile(join(cwd, ".git/index"))).toString("base64"),
    status: await git("status", "--porcelain"),
  };
  await dialog.getByRole("button", { name: "Drop", exact: true }).click();
  await page
    .getByTestId("git-stash-drop-confirm")
    .getByRole("button", { name: /^Cancel/ })
    .click();
  assert.equal(await git("rev-parse", "refs/stash"), dropped);
  await dialog.getByRole("button", { name: "Drop", exact: true }).click();
  await confirmation("drop", "Drop stash");
  await status("Removed the stash entry");
  assert.deepEqual(
    {
      head: await git("rev-parse", "HEAD"),
      index: (await readFile(join(cwd, ".git/index"))).toString("base64"),
      status: await git("status", "--porcelain"),
    },
    beforeDrop,
  );
  assert.equal(await git("rev-parse", `refs/orvlet/stash-recovery/${dropped}`), dropped);
  report.checks.push({
    name: "Drop cancellation and explicit deletion, recovery ref, and unchanged checkout/index",
    passed: true,
    dropped,
  });
  await page.keyboard.press("Escape");
  assert.equal(
    await page.getByTestId("v4-composer-input").innerText(),
    "Keep this unsent stash task draft.",
  );
  await app.close();
  kill();
  pid = undefined;
  app = undefined;
  await launch();
  await openStashes();
  await dialog.getByTestId("git-stash-recoveries").locator("summary").click();
  await dialog.getByLabel("Restored stash name", { exact: true }).fill("Restored after restart");
  await dialog
    .locator(`[data-stash-recovery="${dropped}"]`)
    .getByRole("button", { name: "Restore to stash list", exact: true })
    .click();
  await confirmation("restore", "Restore to stash list");
  await status("Restored the recovery copy");
  assert.equal(await git("rev-parse", "refs/stash"), dropped);
  assert.match(await git("stash", "list"), /Restored after restart/);
  assert.equal(await git("status", "--porcelain"), "");
  report.checks.push({
    name: "Fresh actual Electron/Host process lists persisted recovery refs and restores one with an explicit name",
    passed: true,
  });
  await writeFile(join(cwd, "tracked.txt"), "diverged checkout\n");
  await git("add", "tracked.txt");
  await git("commit", "-qm", "Diverged fixture");
  const head = await git("rev-parse", "HEAD");
  await refresh();
  await choose(dropped);
  await dialog.getByLabel("Restore staged state", { exact: true }).uncheck();
  await dialog.getByRole("button", { name: "Pop", exact: true }).click();
  await confirmation("pop", "Pop stash");
  await dialog.getByRole("alert").filter({ hasText: "could not fully apply" }).waitFor();
  assert.equal(await git("rev-parse", "refs/stash"), dropped);
  await dialog.getByRole("button", { name: "tracked.txt", exact: true }).click();
  await dialog.getByTestId("git-conflict-accept-theirs").click();
  await dialog.getByTestId("git-conflict-mark-resolved").click();
  await page
    .getByTestId("git-conflict-mark-resolved-confirm")
    .getByTestId("confirm-dialog-confirm")
    .click();
  await page.getByTestId("git-conflict-mark-resolved-confirm").waitFor({ state: "hidden" });
  await dialog
    .getByText("Resolve checkout conflicts", { exact: true })
    .waitFor({ state: "hidden" });
  assert.equal(await git("ls-files", "-u"), "");
  assert.equal(await readFile(join(cwd, "tracked.txt"), "utf8"), "unstaged\n");
  assert.equal(await git("rev-parse", "HEAD"), head);
  assert.equal(await git("rev-parse", "refs/stash"), dropped);
  report.checks.push({
    name: "Conflicted Pop retains stash, existing resolver accepts incoming and confirmed stage clears conflicts without a commit",
    passed: true,
  });
  await page.screenshot({ path: join(directory, "stash-resolved.png"), fullPage: true });
  assert.deepEqual(report.errors, []);
  console.log("Stash joined UI acceptance:", report.checks.length, "passed");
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
