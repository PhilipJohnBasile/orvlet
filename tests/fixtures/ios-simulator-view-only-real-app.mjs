// Real desktop acceptance for the iOS Simulator view-only path (row 13; specs/device-tools.md and
// specs/ios-simulator-stream.md, "View-only fallback"). A real simulator is booted headless with
// simctl (Simulator.app is not opened). The Device screen pane tries the live view through the
// built helper, which only checks permissions (CGPreflightScreenCaptureAccess, AXIsProcessTrusted)
// and never asks; without a grant or without an on-screen Simulator window the pane says why and
// shows view-only simctl screenshots. Isolated HOME, mock keychain, loopback model. The fixture
// shuts down only a simulator it booted.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, root, startScriptedModel } from "./desktop-session.mjs";

const exec = promisify(execFile);
const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-ios-view-")));
const report = { base, checks: [], passed: false };
const developerDir = execFileSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8" }).trim();
const simctl = join(developerDir, "usr/bin/simctl");
assert.ok(existsSync(simctl), `simctl at ${simctl}`);
const helper = join(root, "packages/desktop/resources/ios-simulator-viewer/orvlet-ios-simulator-viewer");
report.helperInstalled = existsSync(helper);
async function until(predicate, label, ms = 30_000) {
  const start = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - start > ms) throw new Error(`Timed out: ${label}`);
    await delay(300);
  }
}

// Pick a shut-down iPhone; never touch one the user already runs.
const listing = JSON.parse((await exec(simctl, ["list", "devices", "available", "-j"])).stdout);
const devices = Object.entries(listing.devices).flatMap(([runtime, entries]) => entries.map((entry) => ({ ...entry, runtime })));
const target = devices.find((entry) => entry.name === "iPhone 17e" && entry.state === "Shutdown")
  ?? devices.find((entry) => entry.name.startsWith('iPhone') && entry.state === "Shutdown");
assert.ok(target, "a shut-down iPhone simulator is available");
report.device = { name: target.name, udid: target.udid, runtime: target.runtime };
report.simulatorAppRunningBefore = (await exec("/usr/bin/pgrep", ["-x", "Simulator"]).then(() => true, () => false));
report.xcode = (await exec("/usr/bin/xcodebuild", ["-version"]).catch(() => ({ stdout: "" }))).stdout.trim().split("\n")[0];

let booted = false;
const model = await startScriptedModel(() => undefined);
const repo = join(base, "app");
await mkdir(repo);
let s;
try {
  report.step = "boot";
  const bootStarted = Date.now();
  await exec(simctl, ["boot", target.udid]);
  booted = true;
  await exec(simctl, ["bootstatus", target.udid], { timeout: 180_000 });
  report.bootSeconds = Math.round((Date.now() - bootStarted) / 1000);
  const reference = join(base, "reference.png");
  await exec(simctl, ["io", target.udid, "screenshot", "--type=png", reference]);
  const png = await readFile(reference);
  report.referenceSize = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };

  s = await launchDesktop({ modelPort: model.port, workspaces: [repo], name: "ios-view", watchdogMs: 400_000 });
  const { page } = s;
  report.step = "task";
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("hello");
  await page.keyboard.press("Enter");
  await delay(3000);
  report.step = "device screen";
  const toggle = page.getByTestId("side-pane-toggle").filter({ visible: true }).first();
  await toggle.click();
  const trigger = page.locator("[data-side-pane-add-tab-trigger]").filter({ visible: true }).first();
  if (!(await trigger.isVisible().catch(() => false))) {
    await page.locator('[data-side-pane-open-tab-item="find-in-files"]').first().click();
    await trigger.waitFor({ timeout: 20_000 });
  }
  await trigger.click();
  await page.locator('[data-side-pane-add-item="device-screen"]').click();
  const list = page.getByTestId("device-screen-list");
  await list.waitFor({ timeout: 20_000 });
  const entry = list.getByRole("button").filter({ hasText: target.name });
  await until(async () => (await entry.count()) >= 1 && (await entry.first().isEnabled()), "the booted simulator is listed", 30_000);
  report.listedAs = (await entry.first().innerText()).replace(/\s+/gu, " ").trim();
  await entry.first().click();
  await page.getByTestId("device-screen-viewer").waitFor();

  report.step = "fallback";
  const notice = page.getByTestId("device-screen-fallback");
  await notice.waitFor({ timeout: 45_000 });
  report.fallbackNotice = (await notice.innerText()).trim();
  assert.match(report.fallbackNotice, /^Live view unavailable: /u);
  const image = page.getByTestId("device-screen-image");
  await image.waitFor({ timeout: 45_000 });
  const first = await image.evaluate((img) => ({ src: img.src.slice(0, 32), width: img.naturalWidth, height: img.naturalHeight, cursor: getComputedStyle(img).cursor }));
  report.firstImage = first;
  assert.match(first.src, /^data:image\/jpeg;base64,/u, "a simctl JPEG screenshot is shown");
  assert.deepEqual({ width: first.width, height: first.height }, report.referenceSize, "the image is the simulator's full display");
  // Several screenshots arrive while the tab is shown (one at a time, 0.5 s after the last).
  const sources = new Set();
  const sampleStart = Date.now();
  while (Date.now() - sampleStart < 8_000) {
    sources.add(await image.evaluate((img) => img.src.length + ":" + img.src.slice(-64)));
    await delay(400);
  }
  report.distinctFramesIn8s = sources.size;
  report.viewOnlyText = (await page.getByTestId("device-screen-viewer").innerText()).slice(0, 600);
  assert.match(report.viewOnlyText, /View only: simctl cannot send input/u);
  assert.equal(await page.getByTestId("device-screen-viewer").getByRole("alert").count(), 0, "no capture error is shown");
  await page.screenshot({ path: join(base, "ios-view-only.png") });
  report.checks.push(`13: the Device screen pane listed the booted ${target.name}; the live view did not start (${report.fallbackNotice}) and the pane showed view-only simctl screenshots at the device's full resolution (${first.width}x${first.height})`);
  report.simulatorAppRunningAfter = (await exec("/usr/bin/pgrep", ["-x", "Simulator"]).then(() => true, () => false));
  assert.equal(report.simulatorAppRunningAfter, report.simulatorAppRunningBefore, "Simulator.app was not opened");
  assert.deepEqual(s.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  await s?.page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
} finally {
  await s?.close();
  model.close();
  if (booted) {
    await exec(simctl, ["shutdown", target.udid]).catch((error) => (report.shutdownError = String(error)));
    report.shutDown = true;
  }
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify(report, null, 1));
}
if (!report.passed) process.exitCode = 1;
