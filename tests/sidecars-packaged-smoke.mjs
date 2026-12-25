// Exercise the real Sidecars Settings surface and Main supervisor in an isolated Electron profile.
// This intentionally runs the current-checkout Electron entry with NODE_ENV=production JS bundles,
// not a packaged-app release claim: build metadata must match this checkout's current HEAD.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const desktop = join(root, "packages/desktop");
const require = createRequire(join(desktop, "package.json"));
const { _electron: electron } = require("playwright-core");
const sourcePaths = [
  "packages/desktop/src/main/desktopIpcSenderGate.ts",
  "packages/desktop/src/main/index.ts",
  "packages/desktop/src/main/sidecars/sidecarEnvironment.ts",
  "packages/desktop/src/main/sidecars/sidecarStore.ts",
  "packages/desktop/src/main/sidecars/sidecarSupervisor.ts",
  "packages/desktop/src/main/sidecars/sidecarsMain.ts",
  "packages/desktop/src/preload/index.ts",
  "packages/shared/src/channels.ts",
  "packages/shared/src/platform.ts",
  "packages/shared/src/sidecars.ts",
  "packages/ui/src/SettingsPage.tsx",
  "packages/ui/src/settings/SidecarsSection.tsx",
  "packages/ui/src/settings/settingsPageConfig.ts",
  "packages/ui/src/settings/sidecarForm.ts",
];
const delayMs = 100;
const actionTimeoutMs = 30_000;
const configuredOutputRoot = process.env.ORVLET_SIDECARS_SMOKE_DIR?.trim();
const outputRoot = configuredOutputRoot
  ? resolve(configuredOutputRoot)
  : await mkdtemp(join(tmpdir(), "orvlet-sidecars-acceptance-"));
const profile = join(outputRoot, "profile");
const home = join(profile, "home");
const userData = join(profile, "user-data");
const sessionData = join(profile, "session-data");
const workspace = join(profile, "workspace");
const fixtureScript = join(outputRoot, "sidecar-fixture.mjs");
const startsPath = join(outputRoot, "starts.log");
const stopsPath = join(outputRoot, "stops.log");
const sidecarsPath = join(home, ".orvlet", "v2", "sidecars.json");
const receiptPath = join(outputRoot, "receipt.json");
const report = {
  scope: "Current-checkout Electron entry with NODE_ENV=production main, preload, and renderer JS bundles; isPackaged=false; not a packaged-app or native-build acceptance.",
  sourceCommit: null,
  buildCommit: null,
  buildTime: null,
  sidecarSourceSha256: null,
  outputRoot,
  checks: [],
  errors: [],
};
let app;
let page;
let appLogs = "";

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function sourceDigest() {
  const hash = createHash("sha256");
  for (const path of sourcePaths) {
    hash.update(path);
    hash.update("\0");
    hash.update(await readFile(join(root, path)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function countLines(path) {
  try {
    return (await readFile(path, "utf8")).split("\n").filter(Boolean).length;
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
}

async function waitFor(description, read, accept, timeoutMs = actionTimeoutMs) {
  const end = Date.now() + timeoutMs;
  let value;
  while (Date.now() < end) {
    value = await read();
    if (accept(value)) return value;
    await delay(delayMs);
  }
  throw new Error(`Timed out waiting for ${description}; last value: ${String(value)}`);
}

function sidecarRow(name) {
  return page.locator('[data-testid="settings-sidecar"]').filter({ hasText: name });
}

async function waitForStatus(row, status) {
  await waitFor(`sidecar status ${status}`, () => row.getAttribute("data-sidecar-status"), (value) => value === status);
}

async function startOrvletFromWelcomeIfShown() {
  const startButton = page.getByRole("button", { name: "Start Orvlet", exact: true });
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    if (await startButton.isVisible().catch(() => false)) {
      await startButton.click();
      await startButton.waitFor({ state: "detached", timeout: 15_000 });
      report.checks.push("The local first-run welcome was completed before opening Settings");
      return;
    }
    await delay(100);
  }
}

async function launch(label) {
  app = await electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", desktop],
    env: {
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: home,
      USER: process.env.USER || "orvlet-acceptance",
      LOGNAME: process.env.LOGNAME || process.env.USER || "orvlet-acceptance",
      SHELL: "/bin/zsh",
      TMPDIR: tmpdir(),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_CACHE_HOME: join(home, ".cache"),
      ORVLET_ENV: "production",
      ORVLET_HOME: join(home, ".orvlet"),
      ORVLET_DATA_BASE_DIR: home,
      ORVLET_SESSION_DB_PATH: join(home, ".orvlet", "cli", "db", "db.sqlite"),
      ORVLET_DESKTOP_HOME_DIR: home,
      ORVLET_DESKTOP_USER_DATA_DIR: userData,
      ORVLET_DESKTOP_SESSION_DATA_DIR: sessionData,
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet Sidecars Acceptance ${process.pid}`,
    },
    timeout: 60_000,
  });
  app.process().stdout?.on("data", (data) => { appLogs += String(data); });
  app.process().stderr?.on("data", (data) => { appLogs += String(data); });
  const identity = await app.evaluate(({ app: electronApp }) => ({
    isPackaged: electronApp.isPackaged,
    userData: electronApp.getPath("userData"),
    home: electronApp.getPath("home"),
  }));
  assert.equal(identity.isPackaged, false, "This run is a source-built Electron entry, not a packaged-app claim");
  assert.equal(resolve(identity.userData), resolve(userData), "Electron userData must be inside the disposable profile");
  assert.equal(resolve(identity.home), resolve(home), "Electron home must be inside the disposable profile");
  if (label === "first-launch") report.checks.push("Electron launched current-checkout NODE_ENV=production JS bundles with an isolated home and userData profile");
  page = await app.firstWindow({ timeout: 60_000 });
  page.on("pageerror", (error) => report.errors.push(error.message));
  page.on("request", (request) => {
    const url = request.url();
    if (/^https?:/u.test(url) && !/^https?:\/\/(?:127\.0\.0\.1|\[::1\]|localhost)(?::|\/)/u.test(url)) {
      report.errors.push(`Unexpected external renderer request: ${new URL(url).origin}`);
    }
  });
  await page.getByTestId("task-settings-button").waitFor({ timeout: 60_000 });
  await startOrvletFromWelcomeIfShown();
}

async function openSidecars() {
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Sidecars", exact: true }).click();
  await page.getByTestId("settings-sidecars").waitFor({ timeout: 30_000 });
}

async function shutdown() {
  if (app) {
    const current = app;
    app = undefined;
    page = undefined;
    await current.close();
  }
}

try {
  if (configuredOutputRoot) await mkdir(outputRoot, { recursive: false });
  await Promise.all([mkdir(home, { recursive: true }), mkdir(userData, { recursive: true }), mkdir(sessionData, { recursive: true }), mkdir(workspace, { recursive: true })]);

  report.sourceCommit = git(["rev-parse", "HEAD"]);
  const buildMeta = JSON.parse(await readFile(join(desktop, "out", "metadata", "build-meta.json"), "utf8"));
  assert.equal(buildMeta.buildCommitId, report.sourceCommit.slice(0, 8), "Rebuild desktop JS bundles from the current checkout before this acceptance run");
  report.buildCommit = buildMeta.buildCommitId;
  report.buildTime = buildMeta.buildTime;
  const dirtySource = git(["diff", "--name-only", "HEAD", "--", ...sourcePaths]);
  const untrackedSource = git(["ls-files", "--others", "--exclude-standard", "--", ...sourcePaths]);
  assert.equal(dirtySource, "", `Sidecar runtime/UI sources differ from the build commit: ${dirtySource}`);
  assert.equal(untrackedSource, "", `Sidecar runtime/UI source files are untracked: ${untrackedSource}`);
  report.sidecarSourceSha256 = await sourceDigest();
  await access(join(desktop, "out", "main", "index.js"));
  await access(join(desktop, "out", "preload", "index.cjs"));
  await access(join(desktop, "out", "renderer", "index.html"));

  await writeFile(fixtureScript, `
import { appendFileSync } from "node:fs";
const [starts, stops, label] = process.argv.slice(2);
appendFileSync(starts, "start\\n", { mode: 0o600 });
console.log("sidecar fixture started: " + label);
process.on("SIGTERM", () => {
  appendFileSync(stops, "stop\\n", { mode: 0o600 });
  console.log("sidecar fixture stopped: " + label);
  process.exit(0);
});
setInterval(() => {}, 1000);
`);
  await chmod(fixtureScript, 0o600);

  await launch("first-launch");
  await openSidecars();
  await page.getByTestId("settings-sidecars-add").click();
  await page.getByTestId("settings-sidecar-form-name").fill("Acceptance sidecar");
  await page.getByTestId("settings-sidecar-form-command").fill(process.execPath);
  await page.getByTestId("settings-sidecar-form-args").fill(`${fixtureScript}\n${startsPath}\n${stopsPath}\nfirst`);
  await page.getByTestId("settings-sidecar-form-cwd").fill(workspace);
  await page.getByTestId("settings-sidecar-form-env").fill("PUBLIC_DEMO=retained-value");
  await page.getByTestId("settings-sidecar-form-save").click();
  let row = sidecarRow("Acceptance sidecar");
  await row.waitFor({ timeout: 30_000 });
  await waitForStatus(row, "running");
  await waitFor("first fixture process", () => countLines(startsPath), (count) => count === 1);
  await row.getByTestId("settings-sidecar-logs").click();
  await page.getByTestId("settings-sidecar-output").getByText(/sidecar fixture started: first/u).waitFor({ timeout: 15_000 });
  report.checks.push("Settings added an enabled real child process, showed live Running state and captured its output");

  await row.getByRole("button", { name: "Edit", exact: true }).click();
  const envField = page.getByTestId("settings-sidecar-form-env");
  await waitFor("redacted environment value in the edit form", () => envField.inputValue(), (value) => value === "PUBLIC_DEMO=");
  await page.getByTestId("settings-sidecar-form-name").fill("Acceptance sidecar edited");
  await page.getByTestId("settings-sidecar-form-args").fill(`${fixtureScript}\n${startsPath}\n${stopsPath}\nedited`);
  await page.getByTestId("settings-sidecar-form-save").click();
  row = sidecarRow("Acceptance sidecar edited");
  await row.waitFor({ timeout: 30_000 });
  await waitForStatus(row, "running");
  await waitFor("edited fixture process", () => countLines(startsPath), (count) => count === 2);
  let saved = JSON.parse(await readFile(sidecarsPath, "utf8"));
  assert.equal(saved.sidecars.length, 1);
  assert.equal(saved.sidecars[0].name, "Acceptance sidecar edited");
  assert.equal(saved.sidecars[0].env.PUBLIC_DEMO, "retained-value", "An empty redacted value must preserve the stored value");
  assert.equal((await stat(sidecarsPath)).mode & 0o777, 0o600, "Sidecar definitions must have mode 0600");
  report.checks.push("Edit replaced the running child; the environment value stayed hidden in UI state and persisted unchanged");

  await row.getByTestId("settings-sidecar-stop").click();
  await waitForStatus(row, "stopped");
  await waitFor("stopped child process", () => countLines(stopsPath), (count) => count === 2);
  await row.getByTestId("settings-sidecar-start").click();
  await waitForStatus(row, "running");
  await waitFor("manually started child process", () => countLines(startsPath), (count) => count === 3);
  await row.getByRole("button", { name: "Restart", exact: true }).click();
  await waitForStatus(row, "running");
  await waitFor("restarted child process", () => countLines(startsPath), (count) => count === 4);
  await waitFor("restarted child was stopped", () => countLines(stopsPath), (count) => count === 3);
  report.checks.push("Stop, Start and Restart controlled the real child and completed orderly process-group stops");

  await shutdown();
  await waitFor("child stop on app quit", () => countLines(stopsPath), (count) => count === 4);
  saved = JSON.parse(await readFile(sidecarsPath, "utf8"));
  assert.equal(saved.sidecars[0].enabled, true, "The enabled definition must survive app shutdown");
  await launch("relaunch");
  await openSidecars();
  row = sidecarRow("Acceptance sidecar edited");
  await row.waitFor({ timeout: 30_000 });
  await waitForStatus(row, "running");
  await waitFor("child auto-start after relaunch", () => countLines(startsPath), (count) => count === 5);
  report.checks.push("App relaunch restored the persisted definition and restarted its enabled child");

  await row.getByTestId("settings-sidecar-remove").click();
  const dialog = page.getByRole("alertdialog");
  await dialog.waitFor({ timeout: 10_000 });
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await row.waitFor();
  await row.getByTestId("settings-sidecar-remove").click();
  await page.getByTestId("settings-sidecar-remove-confirm").click();
  await row.waitFor({ state: "detached", timeout: 30_000 });
  await waitFor("child stop on removal", () => countLines(stopsPath), (count) => count === 5);
  saved = JSON.parse(await readFile(sidecarsPath, "utf8"));
  assert.deepEqual(saved.sidecars, [], "Removal must delete only the sidecar definition");
  await access(fixtureScript);
  await access(startsPath);
  await access(stopsPath);
  report.checks.push("Remove required confirmation, stopped the child, removed only its definition and preserved fixture files");

  await page.screenshot({ path: join(outputRoot, "sidecars-settings.png"), fullPage: true });
  assert.deepEqual(report.errors, [], "Renderer errors and unexpected external requests must be absent");
  assert.equal(await sourceDigest(), report.sidecarSourceSha256, "Sidecar source changed during the acceptance run");
  report.passed = true;
} catch (error) {
  report.errors.push(error instanceof Error ? error.stack || error.message : String(error));
  report.passed = false;
  if (page) {
    report.failureUi = (await page.locator("body").innerText({ timeout: 5_000 }).catch(() => "unavailable")).slice(0, 6_000);
  }
} finally {
  await shutdown().catch((error) => report.errors.push(`Electron shutdown: ${String(error)}`));
  await writeFile(join(outputRoot, "electron.log"), appLogs.slice(-100_000));
  await writeFile(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Sidecars acceptance receipt: ${receiptPath}; passed: ${report.passed === true}`);
}

if (!report.passed) process.exitCode = 1;
