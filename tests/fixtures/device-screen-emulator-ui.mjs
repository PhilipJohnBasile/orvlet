// Real Android emulator in the source desktop's Device screen pane (specs/device-tools.md "Device
// screen pane"): the side pane add menu opens the device list, the emulator is chosen, and the
// user's own pointer clicks/drags on the screen image and the Back/Home/Recent apps buttons reach the
// device through IPlatformService → Main → adb. Each effect is checked on the device itself (focused
// window and UI Automator tree). Opt-in: ORVLET_TEST_REAL_EMULATOR=<avd name>. Disposable profile,
// mock keychain, no model request; the AVD runs read-only, headless, offline.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { androidSdk, launcherPackage, nodeCenter, startAndroidEmulator } from "./android-emulator-session.mjs";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const avd = process.env.ORVLET_TEST_REAL_EMULATOR;
assert.ok(avd, "Set ORVLET_TEST_REAL_EMULATOR to the name of an existing AVD.");
const port = Number(process.env.ORVLET_TEST_REAL_EMULATOR_PORT ?? 5582);
// The device screen tab belongs to a task, so one scripted turn creates the task first.
const model = await startFakeModel([{ text: ["Device screen fixture task ready."] }]);
const fixture = await createAcpHome(model.port);
const directory = process.env.ORVLET_TEST_OUT_DIR ?? join(fixture.home, "evidence");
await mkdir(directory, { recursive: true });
fixture.env.ANDROID_HOME = androidSdk();
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({ chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true, lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }], recentProjects: [fixture.workspace] }),
);
const report = { directory, avd, scope: "Source Electron Device screen pane of a task (one scripted loopback model turn creates the task), real pointer input on the rendered emulator image and key buttons → IPlatformService → Main → adb → real read-only AVD; device effects observed through adb", checks: [], errors: [], passed: false };
let device, app, page;
const check = async (name) => {
  report.checks.push(name);
  console.log(`[device-screen-ui] ✔ ${name}`);
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
};
const image = () => page.getByTestId("device-screen-image");
const imageSource = () => image().getAttribute("src");
/** The client point over device pixel (x, y) of the rendered, letterboxed screen image. */
async function clientPoint({ x, y }) {
  const geometry = await image().evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { left: box.left, top: box.top, width: box.width, height: box.height, naturalWidth: element.naturalWidth, naturalHeight: element.naturalHeight };
  });
  const scale = Math.min(geometry.width / geometry.naturalWidth, geometry.height / geometry.naturalHeight);
  return {
    x: geometry.left + (geometry.width - geometry.naturalWidth * scale) / 2 + (x + 0.5) * scale,
    y: geometry.top + (geometry.height - geometry.naturalHeight * scale) / 2 + (y + 0.5) * scale,
  };
}
async function frameAfter(previous, label) {
  return waitFor(async () => {
    const source = await imageSource();
    return source && source !== previous ? source : false;
  }, label, 20_000);
}
const keyButton = (name) => page.getByTestId("device-screen-keys").getByRole("button", { name, exact: true });

try {
  device = await startAndroidEmulator({ avd, port });
  const launcher = launcherPackage(device.uiNodes());
  const { width, height } = device.size();
  report.device = { serial: device.serial, size: `${width}x${height}`, launcher };

  ({ app, page } = await launchDesktop(fixture, "Orvlet device screen"));
  page.on("pageerror", (error) => report.errors.push(error.message));
  const composer = page.getByTestId("v4-composer-input");
  await composer.fill("Open the emulator screen.");
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  await page.getByText("Device screen fixture task ready.", { exact: true }).waitFor({ timeout: 45_000 });
  const toggle = page.getByTestId("side-pane-toggle").filter({ visible: true }).first();
  await toggle.waitFor();
  if ((await toggle.getAttribute("aria-label"))?.toLowerCase().includes("expand")) await toggle.click();
  // An empty side pane lists only its first-tab choices; Device screen is in the add (+) menu.
  const trigger = page.locator("[data-side-pane-add-tab-trigger]").filter({ visible: true }).first();
  if (!(await trigger.isVisible().catch(() => false))) {
    await page.locator('[data-side-pane-open-tab-item="find-in-files"]').first().click();
    await trigger.waitFor({ timeout: 20_000 });
  }
  await trigger.click();
  await page.locator('[data-side-pane-add-item="device-screen"]').click();
  const list = page.getByTestId("device-screen-list");
  await list.waitFor({ timeout: 20_000 });
  const entry = list.getByRole("button").filter({ hasText: /Android/u }).filter({ hasNot: page.locator("[disabled]") });
  await waitFor(async () => (await entry.count()) === 1 && (await entry.first().isEnabled()), "the running emulator is listed and available", 30_000);
  report.listedAs = (await entry.first().innerText()).replace(/\s+/gu, " ").trim();
  await entry.first().click();
  await page.getByTestId("device-screen-viewer").waitFor();
  await image().waitFor({ timeout: 30_000 });
  await waitFor(async () => (await page.getByTestId("device-screen-status").innerText()) === "Live", "the viewer is live");
  await page.screenshot({ path: join(directory, "pane-initial.png"), timeout: 5_000 });
  await check(`Side pane → Device screen lists the running emulator (${report.listedAs}) and shows its live screen`);

  let source = await imageSource();
  await keyButton("Home").click();
  await device.waitFor(() => device.focusedPackage() === launcher && device.uiNodes().some((node) => node.id.endsWith(":id/workspace")), "Home shows the launcher");
  // The launcher was already on the home screen, so the frame may legitimately stay identical.
  source = await imageSource();
  await check("The pane's Home button sent KEYCODE_HOME: the launcher's home screen is focused on the device");

  // A pointer drag on the image, from 55 % to 15 % of the screen height, over ~450 ms.
  const from = await clientPoint({ x: Math.round(width / 2), y: Math.round(height * 0.55) });
  const to = await clientPoint({ x: Math.round(width / 2), y: Math.round(height * 0.15) });
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let step = 1; step <= 15; step += 1) {
    await page.mouse.move(from.x + ((to.x - from.x) * step) / 15, from.y + ((to.y - from.y) * step) / 15);
    await delay(30);
  }
  await page.mouse.up();
  const drawer = await device.waitFor(() => {
    const nodes = device.uiNodes();
    return nodes.some((node) => node.id.endsWith(":id/apps_list_view")) ? nodes : null;
  }, "the drag opened the app drawer");
  source = await frameAfter(source, "a new frame after the swipe");
  await page.screenshot({ path: join(directory, "pane-app-drawer.png"), timeout: 5_000 });
  await check("A pointer drag on the screen image became an adb swipe: the device's app drawer opened");

  const icons = drawer.filter((node) => node.id.endsWith(":id/icon") && node.desc && node.bounds);
  const icon = icons.find((node) => node.desc === "Clock") ?? icons[0];
  assert.ok(icon, "the drawer lists apps");
  const target = await clientPoint(nodeCenter(icon));
  await page.mouse.click(target.x, target.y);
  const opened = await device.waitFor(() => {
    const focused = device.focusedPackage();
    return focused && focused !== launcher ? focused : null;
  }, `the click opened ${icon.desc}`);
  report.tapped = { app: icon.desc, devicePoint: nodeCenter(icon), opened };
  source = await frameAfter(source, "a new frame after the tap");
  await page.screenshot({ path: join(directory, "pane-app-opened.png"), timeout: 5_000 });
  await check(`A click on the ${icon.desc} icon in the image became a tap at its device position: ${opened} is focused`);

  await keyButton("Back").click();
  await device.waitFor(() => device.focusedPackage() === launcher, "Back left the app");
  source = await frameAfter(source, "a new frame after Back");
  await check(`The pane's Back button left ${opened}: the launcher is focused again`);

  // Home from inside an app, so the key has a visible effect (the first Home started at home):
  // open the app again with the same drag and click.
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let step = 1; step <= 15; step += 1) {
    await page.mouse.move(from.x + ((to.x - from.x) * step) / 15, from.y + ((to.y - from.y) * step) / 15);
    await delay(30);
  }
  await page.mouse.up();
  await device.waitFor(() => device.uiNodes().some((node) => node.id.endsWith(":id/apps_list_view")), "the drawer opened again");
  await page.mouse.click(target.x, target.y);
  await device.waitFor(() => device.focusedPackage() === opened, `${opened} is in front again`);
  source = await imageSource();
  await keyButton("Home").click();
  await device.waitFor(() => device.focusedPackage() === launcher && device.uiNodes().some((node) => node.id.endsWith(":id/workspace")), "Home from the app shows the home screen");
  source = await frameAfter(source, "a new frame after Home from the app");
  await check(`The pane's Home button, pressed while ${opened} was in front, brought the device to its home screen`);

  await keyButton("Recent apps").click();
  await device.waitFor(() => device.uiNodes().some((node) => node.id.endsWith(":id/overview_panel")), "Recent apps shows the overview");
  const recents = device.uiNodes().filter((node) => node.id.endsWith(":id/task")).map((node) => node.desc);
  report.recents = recents;
  source = await frameAfter(source, "a new frame after Recent apps");
  await page.screenshot({ path: join(directory, "pane-recents.png"), timeout: 5_000 });
  await check(`The pane's Recent apps button opened the device's overview (${recents.join(", ")})`);

  // A click in the letterbox bar beside the image is not on the screen: nothing is sent.
  const box = await image().boundingBox();
  const natural = await image().evaluate((element) => ({ width: element.naturalWidth, height: element.naturalHeight }));
  const drawnWidth = natural.width * Math.min(box.width / natural.width, box.height / natural.height);
  const errorsBefore = await page.getByRole("alert").count();
  assert.equal(errorsBefore, 0, "no capture or input error is shown");
  if (box.width - drawnWidth > 8) {
    await page.mouse.click(box.x + 2, box.y + box.height / 2);
    await delay(1_500);
    assert.ok(device.uiNodes().some((node) => node.id.endsWith(":id/overview_panel")), "a letterbox click changes nothing");
    await check("A click in the letterbox outside the drawn screen sends nothing (the overview stays open)");
  }
  assert.deepEqual(report.errors, []);
  assert.equal(await quitDesktop(app), 0);
  app = undefined;
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(directory, "failure.png"), timeout: 5_000 }).catch(() => {});
    await writeFile(join(directory, "failure-ui.txt"), await page.locator("body").innerText({ timeout: 3_000 }).catch(() => ""));
  }
} finally {
  if (app) await quitDesktop(app).catch(() => app.process().kill("SIGKILL"));
  if (device) await device.stop();
  await model.close().catch(() => {});
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, directory, checks: report.checks.length, failure: report.failure?.split("\n")[0] }));
  if (!process.env.ORVLET_TEST_OUT_DIR) await fixture.cleanup().catch(() => {});
}
if (!report.passed) process.exitCode = 1;
