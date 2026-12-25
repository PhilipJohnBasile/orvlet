// Shared helpers for the opt-in, isolated desktop Electron acceptance fixtures: a disposable home
// (createAcpHome), explicit packaged executable when supplied, and no default-port runtime detection.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
export const desktopAppPath = join(root, "packages/desktop");
const require = createRequire(join(desktopAppPath, "package.json"));
const { _electron } = require("playwright-core");

export async function waitFor(read, label, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(150);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Text of an OpenAI-style message content (string or parts). */
export const textOf = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => part?.text ?? "").join("\n")
      : "";

/** The existing owner verifies the complete package receipt before supplying this executable pin. */
export async function packagedLaunch(pin) {
  assert.ok(isAbsolute(pin?.path ?? ""), "Packaged executable must be absolute");
  assert.match(pin.sha256 ?? "", /^[a-f0-9]{64}$/u);
  const executable = await realpath(pin.path);
  assert.equal(executable, resolve(pin.path), "Packaged executable alias is not admitted");
  const info = await lstat(executable);
  assert.ok(info.isFile() && !info.isSymbolicLink(), "Packaged executable must be a regular file");
  assert.equal(basename(dirname(executable)), "MacOS");
  assert.equal(basename(dirname(dirname(executable))), "Contents");
  const bundle = dirname(dirname(dirname(executable)));
  assert.ok(basename(bundle).endsWith(".app"), "Packaged executable must belong to an app bundle");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(executable)) hash.update(chunk);
  assert.equal(hash.digest("hex"), pin.sha256, "Packaged executable changed before launch");
  return { executablePath: executable, args: [], cwd: bundle };
}

/** The source Electron; an incomplete install is named with the offline repair command. */
export function sourceElectronExecutable() {
  try {
    return require("electron");
  } catch (error) {
    throw new Error(`${error.message}. Restore it offline from the Electron cache: node scripts/ensure-electron-binary.mjs`, { cause: error });
  }
}

/** Launches the selected desktop build on the fixture home and returns the main composer window. */
export async function launchDesktop(fixture, name, { backgroundAcceptance = false, onApp, packagedExecutable, packagedArgs = [], chromiumSoftwareRenderer = false, developmentAppPath = desktopAppPath, extraArgs = [], allowGpu = false, localRuntimeDetection = "off", mainWindowTimeoutMs = Number(process.env.ORVLET_DESKTOP_MAIN_WINDOW_TIMEOUT_MS) || 180_000 } = {}) {
  // localRuntimeDetection "on" lets the Local models scan probe the default loopback ports (row 2042).
  if (packagedExecutable !== undefined) {
    assert.equal(typeof onApp, "function", "Packaged launch requires the existing owner callback");
  }
  // packagedArgs: Chromium switches for the packaged executable, e.g. --use-mock-keychain so a
  // fixture never creates or reads a login-keychain item. extraArgs: Chromium switches for the
  // development launch, e.g. --use-fake-device-for-media-stream (a synthetic camera, no OS device).
  // allowGpu omits --disable-gpu: Chromium's synthetic camera delivers no frames without the GPU
  // process on macOS (row 1216, 2026-10-24).
  const launch = packagedExecutable !== undefined
    ? { ...(await packagedLaunch(packagedExecutable)), args: [...packagedArgs] }
    : { executablePath: sourceElectronExecutable(), args: ["--use-mock-keychain", ...(allowGpu ? [] : ["--disable-gpu"]), ...extraArgs, developmentAppPath], cwd: developmentAppPath };
  const sanitizedFixtureEnv = { ...fixture.env };
  delete sanitizedFixtureEnv.ELECTRON_RUN_AS_NODE;
  // The isolated home uses an allowlist. Carry explicit CPU-only test constraints into Electron.
  for (const key of ["ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE", "ORVLET_DISABLE_ORVLET_ENGINE"]) {
    if (process.env[key] === "1") sanitizedFixtureEnv[key] = "1";
  }
  const app = await _electron.launch({
    ...launch,
    ...(chromiumSoftwareRenderer ? { args: [...launch.args, "--disable-gpu"] } : {}),
    env: {
      ORVLET_SESSION_DB_PATH: join(fixture.home, ".orvlet", "session.db"),
      ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: join(fixture.home, ".orvlet", "personal-providers.json"),
      ...sanitizedFixtureEnv,
      ORVLET_DESKTOP_HOME_DIR: fixture.home,
      ORVLET_DESKTOP_USER_DATA_DIR: join(fixture.home, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(fixture.home, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `${name} ${process.pid}`,
      ORVLET_HOME: join(fixture.home, ".orvlet"),
      ORVLET_LOCAL_RUNTIME_DETECTION: localRuntimeDetection,
      ORVLET_DESKTOP_BACKGROUND_ACCEPTANCE: backgroundAcceptance ? "1" : "0",
      ...(backgroundAcceptance ? { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" } : {}),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    // A busy shared machine can take minutes to start Electron.
    timeout: Number(process.env.ORVLET_DESKTOP_LAUNCH_TIMEOUT_MS) || 180_000,
  });
  onApp?.(app);
  if (packagedExecutable !== undefined) {
    assert.equal(await app.evaluate(({ app: electronApp }) => electronApp.isPackaged), true,
      "The accepted executable did not start a packaged app");
  }
  let page;
  try {
    page = await waitFor(async () => {
      for (const candidate of app.windows()) {
        const count = await candidate
          .getByTestId("v4-composer-input")
          .count()
          .catch(() => 0);
        if (count) return candidate;
      }
      return false;
    }, "main window", mainWindowTimeoutMs);
  } catch (error) {
    // Record what the app showed instead of the composer, so a start-up failure can be diagnosed.
    for (const [index, candidate] of app.windows().entries()) {
      const url = candidate.url();
      const text = await candidate.locator("body").innerText({ timeout: 2_000 }).catch(() => "");
      console.error(`[launchDesktop] window ${index} ${url}\n${text.slice(0, 1_500)}`);
      if (process.env.ORVLET_TEST_OUT_DIR) {
        await candidate.screenshot({ path: join(process.env.ORVLET_TEST_OUT_DIR, `main-window-timeout-${index}.png`) }).catch(() => {});
      }
    }
    if (app.windows().length === 0) console.error("[launchDesktop] no window opened");
    // The caller never receives this app, so it cannot quit it: stop it (and its process group)
    // here instead of leaving Electron and its helpers running after the fixture ends.
    const child = app.process();
    await app.close().catch(() => {});
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {}
    onApp?.(undefined);
    throw error;
  }
  page.setDefaultTimeout(25_000);
  return { app, page, backgroundAcceptance };
}

/** Approved quit; resolves with the Electron exit code. */
export async function quitDesktop(app) {
  const child = app.process();
  void app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, "Electron exit");
  return child.exitCode;
}

/** Answers a pending tool approval once with Allow once; false when nothing is asked. */
export async function approveOnceIfAsked(page) {
  const panel = page.getByTestId("permission-panel").filter({ visible: true }).first();
  const allow = panel.locator('[data-permission-option-kind="allowOnce"]').first();
  if (!(await allow.isVisible())) return false;
  try {
    // Press focuses the choice. An approval can disappear while parallel tool results settle.
    await allow.press("Enter", { timeout: 2000 });
    const confirm = panel.getByRole("button", { name: "Confirm", exact: true });
    if (await confirm.isVisible()) {
      await confirm.focus({ timeout: 2000 });
      await confirm.click({ timeout: 4000 });
    }
    return true;
  } catch (error) {
    if (page.isClosed() || await allow.isVisible()) throw error;
    return false;
  }
}
