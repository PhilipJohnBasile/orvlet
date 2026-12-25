// Real Electron acceptance for ledger row 3205 (background Git fetch, specs/git-auto-fetch.md).
//   node --import tsx tests/git-auto-fetch.row3205.electron.mjs
// A disposable repository whose only remote is a local bare repository is open in the real app. Another clone
// pushes a commit to the bare remote. With the setting Off the repository's remote-tracking branch stays put;
// after choosing "Every 5 minutes" in the real Settings → Git, the app fetches by itself (nothing else is clicked)
// and `origin/main` moves to the pushed commit. Choosing Off again stops it: a second pushed commit is not fetched.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const exec = promisify(execFile);
const output = process.env.ORVLET_TEST_OUT_DIR || `/tmp/orvlet-row3205-${process.pid}`;
await mkdir(output, { recursive: true });
const report = { rows: [3205], startedAt: new Date().toISOString(), checks: [], errors: [] };
const check = (text) => {
  report.checks.push(text);
  console.log(`PASS ${text}`);
};
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = async (cwd, ...args) => (await exec("git", args, { cwd, env: gitEnv })).stdout.trim();
async function waitFor(read, label, timeout = 60_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await read();
    if (value) return value;
    await delay(250);
  }
  throw new Error(`Timed out: ${label}`);
}

/** Opens a Settings section: its rail item when listed, else through the "All settings" index. */
const gotoSectionOn = (page) => async (sectionId) => {
  const nav = page.getByTestId(`settings-section-nav-${sectionId}`);
  const indexOpen = page.getByTestId("settings-index-open");
  if (!(await nav.count()) && !(await indexOpen.count())) {
    await page.getByTestId("task-settings-button").filter({ visible: true }).first().click();
    await nav.or(indexOpen).first().waitFor({ timeout: 60_000 }).catch(() => {});
    await delay(500);
  }
  if (await nav.count()) await nav.click();
  else {
    await indexOpen.click();
    const row = page.getByTestId(`settings-index-row-${sectionId}`);
    await row.waitFor({ timeout: 30_000 });
    await row.click();
  }
};

const model = await startScriptedModel(() => ({ text: "Fixture reply." }));
let desktop;
let repo;
let remote;
let other;
try {
  desktop = await launchDesktop({
    modelPort: model.port,
    name: "row3205-fetch",
    launchTimeoutMs: 120_000,
    watchdogMs: 600_000,
    beforeLaunch: async (fixture) => {
      repo = fixture.workspace;
      remote = join(fixture.home, "remote.git");
      other = join(fixture.home, "other-clone");
      await exec("git", ["init", "-q", "--bare", "-b", "main", remote], { env: gitEnv });
      await git(repo, "init", "-q", "-b", "main");
      for (const dir of [repo]) {
        await git(dir, "config", "user.name", "Fixture Author");
        await git(dir, "config", "user.email", "fixture@example.invalid");
        // No commit.gpgsign entry: that local setting counts as the repository naming its own
        // programs, which would (correctly) make the app's fetch wait for a trust decision.
      }
      await git(repo, "remote", "add", "origin", remote);
      await writeFile(join(repo, "a.txt"), "one\n");
      await git(repo, "add", ".");
      await git(repo, "commit", "-qm", "First");
      await git(repo, "push", "-q", "-u", "origin", "main");
      await exec("git", ["clone", "-q", remote, other], { env: gitEnv });
      await git(other, "config", "user.name", "Other Author");
      await git(other, "config", "user.email", "other@example.invalid");
      await git(other, "config", "commit.gpgsign", "false");
    },
  });
  const { page } = desktop;
  report.console = [];
  page.on("console", (message) => { if (/auto-fetch|fetch/iu.test(message.text())) report.console.push(message.text().slice(0, 300)); });
  const gotoSection = gotoSectionOn(page);
  const pushFromOther = async (name) => {
    await writeFile(join(other, name), `${name}\n`);
    await git(other, "add", ".");
    await git(other, "commit", "-qm", `Add ${name}`);
    await git(other, "push", "-q", "origin", "main");
    return await git(remote, "rev-parse", "main");
  };
  const tracking = () => git(repo, "rev-parse", "origin/main");

  const first = await pushFromOther("b.txt");
  const before = await tracking();
  assert.notEqual(before, first, "the repository has not fetched the new commit yet");
  // Control: the setting is Off by default, so the app does not fetch on its own.
  await delay(20_000);
  assert.equal(await tracking(), before, "with the setting Off nothing was fetched");
  assert.equal(JSON.parse(await readFile(join(desktop.home, ".orvlet/v2/setting.json"), "utf8")).gitWorkflow?.autoFetchMinutes, undefined);
  check("Control: with Fetch remotes in the background Off (the default) the app did not fetch; origin/main stayed behind the remote");

  const openGitSettings = async () => {
    if (await page.getByTestId("settings-git-auto-fetch").count()) return;
    await gotoSection("git");
    await page.getByTestId("settings-git-auto-fetch").waitFor({ timeout: 30_000 });
  };
  const choose = async (label) => {
    await openGitSettings();
    await page.getByTestId("settings-git-auto-fetch").click();
    await page.getByRole("option", { name: label, exact: true }).click();
    await waitFor(async () => (await page.getByTestId("settings-git-auto-fetch").innerText()).includes(label), `setting shows ${label}`);
  };
  await choose("Every 5 minutes");
  await page.screenshot({ path: join(output, "3205-1-setting.png") });
  await page.getByTestId("settings-back-button").click();
  await page.getByTestId("v4-composer-input").waitFor();
  const stored = JSON.parse(await readFile(join(desktop.home, ".orvlet/v2/setting.json"), "utf8"));
  assert.equal(stored.gitWorkflow?.autoFetchMinutes, 5, "the choice is saved");
  await waitFor(async () => (await tracking()) === first, "the app fetched the remote by itself", 90_000);
  check("After choosing Every 5 minutes in Settings → Git, the app fetched by itself: origin/main moved to the commit pushed from another clone");
  await page.screenshot({ path: join(output, "3205-2-fetched.png") });

  // Off again: a second commit is not fetched.
  await choose("Off");
  await page.getByTestId("settings-back-button").click();
  await page.getByTestId("v4-composer-input").waitFor();
  await delay(2_000);
  const second = await pushFromOther("c.txt");
  const held = await tracking();
  await delay(25_000);
  assert.equal(await tracking(), held, "Off stops the background fetch");
  assert.notEqual(held, second);
  check("Choosing Off again stopped it: a later pushed commit was not fetched");
  assert.deepEqual(desktop.pageErrors, []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (repo) {
    const diag = async (...args) => { try { return await git(repo, ...args); } catch (e) { return String(e).slice(0, 200); } };
    report.debug = { remotes: await diag("remote", "-v"), tracking: await diag("rev-parse", "origin/main"), refs: await diag("for-each-ref", "refs/remotes") };
  }
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (desktop) report.appLog = desktop.logs.join("").split("\n").filter((line) => /auto-fetch|fetchRemote|git\.fetch/iu.test(line)).slice(-12).map((line) => line.slice(0, 300));
  if (desktop) await desktop.close();
  model.close();
  report.finishedAt = new Date().toISOString();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2).replaceAll(desktop?.home ?? "\u0000", "$HOME") + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
