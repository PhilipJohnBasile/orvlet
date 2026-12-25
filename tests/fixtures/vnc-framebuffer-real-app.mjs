// VNC framebuffer preview in the source desktop app against a real VNC guest
// (specs/vnc-framebuffer-preview.md; ledger row 15 "Views and controls a VNC or RFB guest").
//
// The guest is QEMU's own RFB server in front of an x86_64 UEFI firmware with no disks
// (tests/fixtures/qemu-vnc-guest.mjs), started paused, with VNC Authentication and listening on
// loopback only. The app connects from the Device screen pane's form with the user's pointer and
// keyboard. QEMU is the referee: its screendump must equal the viewer's canvas pixel for pixel, its
// input trace must show the click at the framebuffer position under the pointer and the typed keys,
// the guest's serial console must show the shell running the typed command, and its client trace
// must show each connection closing.
//
// Region checks: the new viewer replaces the device list and is selected in the list's own region
// (a) in the two-region layout when the saved device-screen region points elsewhere, and (b) in a
// three-group explicit split when the list sits in the third group.
//
// Opt-in: ORVLET_TEST_QEMU_SYSTEM=<qemu-system-x86_64> (ORVLET_TEST_QEMU_FIRMWARE_DIR defaults to
// <prefix>/share/qemu). Disposable profile under TMPDIR, mock keychain, runtime detection off, voice,
// computer use and pet off; one scripted loopback model turn creates the task the pane belongs to.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { desktopAppPath, launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";
import { startQemuVncGuest } from "./qemu-vnc-guest.mjs";
import { atShellPrompt, countMatches, createVncPaneDriver, directoryDigest, electronProcesses } from "./vnc-framebuffer-app-helpers.mjs";
import { clickSidePaneSplit } from "./side-pane-split.mjs";

const qemu = process.env.ORVLET_TEST_QEMU_SYSTEM;
assert.ok(qemu, "Set ORVLET_TEST_QEMU_SYSTEM to an existing qemu-system-x86_64.");
const firmwareDir = process.env.ORVLET_TEST_QEMU_FIRMWARE_DIR ?? resolve(dirname(qemu), "../share/qemu");
const display = Number(process.env.ORVLET_TEST_QEMU_VNC_DISPLAY ?? 47);
// A disposable 8-character VNC password for this run's guest only (VNC uses at most 8 bytes).
const password = randomBytes(6).toString("base64url").slice(0, 8);
const wrongPassword = `${password.slice(0, 7)}${password.endsWith("x") ? "y" : "x"}`;

const model = await startFakeModel([{ text: ["VNC fixture task ready."] }]);
const fixture = await createAcpHome(model.port);
const directory = process.env.ORVLET_TEST_OUT_DIR ?? join(fixture.home, "evidence");
await mkdir(directory, { recursive: true });
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    computerUseEnabled: false,
    browserUseChromeEnabled: false,
    companionPetEnabled: false,
    voiceInputEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);

const report = {
  directory,
  scope:
    "Source Electron Device screen pane of a task → IPlatformService → Main RFB client → QEMU's VNC server (VNC Authentication, loopback) in front of a disk-less x86_64 UEFI guest; QEMU screendump, input trace, client trace and guest serial console as referees",
  home: fixture.home,
  build: {
    meta: JSON.parse(await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8")),
    renderer: await directoryDigest(join(desktopAppPath, "out/renderer")),
    main: await directoryDigest(join(desktopAppPath, "out/main")),
  },
  qemu: { executable: qemu, firmwareDir },
  checks: [],
  errors: [],
  passed: false,
};
let guest, app, page;
let shot, traceSince, tabIdSuffix, viewerTab, viewer, canvasOf, regionState, short, regionOf, activeIn, canvasInsideGroup;
let addDeviceScreenList, addBackgroundTasks, connectFromList, enterPassword, waitLive, compareWithGuest, clientPoint;
const save = () => writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
const check = async (name, detail) => {
  report.checks.push(detail === undefined ? { name } : { name, ...detail });
  console.log(`[vnc-real-app] ✔ ${name}`);
  await save();
};

const LOCAL = "127.0.0.1";
const NAMED = "localhost";
const IPV6 = "[::1]";
try {
  // ── The guest: paused before its firmware runs, absolute tablet for traced positions ──
  guest = await startQemuVncGuest({ qemu, firmwareDir, directory, display, password, listen: "localhost" });
  report.qemu.pid = guest.pid;
  report.qemu.args = guest.args;
  report.qemu.version = execFileSync(qemu, ["--version"], { encoding: "utf8" }).split("\n")[0];
  report.qemu.mice = await guest.useTablet();
  report.qemu.listeners = execFileSync("lsof", ["-nP", `-iTCP:${guest.port}`, "-sTCP:LISTEN"], { encoding: "utf8" })
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => line.replace(/\s+/gu, " ").split(" ").slice(-2).join(" "));
  assert.equal(await guest.status(), "prelaunch");
  await check(`QEMU ${report.qemu.version.replace(/^QEMU emulator version /u, "")} VNC server on ${report.qemu.listeners.join(", ")} with VNC Authentication; guest paused before firmware`);

  // ── The app on a disposable profile ──
  ({ app, page } = await launchDesktop(fixture, "Orvlet VNC framebuffer"));
  page.on("pageerror", (error) => report.errors.push(error.message));
  ({ shot, traceSince, tabIdSuffix, viewerTab, viewer, canvasOf, regionState, short, regionOf, activeIn, canvasInsideGroup, addDeviceScreenList, addBackgroundTasks, connectFromList, enterPassword, waitLive, compareWithGuest, clientPoint } =
    createVncPaneDriver({ page, guest, report, directory }));
  const expectedProfile = join(fixture.home, "electron-profile");
  const userData = await app.evaluate(({ app: electronApp }) => electronApp.getPath("userData"));
  assert.equal(userData, expectedProfile, "Electron userData is the disposable profile");
  const processes = electronProcesses(app.process().pid);
  const withDir = processes.filter((entry) => entry.userDataDir);
  assert.ok(withDir.length > 0, "Electron child processes carry --user-data-dir");
  assert.ok(withDir.every((entry) => entry.userDataDir === expectedProfile), `every --user-data-dir is the disposable profile: ${JSON.stringify(withDir)}`);
  report.electron = { pid: app.process().pid, userData, processes: processes.length, userDataDirs: [...new Set(withDir.map((entry) => entry.userDataDir))] };
  await check("The running Electron app and all its child processes use the disposable --user-data-dir", report.electron);

  const composer = page.getByTestId("v4-composer-input");
  await composer.fill("Open a VNC guest.");
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  await page.getByText("VNC fixture task ready.", { exact: true }).waitFor({ timeout: 45_000 });
  const toggle = page.getByTestId("side-pane-toggle").filter({ visible: true }).first();
  await toggle.waitFor();
  if ((await toggle.getAttribute("aria-label"))?.toLowerCase().includes("expand")) await toggle.click();
  const trigger = page.locator("[data-side-pane-add-tab-trigger]").filter({ visible: true }).first();
  if (!(await trigger.isVisible().catch(() => false))) {
    await page.locator('[data-side-pane-open-tab-item="find-in-files"]').first().click();
    await trigger.waitFor({ timeout: 20_000 });
  }

  // ── 1. Connect from the device list: password prompt, wrong then right password, first frame ──
  await addDeviceScreenList();
  const firstTarget = `${LOCAL}:${guest.port}`;
  let traceOffset = await guest.traceSize();
  await connectFromList(LOCAL);
  await viewer(firstTarget).waitFor({ timeout: 20_000 });
  await viewer(firstTarget).getByText("This server asks for a VNC password.").waitFor({ timeout: 20_000 });
  let state = await regionState();
  assert.equal(regionOf(state, ":list"), null, "the device list tab was replaced");
  assert.ok(Object.values(state.groups).some((group) => group.active?.endsWith(tabIdSuffix(firstTarget))), "the new viewer tab is selected");
  await enterPassword(firstTarget, wrongPassword);
  await viewer(firstTarget).getByText("The password was not accepted. Try again.").waitFor({ timeout: 20_000 });
  await enterPassword(firstTarget, password);
  await waitLive(firstTarget, "640×480");
  const authTrace = await traceSince(traceOffset);
  assert.ok(/vnc_auth_fail/u.test(authTrace), "QEMU traced the failed VNC Authentication");
  assert.ok(/vnc_auth_pass .*method=2/u.test(authTrace), "QEMU traced a passed VNC Authentication (type 2)");
  await check("Connect opened a selected viewer tab in place of the list; the server's password prompt, a refused wrong password and the accepted right one (QEMU traced vnc_auth_fail then vnc_auth_pass method=2)", { state: short(state) });
  const paused = await compareWithGuest(firstTarget, "paused-640x480");
  await shot("01-connected-paused-guest");
  await check("Desktop drawn: the 640×480 canvas equals QEMU's screendump of the paused guest pixel for pixel", paused);

  // ── 2. The guest boots: DesktopSize to 1280×800 on the live viewer, then the UEFI shell ──
  await guest.resume();
  await waitFor(async () => atShellPrompt(await guest.serialText()), "the UEFI shell prompt on the guest console", 90_000);
  await waitLive(firstTarget, "1280×800");
  await delay(1_000);
  const booted = await compareWithGuest(firstTarget, "booted-1280x800");
  await shot("02-booted-uefi-shell");
  await check("DesktopSize from the real server: the viewer resized to 1280×800 while live and its canvas equals QEMU's screendump of the UEFI shell", booted);

  // ── 3. Two-region layout: the saved device-screen region (lower) differs from the list's region (upper) ──
  await addDeviceScreenList();
  await viewerTab(firstTarget).click({ button: "right" });
  await page.getByTestId("side-pane-move-tab").click();
  await waitFor(async () => regionOf(await regionState(), tabIdSuffix(firstTarget)) === "lower", "the first viewer moved to the lower region");
  await page.locator('[data-side-pane-group-bar="upper"] [data-side-pane-tab-id$=":list"]').click();
  await page.getByTestId("vnc-connect-form").filter({ visible: true }).waitFor();
  const beforeLegacy = await regionState();
  assert.ok(beforeLegacy.layout?.lowerKinds?.includes("device-screen"), "the saved region of new device-screen tabs is lower");
  assert.equal(regionOf(beforeLegacy, ":list"), "upper", "the device list is in the upper region");
  assert.equal(activeIn(beforeLegacy, "upper")?.endsWith(":list"), true, "the list is selected above");
  const secondTarget = `${NAMED}:${guest.port}`;
  await connectFromList(NAMED);
  await viewer(secondTarget).waitFor({ timeout: 20_000 });
  const afterLegacy = await waitFor(async () => {
    const current = await regionState();
    return regionOf(current, tabIdSuffix(secondTarget)) ? current : false;
  }, "the second viewer tab", 20_000);
  report.legacyRegions = { before: short(beforeLegacy), after: short(afterLegacy) };
  assert.equal(regionOf(afterLegacy, tabIdSuffix(secondTarget)), "upper", "the new viewer replaced the list in the upper region");
  assert.ok(activeIn(afterLegacy, "upper")?.endsWith(tabIdSuffix(secondTarget)), "the new viewer is selected in the upper region");
  assert.ok(activeIn(afterLegacy, "lower")?.endsWith(tabIdSuffix(firstTarget)), "the lower region still shows the first viewer");
  assert.equal(regionOf(afterLegacy, ":list"), null, "the list tab is gone");
  assert.deepEqual(afterLegacy.layout?.lowerKinds, beforeLegacy.layout?.lowerKinds, "the saved per-kind region is unchanged");
  await enterPassword(secondTarget, password);
  await waitLive(secondTarget, "1280×800");
  await canvasInsideGroup(secondTarget, "upper");
  await canvasInsideGroup(firstTarget, "lower");
  await check("Two-region split, saved device-screen region = lower, list in upper: Connect put the viewer in the list's upper region and selected it; the lower region kept its viewer; the saved region is unchanged", report.legacyRegions);
  const second = await compareWithGuest(secondTarget, "second-viewer");
  await shot("03-two-region-split");
  await check("The second viewer's canvas equals QEMU's screendump", second);

  // ── 4. Control: a click at a framebuffer position and typed keys reach the guest ──
  const clickAt = { x: 400, y: 300 };
  const point = await clientPoint(secondTarget, clickAt);
  traceOffset = await guest.traceSize();
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.up();
  const clickTrace = await waitFor(async () => {
    const text = await traceSince(traceOffset);
    return /button left, down 0/u.test(text) ? text : false;
  }, "QEMU traced the click", 10_000);
  const lines = clickTrace.split("\n");
  const press = lines.findIndex((line) => /input_event_btn .*button left, down 1/u.test(line));
  assert.ok(press >= 0, "QEMU traced the left button press");
  const axis = (name) => {
    const line = lines.slice(press).find((candidate) => new RegExp(`input_event_abs .*axis ${name}, value`, "u").test(candidate));
    const raw = /value (0x[0-9a-f]+|-?\d+)/u.exec(line ?? "")?.[1];
    return raw === undefined ? null : Number(raw);
  };
  const absX = axis("x");
  const absY = axis("y");
  assert.ok(absX !== null && absY !== null, "QEMU traced absolute pointer axes with the press");
  // QEMU scales a VNC pointer position p on a w-pixel axis to floor(p * 0x7fff / w).
  const received = { x: Math.round((absX * 1280) / 0x7fff), y: Math.round((absY * 800) / 0x7fff) };
  assert.ok(Math.abs(received.x - clickAt.x) <= 1 && Math.abs(received.y - clickAt.y) <= 1, `the click arrived at ${JSON.stringify(received)}`);
  assert.ok(lines.some((line) => /button left, down 0/u.test(line)), "QEMU traced the release");
  report.click = { framebufferPoint: clickAt, clientPoint: point, qemuAbsolute: { x: absX, y: absY }, receivedAt: received, trace: lines.filter((line) => /input_event_(btn|abs)/u.test(line)).slice(0, 12) };
  await check(`A click on the canvas reached QEMU as a left press and release at framebuffer ${received.x},${received.y} (aimed at ${clickAt.x},${clickAt.y})`, report.click);

  const serialBefore = await guest.serialText();
  const bannersBefore = countMatches(serialBefore, /UEFI Interactive Shell v2\.2/gu);
  traceOffset = await guest.traceSize();
  await page.keyboard.type("ver", { delay: 80 });
  await page.keyboard.press("Enter");
  const serialAfter = await waitFor(async () => {
    const text = await guest.serialText();
    return countMatches(text, /UEFI Interactive Shell v2\.2/gu) > bannersBefore && /Shell> ver\n/u.test(text) ? text : false;
  }, "the guest shell ran the typed command", 30_000);
  const keyTrace = await traceSince(traceOffset);
  const keys = [...keyTrace.matchAll(/input_event_key_qcode con \d+, key qcode (\w+), down (\d)/gu)].map((match) => `${match[1]}${match[2] === "1" ? "↓" : "↑"}`);
  for (const key of ["v", "e", "r", "ret"]) {
    assert.ok(keys.includes(`${key}↓`) && keys.includes(`${key}↑`), `QEMU traced ${key} down and up`);
  }
  report.keys = { traced: keys, guestConsoleTail: serialAfter.trimEnd().split("\n").slice(-6) };
  const typed = await compareWithGuest(secondTarget, "after-ver");
  await shot("04-typed-ver");
  await check("Typed keys reached the guest: QEMU traced v, e, r, Return down/up and the UEFI shell ran `ver` (guest console)", report.keys);
  await check("After typing, the canvas equals QEMU's screendump of the shell output", typed);
  const lowerToo = await compareWithGuest(firstTarget, "first-viewer-after-ver");
  await check("The first viewer (lower region, same guest, separate shared connection) equals the same screendump", lowerToo);

  // ── 4b. The guest reboots while both viewers are live (QEMU keeps its 1280×800 surface) ──
  const bannersBeforeReset = countMatches(await guest.serialText(), /UEFI Interactive Shell v2\.2/gu);
  await guest.qmp("system_reset");
  await waitFor(async () => {
    const text = await guest.serialText();
    return countMatches(text, /UEFI Interactive Shell v2\.2/gu) > bannersBeforeReset && atShellPrompt(text);
  }, "the rebooted guest's shell prompt", 90_000);
  await waitLive(secondTarget, "1280×800");
  await waitLive(firstTarget, "1280×800");
  await delay(1_000);
  const rebootedUpper = await compareWithGuest(secondTarget, "rebooted-second-viewer");
  const rebootedLower = await compareWithGuest(firstTarget, "rebooted-first-viewer");
  report.reboot = { secondViewer: rebootedUpper, firstViewer: rebootedLower };
  await check("A guest reset while both viewers were live: both canvases equal QEMU's screendump of the rebooted UEFI shell", report.reboot);

  // ── 5. Disconnect ──
  traceOffset = await guest.traceSize();
  await viewer(firstTarget).getByRole("button", { name: "Disconnect", exact: true }).click();
  await viewer(firstTarget).getByRole("alert").waitFor({ timeout: 10_000 });
  await viewer(firstTarget).getByRole("button", { name: "Reconnect", exact: true }).waitFor();
  const closedText = await viewer(firstTarget).getByRole("alert").innerText();
  await waitFor(async () => /vnc_client_disconnect_finish/u.test(await traceSince(traceOffset)), "QEMU traced the client disconnect", 10_000);
  assert.equal(await canvasOf(firstTarget).count(), 0, "the disconnected viewer no longer shows a live canvas");
  await check(`Disconnect closed the first session: the viewer says "${closedText}" with Reconnect, and QEMU traced vnc_client_disconnect_finish`);

  // ── 6. Explicit split with a third group: the list sits in the third group ──
  await clickSidePaneSplit(page, "right");
  await waitFor(async () => Boolean((await regionState()).groups.third), "a third group", 10_000);
  const splitState = await regionState();
  assert.equal(splitState.groups.third.focused, true, "the new third group is the focused destination");
  await addBackgroundTasks();
  await waitFor(async () => (await regionState()).groups.third?.tabs.some((id) => id.startsWith("background-tasks")), "Background tasks in the third group", 10_000);
  await addDeviceScreenList();
  await waitFor(async () => regionOf(await regionState(), ":list") === "third", "the device list in the third group", 10_000);
  const beforeGroups = await regionState();
  const thirdTarget = `${IPV6}:${guest.port}`;
  await connectFromList(IPV6);
  await viewer(thirdTarget).waitFor({ timeout: 20_000 });
  const afterGroups = await waitFor(async () => {
    const current = await regionState();
    return regionOf(current, tabIdSuffix(thirdTarget)) ? current : false;
  }, "the third viewer tab", 20_000);
  report.groupRegions = { before: short(beforeGroups), after: short(afterGroups) };
  await save();
  await shot("05-three-groups-after-connect");
  assert.equal(regionOf(afterGroups, tabIdSuffix(thirdTarget)), "third", "the new viewer replaced the list in the third group");
  assert.ok(activeIn(afterGroups, "third")?.endsWith(tabIdSuffix(thirdTarget)), "the new viewer is selected in the third group");
  assert.equal(activeIn(afterGroups, "upper"), activeIn(beforeGroups, "upper"), "the upper group keeps its selected tab");
  assert.equal(activeIn(afterGroups, "lower"), activeIn(beforeGroups, "lower"), "the lower group keeps its selected tab");
  assert.equal(regionOf(afterGroups, ":list"), null, "the list tab is gone");
  assert.deepEqual(afterGroups.layout?.lowerKinds, beforeGroups.layout?.lowerKinds, "the saved per-kind region is unchanged");
  await enterPassword(thirdTarget, password);
  await waitLive(thirdTarget, "1280×800");
  await canvasInsideGroup(thirdTarget, "third");
  await check("Three-group explicit split, list in the third group: Connect put the viewer in the third group and selected it; the other groups kept their selected tabs; the saved region is unchanged", report.groupRegions);
  const third = await compareWithGuest(thirdTarget, "third-group-viewer");
  await shot("06-three-groups-live");
  await check("The third-group viewer's canvas (IPv6 loopback connection) equals QEMU's screendump", third);

  // ── 7. Disconnect the remaining sessions; every connection QEMU saw has closed ──
  for (const target of [secondTarget, thirdTarget]) {
    await viewer(target).getByRole("button", { name: "Disconnect", exact: true }).click();
    await viewer(target).getByRole("button", { name: "Reconnect", exact: true }).waitFor({ timeout: 10_000 });
  }
  const finalTrace = await guest.traceText();
  const connects = countMatches(finalTrace, /vnc_client_connect /gu);
  const disconnects = countMatches(finalTrace, /vnc_client_disconnect_finish /gu);
  await waitFor(async () => countMatches(await guest.traceText(), /vnc_client_disconnect_finish /gu) === connects, "every QEMU client disconnected", 10_000);
  report.connections = { connects, disconnectsAtCheck: countMatches(await guest.traceText(), /vnc_client_disconnect_finish /gu), disconnectsBeforeWait: disconnects };
  await shot("07-all-disconnected");
  await check(`Disconnect closed the other two sessions; QEMU traced ${connects} client connects (wrong-password attempt included) and as many disconnects`, report.connections);

  assert.deepEqual(report.errors, [], "no page errors");
  assert.equal(await quitDesktop(app), 0);
  app = undefined;
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  if (page && !page.isClosed()) {
    report.failureRegions = regionState ? await regionState().then(short).catch(() => null) : null;
    await page.screenshot({ path: join(directory, "failure.png"), timeout: 5_000 }).catch(() => {});
    await writeFile(join(directory, "failure-ui.txt"), await page.locator("body").innerText({ timeout: 3_000 }).catch(() => ""));
  }
} finally {
  if (app) {
    await quitDesktop(app).catch(() => {
      try {
        process.kill(-app.process().pid, "SIGKILL");
      } catch {
        app.process().kill("SIGKILL");
      }
    });
  }
  if (guest) {
    report.qemu.serialTail = (await guest.serialText()).trimEnd().split("\n").slice(-8);
    report.qemu.exit = await guest.stop();
  }
  await model.close().catch(() => {});
  await save();
  console.log(JSON.stringify({ passed: report.passed, directory, checks: report.checks.length, failure: report.failure?.split("\n")[0] }));
  if (!process.env.ORVLET_TEST_OUT_DIR) await fixture.cleanup().catch(() => {});
}
if (!report.passed) process.exitCode = 1;
