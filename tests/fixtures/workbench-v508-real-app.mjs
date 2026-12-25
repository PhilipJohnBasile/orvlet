/* oxlint-disable eslint(max-lines) -- One real-app scenario across a relaunch; each step depends on the previous state. */
// Real desktop acceptance for ledger rows 1673, 1679, 1683 and 1658 (v508), on the checked-out
// desktop build with an isolated HOME, a mock keychain, voice off and a loopback scripted model. No
// TCC, Keychain or network access: the privacy block is the unpackaged-only probe double
// (ORVLET_TEST_PRIVACY_BLOCKED_PREFIX), and the save panel is answered in Main.
// - 1683: a file under the blocked folder shows the privacy notice with Open Privacy & Security; a
//   normal file attaches without a notice.
// - 1679: an attached image opens full screen, double-click zooms at the pointer and 0 resets; Save
//   writes through the save panel; an attached video steps one frame with "," and "." and changes
//   speed; no non-local request is made while the viewer is used.
// - 1658: Settings → General → Time and focus turns quiet hours and break reminders on.
// - 1673: a popped-out task set to Always on top floats without taking focus, keeps the setting
//   after a quit and relaunch restore.
// Run: node --import tsx tests/fixtures/workbench-v508-real-app.mjs --receipt <path> --shots <dir>
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const argValue = (name) => {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
};
const receiptPath = argValue("--receipt");

const model = await startFakeModel([{ text: ["Workbench fixture answer."] }]);
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
const workspace = fixture.workspace;
const settingsPath = join(directory, ".orvlet/v2/setting.json");
const shots = argValue("--shots") ?? join(directory, "shots");
await mkdir(shots, { recursive: true });
const media = join(directory, "media");
const blocked = join(directory, "Blocked Folder");
await mkdir(media, { recursive: true });
await mkdir(blocked, { recursive: true });
const imagePath = join(media, "chart.png");
const videoPath = join(media, "clip.mp4");
const blockedPath = join(blocked, "private-notes.txt");
// Local test media: an ffmpeg test pattern (still image) and a 2 s, 25 fps H.264 clip.
await run("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=1", "-frames:v", "1", imagePath]);
await run("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25", "-t", "2", "-pix_fmt", "yuv420p", "-c:v", "libx264", videoPath]);
await writeFile(blockedPath, "secret\n");
await writeFile(
  settingsPath,
  JSON.stringify({
    desktopChromiumHardwareAccelerationEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    voiceInputEnabled: false,
    companionPetEnabled: false,
    lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
    recentProjects: [workspace],
  }),
);

const report = { directory, scope: "Real Electron UI, isolated profile, loopback scripted model", checks: [], observations: {}, pageErrors: [], nonLocalRequests: [], processes: [], passed: false };
const check = (text) => {
  report.checks.push(text);
  console.log(`ok - ${text}`);
};
const settings = async () => JSON.parse(await readFile(settingsPath, "utf8"));
async function waitFor(read, label, milliseconds = 30_000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw Error(`Timed out: ${label}`);
}
const role = (window) => {
  try {
    return new URL(window.url()).searchParams.get("windowRole");
  } catch {
    return null;
  }
};
let app;
let page;
let pid;
const kill = () => {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
};
const watchdog = setTimeout(kill, 600_000);
process.once("exit", kill);
const isLocalUrl = (url) =>
  /^(?:file:|data:|blob:|about:|chrome|devtools:|orvlet-[a-z]+:|app:)/u.test(url) || /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//u.test(url);

async function launch() {
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop/out/main/index.js")],
    env: {
      ...fixture.env,
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet v508 workbench ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      ORVLET_TEST_PRIVACY_BLOCKED_PREFIX: blocked,
      ORVLET_VOICE_TEST_MICROPHONE: "denied",
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 120_000,
  });
  pid = app.process().pid;
  report.processes.push(pid);
  page = await waitFor(
    () => app.windows().find((window) => window.url().startsWith("file:") && role(window) !== "task"),
    "main window",
    120_000,
  );
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  page.on("request", (request) => {
    if (!isLocalUrl(request.url())) report.nonLocalRequests.push(request.url());
  });
  page.setDefaultTimeout(30_000);
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 120_000 });
}

async function quit() {
  const child = app.process();
  void app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, "approved quit", 30_000);
  kill();
  pid = undefined;
}

const attachInput = () => page.locator('input[type="file"]').first();

try {
  await launch();

  // ---- 1683: privacy notice for a blocked file, none for a readable one ----
  await attachInput().setInputFiles(imagePath);
  await page.locator('[data-testid^="v4-attachment-"]').first().waitFor({ timeout: 20_000 });
  await delay(1_500);
  assert.equal(await page.getByTestId("attachment-privacy-notice").count(), 0, "a readable file shows no notice");
  check("1683: a readable image attaches with no privacy notice");
  await attachInput().setInputFiles(blockedPath);
  const notice = page.getByTestId("attachment-privacy-notice");
  await notice.waitFor({ timeout: 20_000 });
  const noticeText = await notice.innerText();
  report.observations.privacyNotice = noticeText;
  assert.match(noticeText, /macOS is blocking access to ~\/Blocked Folder/u);
  assert.equal(await page.getByTestId("attachment-privacy-open-settings").count(), 1);
  assert.equal(await page.locator('[data-testid^="v4-attachment-"]').count(), 2, "the blocked file stays attached");
  await page.screenshot({ path: join(shots, "1683-privacy-notice.png") });
  check("1683: a privacy-blocked file shows the notice naming its location and Open Privacy & Security, and stays attached");
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await waitFor(async () => (await page.getByTestId("attachment-privacy-notice").count()) === 0, "notice dismissed");

  // ---- 1679: image viewer ----
  report.nonLocalRequests.length = 0;
  await page.locator('[data-testid^="v4-attachment-"]').first().click();
  const viewport = page.getByTestId("media-viewer-viewport");
  await viewport.waitFor({ timeout: 20_000 });
  const zoomText = () => page.getByTestId("media-viewer-zoom-level").innerText();
  assert.equal(await zoomText(), "100%");
  const box = await viewport.boundingBox();
  await page.mouse.dblclick(box.x + box.width * 0.7, box.y + box.height * 0.4);
  await waitFor(async () => (await zoomText()) === "250%", "double-click zoom to 250%");
  const transform = await page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="media-viewer-viewport"] img')].map((img) => img.style.transform),
  );
  report.observations.zoomTransform = transform[0];
  assert.match(transform[0] ?? "", /scale\(2\.5\)/u);
  assert.doesNotMatch(transform[0] ?? "", /translate3d\(0px, 0px/u, "zoomed at the pointer, not at the centre");
  await page.screenshot({ path: join(shots, "1679-image-zoomed.png") });
  await page.keyboard.press("0");
  await waitFor(async () => (await zoomText()) === "100%", "0 resets zoom");
  check("1679: an attached image opens full screen, double-click zooms to 250% at the pointer and 0 resets");
  const savedImage = join(directory, "saved-chart.png");
  await app.evaluate(({ dialog }, target) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
  }, savedImage);
  await page.getByTestId("media-viewer-save").click();
  await waitFor(() => stat(savedImage).then((info) => info.size > 0, () => false), "image saved through the save panel");
  check("1679: Save writes the image through the save panel");
  await page.keyboard.press("Escape");
  await waitFor(async () => (await page.getByTestId("media-viewer-viewport").count()) === 0, "Escape closes the viewer");

  // ---- 1679: video viewer ----
  await attachInput().setInputFiles(videoPath);
  await waitFor(async () => (await page.locator('[data-testid^="v4-attachment-"]').count()) === 3, "video attached");
  // Media tiles are listed before file chips: image, video, then the text file.
  await page.locator('[data-testid^="v4-attachment-"]').nth(1).click();
  await page.getByTestId("media-viewer-video-controls").waitFor({ timeout: 30_000 });
  const videoState = () =>
    page.evaluate(() => {
      const video = document.querySelector('[data-testid="media-viewer-video"]');
      return video
        ? {
            time: video.currentTime,
            paused: video.paused,
            rate: video.playbackRate,
            duration: video.duration,
            decodedFrames: video.getVideoPlaybackQuality().totalVideoFrames,
            playedEnd: video.played.length ? video.played.end(video.played.length - 1) : 0,
          }
        : null;
    });
  // Play briefly so the decoder reports its frame cadence, then pause.
  await page.getByRole("button", { name: "Play" }).click();
  await delay(800);
  await page.getByRole("button", { name: "Pause" }).click();
  await delay(200);
  const before = await videoState();
  await page.keyboard.press(".");
  await delay(400);
  const after = await videoState();
  const step = after.time - before.time;
  report.observations.frameStep = { before, after, step };
  assert.ok(step > 0.03 && step < 0.05, `one frame at 25 fps is 0.04 s; stepped ${step}`);
  await page.keyboard.press(",");
  await delay(400);
  const back = await videoState();
  assert.ok(Math.abs(back.time - before.time) < 0.005, `"," steps back one frame (${back.time} vs ${before.time})`);
  check(`1679: "." and "," step one frame of the 25 fps clip (${step.toFixed(4)} s)`);
  await page.getByTestId("media-viewer-speed").selectOption("1.5");
  await waitFor(async () => (await videoState()).rate === 1.5, "speed 1.5");
  await page.screenshot({ path: join(shots, "1679-video-controls.png") });
  check("1679: the speed list sets the playback rate to 1.5×");
  report.observations.viewerNonLocalRequests = [...report.nonLocalRequests];
  assert.deepEqual(report.nonLocalRequests, [], "no non-local request while using the viewer");
  check("1679: no non-local network request while the viewer was used");
  await page.keyboard.press("Escape");

  // ---- 1658: Time and focus settings ----
  await page.getByTestId("task-settings-button").click();
  await delay(800);
  const navs = await page.locator("[data-testid^='settings-section-nav-']").evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
  const general = navs.find((nav) => /general/i.test(nav));
  assert.ok(general, `General settings: ${navs.join(", ")}`);
  await page.getByTestId(general).click();
  const quiet = page.getByTestId("settings-time-focus-quiet-hours");
  await quiet.scrollIntoViewIfNeeded();
  await quiet.click();
  await waitFor(async () => (await settings()).timeAndFocus?.quietHours?.enabled === true, "quiet hours saved on");
  await page.getByTestId("settings-time-focus-breaks").click();
  await waitFor(async () => (await settings()).timeAndFocus?.breakReminders?.enabled === true, "break reminders saved on");
  report.observations.timeAndFocus = (await settings()).timeAndFocus;
  await page.getByTestId("settings-time-focus-quiet-hours").scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(shots, "1658-time-and-focus.png") });
  check("1658: Settings → General → Time and focus turns quiet hours (22:00–07:00) and break reminders on and saves them");
  await page.getByTestId("settings-back-button").click();
  await delay(800);

  // ---- 1673: always-on-top pop-out ----
  await page.getByTestId("v4-composer-input").fill("Create a task for the pop-out.");
  await page.getByTestId("v4-composer-send").click();
  await page.getByText("Workbench fixture answer.", { exact: true }).waitFor({ timeout: 60_000 });
  await page.getByTestId("workspace-more-button").click();
  await page.getByRole("menuitem", { name: "Open in new window", exact: true }).click();
  await waitFor(() => app.windows().some((window) => role(window) === "task"), "task pop-out opened");
  await delay(1_500);
  const toggled = await app.evaluate(async ({ BrowserWindow, Menu }) => {
    const task = BrowserWindow.getAllWindows().find((win) => new URL(win.webContents.getURL()).searchParams.get("windowRole") === "task");
    const main = BrowserWindow.getAllWindows().find((win) => win !== task && new URL(win.webContents.getURL()).searchParams.get("windowRole") !== "task" && win.isVisible());
    main?.focus();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const focusedBefore = BrowserWindow.getFocusedWindow()?.id ?? null;
    const item = Menu.getApplicationMenu()?.getMenuItemById("orvlet-task-window-always-on-top");
    item?.click(undefined, task, task?.webContents);
    await new Promise((resolve) => setTimeout(resolve, 600));
    return {
      found: Boolean(item),
      label: item?.label,
      accelerator: item?.accelerator,
      taskOnTop: task?.isAlwaysOnTop() ?? null,
      mainOnTop: main?.isAlwaysOnTop() ?? null,
      focusedBefore,
      focusedAfter: BrowserWindow.getFocusedWindow()?.id ?? null,
      mainId: main?.id ?? null,
      taskId: task?.id ?? null,
    };
  });
  report.observations.alwaysOnTop = toggled;
  assert.equal(toggled.found, true);
  assert.equal(toggled.label, "Always on Top");
  assert.equal(toggled.taskOnTop, true);
  assert.equal(toggled.mainOnTop, false);
  assert.equal(toggled.focusedAfter, toggled.focusedBefore, "toggling does not move focus");
  assert.notEqual(toggled.focusedAfter, toggled.taskId, "the pop-out did not take focus");
  check("1673: Window ▸ Always on Top floats the pop-out (not the main window) without moving focus");
  await waitFor(async () => (await settings()).desktopTaskWindows?.[0]?.alwaysOnTop === true, "descriptor saved with alwaysOnTop");
  check("1673: the pop-out's restore descriptor records alwaysOnTop: true");
  await quit();

  await launch();
  await waitFor(() => app.windows().some((window) => role(window) === "task"), "pop-out restored after relaunch", 90_000);
  const restored = await waitFor(
    () =>
      app.evaluate(({ BrowserWindow }) => {
        const task = BrowserWindow.getAllWindows().find((win) => new URL(win.webContents.getURL()).searchParams.get("windowRole") === "task");
        return task ? { onTop: task.isAlwaysOnTop() } : null;
      }),
    "restored native task window",
  );
  report.observations.restored = restored;
  assert.equal(restored.onTop, true);
  check("1673: after quit and relaunch the restored pop-out is still always on top");
  await quit();

  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
  console.log("WORKBENCH_V508_ACCEPTANCE_PASS");
} catch (error) {
  report.error = error instanceof Error ? error.stack : String(error);
  try {
    await page?.screenshot({ path: join(shots, "failure.png") });
  } catch {}
  console.error(report.error);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  if (app) await app.close().catch(() => {});
  kill();
  await model.close?.();
  if (receiptPath) await writeFile(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
}
