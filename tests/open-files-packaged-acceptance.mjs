// Packaged-app acceptance for "open files with Orvlet" (specs/dock-file-drop.md, row 762).
//
//   ORVLET_PACKAGED_APP="<path>/Orvlet Preview.app" ORVLET_ACCEPTANCE_OUTPUT=<dir> \
//     node tests/open-files-packaged-acceptance.mjs
//
// Finder's Open With and a drop on the Dock icon both make Launch Services send the app an
// "open documents" (odoc) Apple Event. `/usr/bin/open -a <app> <paths>` sends the same event through
// the same Launch Services call, so this script uses it against the real packaged app:
// 1. warm: the packaged app runs (isolated HOME and profile, mock keychain); `open -a` delivers a
//    file, then two files, then a notebook and a font (types Open With used to skip), then a folder,
//    to that running instance;
// 2. cold: the app is not running; `open -n -a ... <file>` launches it with the file.
// Each time the renderer must show a new task whose draft has the file attached (a folder opens as
// a project). Nothing is sent to a model. Before every warm delivery the script checks with
// lsappinfo that the only running instance of the bundle id is the one it launched, so an
// instance the owner started can never receive the event. Only processes this script started are
// stopped.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron: electron, chromium } = require("playwright-core");

const appBundle = process.env.ORVLET_PACKAGED_APP && resolve(process.env.ORVLET_PACKAGED_APP);
assert.ok(appBundle && existsSync(join(appBundle, "Contents/Info.plist")), "ORVLET_PACKAGED_APP must name a packaged .app");
const info = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(appBundle, "Contents/Info.plist")], { encoding: "utf8" }));
const bundleId = info.CFBundleIdentifier;
assert.notEqual(bundleId, "dev.orvlet.app", "Use a Preview build: the installed release app shares dev.orvlet.app");
const executablePath = join(appBundle, "Contents/MacOS", info.CFBundleExecutable);
const output = resolve(process.env.ORVLET_ACCEPTANCE_OUTPUT || "/tmp/orvlet-open-files-acceptance");
const home = join(output, "isolated-home");
const samples = join(output, "samples");
const report = { appBundle, bundleId, version: info.OrvletReleaseVersion ?? info.CFBundleShortVersionString, steps: [], failures: [] };

const secretEnvName = /(?:API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i;
const isolatedEnv = {
  HOME: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_CACHE_HOME: join(home, ".cache"),
  ORVLET_DATA_BASE_DIR: home,
  ORVLET_DESKTOP_HOME_DIR: home,
  ORVLET_DESKTOP_USER_DATA_DIR: join(home, ".config/Orvlet"),
  ORVLET_DESKTOP_SESSION_DATA_DIR: join(home, ".config/Orvlet/session"),
  ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet QA ${process.pid}`,
  ORVLET_HOME: join(home, ".orvlet"),
  ORVLET_SESSION_DB_PATH: join(home, ".orvlet/cli/db/db.sqlite"),
  ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
  LANG: "en_US.UTF-8",
  LC_ALL: "en_US.UTF-8",
};
const launchArgs = ["--use-mock-keychain", "--disable-gpu"];

function runningInstances() {
  const text = execFileSync("/usr/bin/lsappinfo", ["list"], { encoding: "utf8" });
  const pids = [];
  for (const block of text.split(/\n\s*\d+\) /)) {
    if (!block.includes(`bundleID="${bundleId}"`)) continue;
    const match = block.match(/pid = (\d+)/);
    if (match) pids.push(Number(match[1]));
  }
  return pids;
}

function openWithLaunchServices(args) {
  const result = spawnSync("/usr/bin/open", args, { encoding: "utf8", timeout: 30_000 });
  return { status: result.status, stderr: result.stderr.trim() };
}

async function readyPage(page, label) {
  await page.waitForFunction(() => Boolean(window.orvlet) && document.body.innerText.trim().length > 30, undefined, { timeout: 180_000 });
  for (const name of ["Start Orvlet", "Don't trust"]) {
    const button = page.getByRole("button", { name, exact: true });
    await button.waitFor({ timeout: 5_000 }).catch(() => {});
    if (await button.isVisible().catch(() => false)) await button.click();
  }
  await page.getByRole("button", { name: "Settings", exact: true }).waitFor({ timeout: 180_000 });
  report.steps.push({ label, ready: true });
}

/** The draft composer's attachment chips: kind plus every name the chip shows or labels. */
async function readComposerAttachments(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll("[data-composer-file-attachments-row] [data-composer-attachment-kind]")).map((chip) => ({
      kind: chip.getAttribute("data-composer-attachment-kind"),
      names: [
        chip.textContent ?? "",
        ...Array.from(chip.querySelectorAll("[title],[alt],[aria-label]")).flatMap((node) =>
          ["title", "alt", "aria-label"].map((name) => node.getAttribute(name) ?? "")),
        chip.getAttribute("title") ?? "",
        chip.getAttribute("aria-label") ?? "",
      ].join(" | "),
    })),
  );
}

/**
 * Every expected file is a draft chip: non-image files by the name the chip shows; images by
 * count, because a path image chip is an unlabeled thumbnail (no name in text or attributes).
 */
function chipsMatch(chips, names) {
  const isImage = (name) => /\.(png|jpe?g|gif|webp|heic)$/i.test(name);
  const imageChips = chips.filter((chip) => chip.kind === "image").length;
  return (
    names.filter((name) => !isImage(name)).every((name) => chips.some((chip) => chip.names.includes(name))) &&
    imageChips >= names.filter(isImage).length
  );
}

async function expectAttached(page, label, names) {
  let chips = [];
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    chips = await readComposerAttachments(page);
    if (chipsMatch(chips, names)) break;
    await sleep(250);
  }
  const text = await page.locator("body").innerText();
  await writeFile(join(output, `${label}-body.txt`), text);
  await writeFile(join(output, `${label}-chips.json`), `${JSON.stringify(chips, null, 2)}\n`);
  await page.screenshot({ path: join(output, `${label}.png`) });
  assert.ok(chipsMatch(chips, names), `${label}: the draft attachments do not match ${names.join(", ")}: ${JSON.stringify(chips)}`);
  assert.doesNotMatch(text, /The opened files could not be attached to a new task/);
  report.steps.push({ label, attached: names, chips: chips.map((chip) => chip.kind) });
}

async function stopOwnElectron(app, pid) {
  if (!app) return;
  await Promise.race([app.close().catch(() => {}), sleep(15_000)]);
  if (pid && runningInstances().includes(pid)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

let app = null;
let appPid = null;
let coldPid = null;
let coldBrowser = null;
try {
  await rm(output, { recursive: true, force: true });
  await mkdir(join(samples, "r762-project"), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(samples, "r762-project", "README.md"), "# r762 project\n");
  await writeFile(join(samples, "r762-dock-notes.txt"), "Notes opened with Orvlet.\n");
  await writeFile(join(samples, "r762-report.pdf"), "%PDF-1.4\n%%EOF\n");
  await writeFile(join(samples, "r762-chart.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
  await writeFile(join(samples, "r762-cold-start.md"), "# Cold start\n");
  // Verifier round g1: types Open With used to skip (a dynamically typed notebook and a font).
  await writeFile(join(samples, "r762-analysis.ipynb"), '{"cells":[],"metadata":{},"nbformat":4,"nbformat_minor":5}\n');
  await writeFile(join(samples, "r762-font.ttf"), Buffer.from([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  assert.deepEqual(runningInstances(), [], `Another ${bundleId} instance is running; refusing to send it files`);

  // 1. Warm deliveries to the running packaged app.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !secretEnvName.test(name)));
  const env = { ...inherited, ...isolatedEnv };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({ executablePath, args: launchArgs, env, timeout: 180_000 });
  appPid = app.process().pid;
  const identity = await app.evaluate(({ app: electronApp }) => ({ packaged: electronApp.isPackaged, userData: electronApp.getPath("userData") }));
  assert.equal(identity.packaged, true);
  assert.ok(identity.userData.startsWith(home), `userData must be isolated: ${identity.userData}`);
  const page = await app.firstWindow({ timeout: 180_000 });
  await readyPage(page, "warm-ready");
  // Launch Services must route the event to this instance and no other.
  for (let attempt = 0; attempt < 20 && !runningInstances().includes(appPid); attempt += 1) await sleep(500);
  assert.deepEqual(runningInstances(), [appPid], "The only running instance must be the one this script launched");

  let result = openWithLaunchServices(["-g", "-a", appBundle, join(samples, "r762-dock-notes.txt")]);
  assert.equal(result.status, 0, result.stderr);
  await expectAttached(page, "warm-one-file", ["r762-dock-notes.txt"]);

  assert.deepEqual(runningInstances(), [appPid]);
  result = openWithLaunchServices(["-g", "-a", appBundle, join(samples, "r762-report.pdf"), join(samples, "r762-chart.png")]);
  assert.equal(result.status, 0, result.stderr);
  await expectAttached(page, "warm-two-files", ["r762-report.pdf", "r762-chart.png"]);

  assert.deepEqual(runningInstances(), [appPid]);
  result = openWithLaunchServices(["-g", "-a", appBundle, join(samples, "r762-analysis.ipynb"), join(samples, "r762-font.ttf")]);
  assert.equal(result.status, 0, result.stderr);
  await expectAttached(page, "warm-notebook-and-font", ["r762-analysis.ipynb", "r762-font.ttf"]);

  assert.deepEqual(runningInstances(), [appPid]);
  result = openWithLaunchServices(["-g", "-a", appBundle, join(samples, "r762-project")]);
  assert.equal(result.status, 0, result.stderr);
  await page.getByText("r762-project", { exact: false }).first().waitFor({ timeout: 30_000 });
  await page.screenshot({ path: join(output, "warm-folder.png") });
  report.steps.push({ label: "warm-folder", projectShown: "r762-project" });
  assert.deepEqual(runningInstances(), [appPid], "Deliveries must not start a second instance");
  await stopOwnElectron(app, appPid);
  app = null;
  for (let attempt = 0; attempt < 30 && runningInstances().length > 0; attempt += 1) await sleep(500);
  assert.deepEqual(runningInstances(), []);

  // 2. Cold start: Launch Services launches the app with the file.
  const envArgs = Object.entries(isolatedEnv).flatMap(([name, value]) => ["--env", `${name}=${value}`]);
  result = openWithLaunchServices(["-n", "-g", "-a", appBundle, ...envArgs, join(samples, "r762-cold-start.md"), "--args", ...launchArgs, "--remote-debugging-port=0"]);
  assert.equal(result.status, 0, result.stderr);
  // Track the cold instance as soon as Launch Services reports it, so a later failure still stops it.
  for (let attempt = 0; attempt < 120 && runningInstances().length === 0; attempt += 1) await sleep(500);
  coldPid = runningInstances()[0] ?? null;
  // Chromium writes DevToolsActivePort into its user-data dir, which is the session data dir.
  const portFiles = [isolatedEnv.ORVLET_DESKTOP_SESSION_DATA_DIR, isolatedEnv.ORVLET_DESKTOP_USER_DATA_DIR].map((dir) => join(dir, "DevToolsActivePort"));
  const findPortFile = () => portFiles.find((candidate) => existsSync(candidate));
  for (let attempt = 0; attempt < 360 && !findPortFile(); attempt += 1) await sleep(500);
  const portFile = findPortFile();
  assert.ok(portFile, "The cold-started app did not report its DevTools port");
  const coldInstances = runningInstances();
  assert.equal(coldInstances.length, 1, "Exactly the cold-started instance must be running");
  coldPid = coldInstances[0];
  const port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
  coldBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 60_000 });
  let coldPage = null;
  for (let attempt = 0; attempt < 120 && !coldPage; attempt += 1) {
    coldPage = coldBrowser.contexts().flatMap((context) => context.pages()).find((candidate) => !candidate.url().startsWith("devtools:")) ?? null;
    if (!coldPage) await sleep(500);
  }
  assert.ok(coldPage, "No renderer page in the cold-started app");
  await readyPage(coldPage, "cold-ready");
  await expectAttached(coldPage, "cold-start-file", ["r762-cold-start.md"]);
} catch (error) {
  report.failures.push(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
} finally {
  await stopOwnElectron(app, appPid);
  if (coldBrowser) await Promise.race([coldBrowser.close().catch(() => {}), sleep(10_000)]);
  if (coldPid) {
    try { process.kill(coldPid, "SIGTERM"); } catch { /* already gone */ }
    for (let attempt = 0; attempt < 20 && runningInstances().includes(coldPid); attempt += 1) await sleep(500);
    if (runningInstances().includes(coldPid)) {
      try { process.kill(coldPid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
  report.remainingInstances = runningInstances();
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  // Keep the screenshots; remove the isolated profile.
  await rm(home, { recursive: true, force: true }).catch(() => {});
  if (process.env.ORVLET_ACCEPTANCE_KEEP_SAMPLES !== "1") await rm(samples, { recursive: true, force: true }).catch(() => {});
}
