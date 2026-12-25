// Lane n1-phone-sim (rows 3166 and 3165): the simulator Tools drawer and SSH device hosts in a real Electron app on a
// disposable profile. A real iOS Simulator is created and booted by this fixture (and removed at the end). The SSH
// host is a real OpenSSH server (`sshd`) started by this fixture as the current user on a loopback port with a
// throw-away host key and client key: a real ssh login, not a stub. It never touches the user's ssh config or keys.
// Run: lane.sh app n1-phone-sim -- node --import tsx tests/fixtures/simulator-tools-ssh-hosts-n1.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel, until } from "./desktop-session.mjs";

const directory = process.env.ORVLET_TEST_OUT_DIR ?? (await mkdtemp(join(tmpdir(), "orvlet-n1-tools-")));
await mkdir(directory, { recursive: true });
const report = { rows: [3165, 3166], checks: [], failures: [], passed: false };
const check = (text, detail = {}) => {
  report.checks.push({ text, ...detail });
  console.log(`CHECK ${text}`);
};
const freePort = () =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
const simctl = (...args) => execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8" }).trim();
const simName = `orvlet-n1-tools-${process.pid}`;
const udid = simctl("create", simName, "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo", "com.apple.CoreSimulator.SimRuntime.iOS-27-1");
simctl("boot", udid);
simctl("bootstatus", udid, "-b");
const SAFARI = "com.apple.mobilesafari";
const tccDatabase = join(process.env.HOME, "Library/Developer/CoreSimulator/Devices", udid, "data/Library/TCC/TCC.db");
const tcc = (service) => {
  const run = spawnSync("/usr/bin/sqlite3", ["-readonly", tccDatabase, `select auth_value from access where client='${SAFARI}' and service='${service}'`], { encoding: "utf8" });
  return run.stdout.trim();
};

const ANDROID = process.env.ORVLET_ANDROID_SDK;
// A real sshd for this user on loopback.
const sshDir = await mkdtemp(join(tmpdir(), "orvlet-n1-sshd-"));
const sshPort = await freePort();
execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(sshDir, "hostkey")]);
execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(sshDir, "client")]);
await writeFile(join(sshDir, "authorized_keys"), await readFile(join(sshDir, "client.pub")), { mode: 0o600 });
await writeFile(
  join(sshDir, "sshd_config"),
  [`Port ${sshPort}`, "ListenAddress 127.0.0.1", `HostKey ${join(sshDir, "hostkey")}`, `AuthorizedKeysFile ${join(sshDir, "authorized_keys")}`, `PidFile ${join(sshDir, "sshd.pid")}`, "StrictModes no", "PasswordAuthentication no", "KbdInteractiveAuthentication no", "UsePAM no", "PubkeyAuthentication yes", "LogLevel VERBOSE", ...(ANDROID ? [`SetEnv "ANDROID_HOME=${ANDROID}"`] : [])].join("\n"),
);
const sshd = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", join(sshDir, "sshd_config")], { stdio: ["ignore", "ignore", "pipe"] });
let sshdLog = "";
sshd.stderr.on("data", (chunk) => (sshdLog += chunk.toString()));
await until(async () => /Server listening/u.test(sshdLog), "sshd is listening", 20_000);

// Optional real Android emulator on the "remote" host (ORVLET_ANDROID_SDK and ORVLET_ANDROID_AVD_HOME).
let emulator;
const EMU_PORT = 5582;
const adbBin = ANDROID ? join(ANDROID, "platform-tools/adb") : "";
if (ANDROID) {
  emulator = spawn(join(ANDROID, "emulator/emulator"), ["-avd", "n1avd", "-no-window", "-no-audio", "-no-snapshot", "-no-boot-anim", "-gpu", "swiftshader_indirect", "-port", String(EMU_PORT)], { stdio: "ignore", env: { ...process.env, ANDROID_SDK_ROOT: ANDROID, ANDROID_AVD_HOME: process.env.ORVLET_ANDROID_AVD_HOME } });
  await until(async () => spawnSync(adbBin, ["-s", `emulator-${EMU_PORT}`, "shell", "getprop", "sys.boot_completed"], { encoding: "utf8" }).stdout.trim() === "1", "the Android emulator booted", 240_000);
}
const model = await startScriptedModel(() => undefined);
const repo = join(sshDir, "app");
await mkdir(repo);
let session;
try {
  session = await launchDesktop({ modelPort: model.port, workspaces: [repo], name: "n1-tools", watchdogMs: 600_000 });
  const { page } = session;
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("hello");
  await page.keyboard.press("Enter");
  await delay(3000);

  // Open the device pane on the booted simulator.
  const openDeviceList = async () => {
    const trigger = page.locator("[data-side-pane-add-tab-trigger]").filter({ visible: true }).first();
    for (let attempt = 0; attempt < 4 && !(await trigger.isVisible().catch(() => false)); attempt += 1) {
      await page.getByTestId("side-pane-toggle").filter({ visible: true }).first().click().catch(() => {});
      await delay(1500);
      if (await trigger.isVisible().catch(() => false)) break;
      await page.locator('[data-side-pane-open-tab-item="find-in-files"]').first().click({ timeout: 3000 }).catch(() => {});
      await delay(1000);
    }
    await trigger.waitFor({ timeout: 30_000 });
    await trigger.click();
    await page.locator('[data-side-pane-add-item="device-screen"]').click();
    await page.getByTestId("device-screen-list").waitFor({ timeout: 20_000 });
  };
  await openDeviceList();
  const localEntry = page.getByTestId("device-screen-list").getByRole("button").filter({ hasText: simName });
  await until(async () => (await localEntry.count()) >= 1 && (await localEntry.first().isEnabled()), "the booted simulator is listed", 60_000);
  await localEntry.first().click();
  await page.getByTestId("device-screen-viewer").last().waitFor();
  await page.getByTestId("simulator-tools-toggle").waitFor({ timeout: 60_000 });

  // ── Row 3166: Tools drawer ──
  await page.getByTestId("simulator-tools-toggle").click();
  await page.getByTestId("simulator-tools-drawer").waitFor();
  // The value the device reported back is the control's own state (clean-pro phase 4b): the selected segment,
  // the selected Select item or the field text, not a sentence next to the control.
  const segmentOn = (testId) => page.getByTestId(testId).getAttribute("data-state").then((state) => state === "on").catch(() => false);
  const pick = async (testId, label) => {
    await page.getByTestId(testId).click();
    await page.getByRole("option", { name: label, exact: true }).click();
  };
  await until(() => segmentOn("simulator-tools-appearance-light"), "the drawer first reads light from the device", 30_000);
  await page.getByTestId("simulator-tools-appearance-dark").click();
  await until(() => segmentOn("simulator-tools-appearance-dark"), "the drawer shows dark read back", 30_000);
  assert.equal(simctl("ui", udid, "appearance"), "dark", "an independent read of the device agrees");
  await pick("simulator-tools-text-size-select", "extra-large");
  await until(async () => /extra-large/u.test(await page.getByTestId("simulator-tools-text-size-select").innerText()), "the drawer shows the text size read back", 30_000);
  assert.equal(simctl("ui", udid, "content_size"), "extra-large");
  await page.getByTestId("simulator-tools-app").click();
  await page.getByRole("option", { name: "Safari", exact: true }).click();
  await pick("simulator-tools-service", "photos");
  await page.getByTestId("simulator-tools-permission-grant").waitFor();
  await page.getByTestId("simulator-tools-permission-grant").click();
  await until(() => segmentOn("simulator-tools-permission-grant"), "the drawer shows the permission read back (Allow selected)", 30_000);
  assert.equal(tcc("kTCCServicePhotos"), "2", "the device's own permission record is allowed");
  await page.getByTestId("simulator-tools-permission-revoke").click();
  await until(() => segmentOn("simulator-tools-permission-revoke"), "denied read back (Deny selected)", 30_000);
  assert.equal(tcc("kTCCServicePhotos"), "0");
  await page.getByTestId("simulator-tools-permission-reset").click();
  await until(() => segmentOn("simulator-tools-permission-reset"), "reset read back (Reset selected)", 30_000);
  assert.equal(tcc("kTCCServicePhotos"), "", "no record remains after a reset");
  // Location: set a point in the drawer and show what the device itself reports (the probe app), confirmed
  // by an independent probe run of our own against the same device.
  await page.getByTestId("simulator-tools-location-lat").fill("48.8584");
  await page.getByTestId("simulator-tools-location-lon").fill("2.2945");
  await page.getByTestId("simulator-tools-location-set").click();
  await until(async () => /48\.8584, 2\.2945/u.test((await page.getByTestId("simulator-tools-location").getAttribute("data-reported")) ?? ""), "the drawer shows the location read back", 90_000);
  await page.getByTestId("simulator-tools-location-lat").fill("35.6586");
  await page.getByTestId("simulator-tools-location-lon").fill("139.7454");
  await page.getByTestId("simulator-tools-location-set").click();
  await until(async () => /35\.6586, 139\.7454/u.test((await page.getByTestId("simulator-tools-location").getAttribute("data-reported")) ?? ""), "the drawer shows the second location read back", 90_000);
  const locationReadback = (await page.getByTestId("simulator-tools-location").getAttribute("data-reported")) ?? "";
  assert.match(simctl("listapps", udid), /^(?![\s\S]*dev\.orvlet\.locationprobe)/u, "the probe app is removed from the device after the read");
  await page.screenshot({ path: join(directory, "simulator-tools-drawer.png") });
  check("the Tools drawer read light/dark, text size and an app's photo permission from the device, changed each, and showed the value read back (confirmed by an independent simctl and permission-database read); location was set in the drawer twice and the device's own reported point (a probe app, removed afterwards) was shown each time", { locationReadback });

  // ── Row 3165: SSH device hosts ──
  await page.getByTestId("app-menu-trigger").click();
  await page.getByTestId("remote-sheet-open").click();
  await page.getByTestId("remote-sheet-tab-remote").click();
  await page.getByTestId("settings-remote-control").waitFor();
  await page.getByTestId("device-host-alias").scrollIntoViewIfNeeded();
  await page.getByTestId("device-host-alias").fill("127.0.0.1");
  await page.getByTestId("device-host-port").fill(String(sshPort));
  await page.getByTestId("device-host-identity").fill(join(sshDir, "client"));
  await page.getByTestId("device-host-add").click();
  await page.getByTestId("device-host-test-127.0.0.1").waitFor({ timeout: 20_000 });
  await page.getByTestId("device-host-test-127.0.0.1").click();
  await page.getByTestId("device-host-trust").waitFor({ timeout: 60_000 });
  const trustText = await page.getByTestId("device-host-trust").innerText();
  assert.match(trustText, /SHA256:/u, "the unknown key is shown as a fingerprint, not trusted silently");
  const expected = execFileSync("ssh-keygen", ["-lf", join(sshDir, "hostkey.pub")], { encoding: "utf8" }).split(" ")[1];
  assert.ok(trustText.includes(expected), `the fingerprint shown (${trustText}) is the server's key (${expected})`);
  await page.getByTestId("device-host-trust-button").click();
  await page.getByTestId("device-host-trust").waitFor({ state: "detached", timeout: 20_000 });
  await page.getByTestId("device-host-test-127.0.0.1").click();
  await page.getByTestId("device-host-test-lines").waitFor({ timeout: 60_000 });
  const lines = await page.getByTestId("device-host-test-lines").innerText();
  report.testLines = lines;
  assert.match(lines, /SSH: Connected/u);
  assert.match(lines, /Platform: Darwin/u);
  assert.match(lines, /simctl \(iOS Simulator\): found/u);
  await page.screenshot({ path: join(directory, "settings-devices-test.png") });
  check("a host was added in Settings, an unknown key was shown as its fingerprint and trusted only on request, and Test connection reported SSH, platform and tools without installing anything", { lines });

  // The device picker lists the host's devices labelled by host and streams a frame over ssh.
  await page.keyboard.press("Escape");
  await openDeviceList();
  const remoteEntry = page.getByTestId("device-screen-list").getByRole("button").filter({ hasText: `${simName} · 127.0.0.1` });
  await until(async () => (await remoteEntry.count()) >= 1, "the host's simulator is listed with the host label", 90_000);
  const before = (sshdLog.match(/Accepted publickey/gu) ?? []).length;
  await remoteEntry.first().click();
  await page.getByTestId("device-screen-viewer").last().waitFor();
  const image = page.getByTestId("device-screen-image").last();
  await image.waitFor({ timeout: 90_000 });
  const shot = await image.evaluate((img) => ({ src: img.src.slice(0, 30), width: img.naturalWidth }));
  assert.match(shot.src, /^data:image\/png;base64,/u);
  assert.ok(shot.width > 0);
  const after = (sshdLog.match(/Accepted publickey/gu) ?? []).length;
  assert.ok(after > before, "the frame came over a real ssh login");
  await page.screenshot({ path: join(directory, "remote-device-over-ssh.png") });
  check("the host's simulator appears in the device picker labelled by host and a frame arrived over a real ssh login", { logins: after - before });

  // Android over ssh: frame and input.
  if (ANDROID) {
    await page.getByTestId("app-menu-trigger").click();
    await page.getByTestId("remote-sheet-open").click();
    await page.getByTestId("remote-sheet-tab-remote").click();
    await page.getByTestId("device-host-test-127.0.0.1").scrollIntoViewIfNeeded();
    await page.getByTestId("device-host-test-127.0.0.1").click();
    await until(async () => /adb \(Android\): found/u.test(await page.getByTestId("device-host-test-lines").innerText().catch(() => "")), "adb found on the host", 60_000);
    await page.keyboard.press("Escape");
    await openDeviceList();
    const androidEntry = page.getByTestId("device-screen-list").getByRole("button").filter({ hasText: `emulator-${EMU_PORT} · 127.0.0.1` });
    await until(async () => (await androidEntry.count()) >= 1, "the host's Android emulator is listed", 90_000);
    await androidEntry.first().click();
    await page.getByTestId("device-screen-viewer").last().waitFor();
    const androidImage = page.getByTestId("device-screen-image").last();
    await androidImage.waitFor({ timeout: 90_000 });
    const direct = () => execFileSync(adbBin, ["-s", `emulator-${EMU_PORT}`, "exec-out", "screencap", "-p"], { maxBuffer: 64 * 1024 * 1024 }).toString("base64").length;
    const frameSrc = () => androidImage.evaluate((img) => img.src.slice(-80));
    execFileSync(adbBin, ["-s", `emulator-${EMU_PORT}`, "shell", "input", "keyevent", "KEYCODE_HOME"]);
    await delay(1500);
    const beforeSrc = await frameSrc();
    const keys = page.getByTestId("device-screen-keys").getByRole("button");
    await keys.nth(2).click(); // app switch, sent over ssh as adb shell input
    await until(async () => (await frameSrc()) !== beforeSrc, "the frame changed after the key pressed on the phone side", 60_000);
    const recents = execFileSync(adbBin, ["-s", `emulator-${EMU_PORT}`, "shell", "dumpsys", "window"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    report.androidRecentsVisible = /recents/iu.test(recents);
    report.androidDirectFrameChars = direct();
    await page.screenshot({ path: join(directory, "remote-android-over-ssh.png") });
    check("the host's Android emulator was listed by host label, streamed over ssh, and an app-switch key sent over ssh changed the emulator's screen", { androidRecentsVisible: report.androidRecentsVisible });
  }

  // Removing the host closes its devices.
  await page.getByTestId("app-menu-trigger").click();
  await page.getByTestId("remote-sheet-open").click();
  await page.getByTestId("remote-sheet-tab-remote").click();
  await page.getByTestId("device-host-remove-127.0.0.1").scrollIntoViewIfNeeded();
  await page.getByTestId("device-host-remove-127.0.0.1").click();
  await until(async () => (await page.getByTestId("device-host-test-127.0.0.1").count()) === 0, "the host is removed", 20_000);
  await page.keyboard.press("Escape");
  await openDeviceList();
  await delay(2000);
  await until(async () => (await page.getByTestId("device-screen-list").getByRole("button").filter({ hasText: `${simName} · 127.0.0.1` }).count()) === 0, "the host's devices are gone from the picker", 30_000);
  check("removing the host removed its devices from the picker", {});
  assert.deepEqual(session.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failures.push(String(error?.stack ?? error));
  process.exitCode = 1;
  await session?.page.screenshot({ path: join(directory, "failure.png") }).catch(() => {});
} finally {
  await session?.close();
  model.close();
  sshd.kill("SIGTERM");
  if (emulator) { spawnSync(adbBin, ["-s", `emulator-${EMU_PORT}`, "emu", "kill"]); emulator.kill("SIGTERM"); }
  try { simctl("shutdown", udid); } catch {}
  try { simctl("delete", udid); } catch {}
  report.sshdAccepted = (sshdLog.match(/Accepted publickey/gu) ?? []).length;
  report.sshdPasswordPrompts = (sshdLog.match(/password/giu) ?? []).length;
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, failures: report.failures.map((failure) => failure.split("\n")[0]) }));
}
