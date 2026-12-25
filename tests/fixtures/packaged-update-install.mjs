// End-to-end update check for a release: an older packaged Orvlet finds the staged release, downloads the
// real disk image, verifies it and replaces itself; then the new app starts on the same profile and reports
// it is up to date. (specs/manual-in-app-updates.md)
//
//   node --import tsx tests/fixtures/packaged-update-install.mjs <output> <older Orvlet.app> <stage dir>
//
// Uses throwaway copies of the app and profile under the output folder; the installed app and the user's data are
// never touched. Main's fetch answers the official release addresses with the staged files, so it works before
// publication. The final app.relaunch() call is recorded instead of run, so no process can start outside the
// throwaway profile; the test then opens the replaced app itself. Run under the shared Electron lock.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { OFFICIAL_RELEASE_FEED } from "../../packages/shared/src/release-feed.ts";

const run = promisify(execFile);
const [outputArg, olderArg, stageArg] = process.argv.slice(2);
assert.ok(outputArg && olderArg && stageArg, "usage: <output> <older Orvlet.app> <stage dir>");
await mkdir(resolve(outputArg), { recursive: true });
const output = await realpath(resolve(outputArg));
const stage = resolve(stageArg);
const { _electron: electron } = createRequire(new URL("../../packages/desktop/package.json", import.meta.url))("playwright-core");
const feed = JSON.parse(await readFile(join(stage, "orvlet-release-feed.json"), "utf8"));
const wanted = feed.releases[0].version;

const target = join(output, "Applications/Orvlet.app");
const home = join(output, "home");
const orvletHome = join(home, ".orvlet");
const workspace = join(home, "Sample project");
await assert.rejects(stat(target), "the output folder must be fresh");
for (const dir of [join(output, "Applications"), workspace, join(home, "tmp"), join(home, "Downloads"), join(orvletHome, "v2")]) await mkdir(dir, { recursive: true });
await run("/usr/bin/ditto", [resolve(olderArg), target]);
await writeFile(join(workspace, "README.md"), "Update test project.\n");
await writeFile(join(orvletHome, "v2/setting.json"), JSON.stringify({
  automaticUpdateCheckEnabled: false, settingsSyncFirstRunPromptHandled: true, computerUseEnabled: false,
  globalDictationShortcutEnabled: false, voiceWakeWordEnabled: false, companionPetEnabled: false,
  recentProjects: [workspace], lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
}));
const env = {
  HOME: home, CFFIXED_USER_HOME: home, SHELL: "/bin/zsh", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", TMPDIR: `${join(home, "tmp")}/`,
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ORVLET_HOME: orvletHome, ORVLET_DATA_BASE_DIR: home, ORVLET_DESKTOP_HOME_DIR: home,
  ORVLET_DESKTOP_USER_DATA_DIR: join(home, "Profile"), ORVLET_DESKTOP_SESSION_DATA_DIR: join(home, "session"), ORVLET_STORAGE_DIR: orvletHome,
  ORVLET_SESSION_DB_PATH: join(orvletHome, "sessions.db"), ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: join(orvletHome, "v2/provider_config.json"),
  ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet update test ${process.pid}`, ORVLET_DISABLE_ORVLET_ENGINE: "1",
  ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1", ORVLET_LOCAL_RUNTIME_DETECTION: "off", ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
};
const report = { startedAt: new Date().toISOString(), wanted, checks: [], passed: false };
const check = (name, details = {}) => { report.checks.push({ name, ...details }); console.log(`OK ${name}`); };
const plist = async (key) => (await run("/usr/bin/plutil", ["-extract", key, "raw", join(target, "Contents/Info.plist")])).stdout.trim();

async function open() {
  const app = await electron.launch({ executablePath: join(target, "Contents/MacOS/Orvlet"), args: ["--use-mock-keychain", "--disable-gpu"], env, cwd: home, timeout: 90_000 });
  await app.evaluate(async ({ app }, { stage, url, home }) => {
    await app.whenReady();
    if (process.env.HOME !== home || !app.getPath("userData").startsWith(home)) throw new Error("not the throwaway profile");
    const fs = process.getBuiltinModule("node:fs/promises");
    app.setPath("downloads", `${home}/Downloads`);
    const state = (globalThis.__updateTest = { requests: [], corrupt: false, relaunches: 0 });
    app.relaunch = () => { state.relaunches += 1; };
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const at = typeof input === "string" ? input : (input?.url ?? String(input));
      if (!at.includes("github.com/PhilipJohnBasile/orvlet/releases/")) return original(input, init);
      const name = at.split("/").pop();
      state.requests.push(at);
      if (!at.startsWith(url.replace(/latest\/download\/.*$/u, ""))) throw new Error("unexpected release address");
      const bytes = await fs.readFile(`${stage}/${name}`);
      return new Response(state.corrupt && name === "orvlet-release-feed.json" ? `${bytes} ` : bytes, { headers: { "content-length": String(bytes.length + (state.corrupt ? 1 : 0)) } });
    };
  }, { stage, url: OFFICIAL_RELEASE_FEED.url, home });
  let page;
  for (const end = Date.now() + 60_000; !page && Date.now() < end; await delay(150)) {
    for (const window of app.windows()) {
      if (window.isClosed()) continue;
      if (await window.getByTestId("task-settings-button").first().isVisible().catch(() => false)) page = window;
      for (const name of ["Get started", "Start Orvlet", "Skip for now", "Don't trust"]) {
        const button = window.getByRole("button", { name, exact: true }).first();
        if (!page && (await button.isVisible().catch(() => false))) await button.click({ timeout: 1_500 }).catch(() => {});
      }
    }
  }
  assert.ok(page, "the workspace opened");
  page.setDefaultTimeout(20_000);
  return { app, page };
}
async function openUpdates(page) {
  await page.getByTestId("task-settings-button").first().click();
  await page.getByTestId("settings-section-nav-whatsNew").or(page.getByTestId("settings-section-nav-about")).first().click();
  await page.getByTestId("settings-updates-check").waitFor();
}
const shot = (page, name) => page.screenshot({ path: join(output, `${name}.png`) });

let app;
let page;
try {
  report.from = await plist("OrvletReleaseVersion");
  assert.notEqual(report.from, wanted);
  ({ app, page } = await open());
  await openUpdates(page);
  await app.evaluate(() => { globalThis.__updateTest.corrupt = true; });
  await page.getByTestId("settings-updates-check").click();
  await page.getByText("signature is not valid", { exact: false }).first().waitFor();
  check(`${report.from} refuses a changed update feed`);
  await app.evaluate(() => { globalThis.__updateTest.corrupt = false; });
  await page.getByTestId("settings-updates-check").click();
  await page.getByTestId("settings-updates-download").waitFor();
  await page.getByText(wanted, { exact: false }).first().waitFor();
  await shot(page, "1-available");
  check(`${report.from} finds ${wanted}`);
  await page.getByTestId("settings-updates-download").click();
  await page.getByRole("button", { name: "Show in Finder", exact: true }).waitFor({ timeout: 120_000 });
  assert.deepEqual((await readdir(join(home, "Downloads"))).filter((name) => name.endsWith(".dmg")), [`Orvlet-${wanted}-darwin-arm64.dmg`]);
  await shot(page, "2-downloaded");
  check("the disk image downloads and passes the signed size and checksum");
  const child = app.process();
  await page.getByRole("button", { name: /^Install (?:&|and) Restart$/u }).first().click();
  await page.getByTestId("settings-update-install-confirmation").getByRole("button", { name: /^Install (?:&|and) Restart$/u }).click();
  for (const end = Date.now() + 120_000; child.exitCode === null && Date.now() < end;) await delay(200);
  assert.equal(child.exitCode, 0, "the old app quits after installing");
  assert.equal(await plist("OrvletReleaseVersion"), wanted);
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", target]);
  await run("/usr/bin/xcrun", ["stapler", "validate", target]);
  check(`Install & Restart replaces ${report.from} with ${wanted}, signed and notarized`);

  ({ app, page } = await open());
  await shot(page, "3-new-version");
  report.afterText = (await page.locator("body").innerText()).split("\n").filter((line) => /updat|Sample project/iu.test(line)).slice(0, 6);
  assert.ok(report.afterText.some((line) => line.includes("Sample project")), "the project is still there");
  check("the new version opens on the same profile with the project still there");
  await openUpdates(page);
  await page.getByTestId("settings-updates-check").click();
  await page.getByText(`Orvlet ${wanted} is the newest release.`, { exact: false }).first().waitFor();
  await shot(page, "4-up-to-date");
  check(`${wanted} reports it is the newest release`);
  for (let i = 0; i < 100 && (await readdir(join(output, "Applications"))).length > 1; i += 1) await delay(200);
  assert.deepEqual(await readdir(join(output, "Applications")), ["Orvlet.app"]);
  check("the replaced copy is cleaned up");
  report.passed = true;
} catch (error) {
  report.error = String(error);
  if (page && !page.isClosed()) {
    await shot(page, "failure").catch(() => {});
    console.error((await page.locator("body").innerText().catch(() => "")).slice(-900));
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  if (app && app.process().exitCode === null) await app.close().catch(() => {});
  await writeFile(join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
