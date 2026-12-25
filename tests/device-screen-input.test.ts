// Device screen pane input (specs/device-tools.md "Device screen pane"): point mapping, the
// tap/swipe decision, validation, and Main's input handler with a fake adb. Run:
//   pnpm exec tsx --test tests/device-screen-input.test.ts
// With ORVLET_TEST_REAL_EMULATOR=<avd name> it also boots that AVD read-only and headless, drives it
// through Main's module, checks each input's effect on the device (focused window and UI Automator
// tree, not only a changed image) and shuts it down (no network: DNS goes to 127.0.0.1 and airplane
// mode is on).
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  androidScreenInputShellArgs,
  classifyDeviceScreenGesture,
  mapDeviceScreenPoint,
  type MobileDeviceScreenInput,
  validateMobileDeviceScreenInput,
} from "../packages/shared/src/mobile-devices.ts";
import { createMobileDeviceScreens } from "../packages/desktop/src/main/mobileDevices/mobileDeviceScreens.ts";

test("pointer positions map through a letterboxed image to device pixels", () => {
  // A 1080x2400 screen drawn into a 400x400 box: scale 1/6, drawn 180 wide, 110 px bars left and right.
  const natural = { width: 1080, height: 2400 };
  const box = { width: 400, height: 400 };
  assert.deepEqual(mapDeviceScreenPoint({ x: 110, y: 0 }, box, natural), { x: 0, y: 0 });
  assert.deepEqual(mapDeviceScreenPoint({ x: 200, y: 200 }, box, natural), { x: 540, y: 1200 });
  assert.deepEqual(mapDeviceScreenPoint({ x: 290, y: 400 }, box, natural), { x: 1079, y: 2399 }, "the far edge stays inside");
  assert.equal(mapDeviceScreenPoint({ x: 50, y: 200 }, box, natural), null, "the letterbox bar is not the screen");
  assert.equal(mapDeviceScreenPoint({ x: 300, y: 200 }, box, natural), null);
  assert.equal(mapDeviceScreenPoint({ x: 10, y: 10 }, { width: 0, height: 0 }, natural), null);
  // A landscape image in a tall box: bars above and below.
  assert.deepEqual(mapDeviceScreenPoint({ x: 100, y: 150 }, { width: 200, height: 300 }, { width: 400, height: 200 }), { x: 200, y: 100 });
  assert.equal(mapDeviceScreenPoint({ x: 100, y: 10 }, { width: 200, height: 300 }, { width: 400, height: 200 }), null);

  assert.equal(classifyDeviceScreenGesture({ clientX: 10, clientY: 10 }, { clientX: 14, clientY: 15 }), "tap");
  assert.equal(classifyDeviceScreenGesture({ clientX: 10, clientY: 10 }, { clientX: 10, clientY: 30 }), "swipe");
});

test("input requests are validated before anything runs", () => {
  const ok = (value: unknown) => validateMobileDeviceScreenInput(value);
  const tap = ok({ platform: "android", deviceId: "emulator-5554", input: { kind: "tap", x: 10, y: 20 } });
  assert.ok(tap.ok);
  assert.deepEqual(tap.ok && androidScreenInputShellArgs(tap.request.input), ["input", "tap", "10", "20"]);
  const swipe = ok({ platform: "android", deviceId: "emulator-5554", input: { kind: "swipe", x: 1, y: 2, toX: 3, toY: 4, durationMs: 20_000 } });
  assert.deepEqual(swipe.ok && androidScreenInputShellArgs(swipe.request.input), ["input", "swipe", "1", "2", "3", "4", "3000"], "duration is clamped");
  const key = ok({ platform: "android", deviceId: "emulator-5554", input: { kind: "key", key: "home" } });
  assert.deepEqual(key.ok && androidScreenInputShellArgs(key.request.input), ["input", "keyevent", "KEYCODE_HOME"]);

  const refused = (value: unknown, code = "invalid_request") => {
    const result = ok(value);
    assert.equal(result.ok, false, JSON.stringify(value));
    assert.equal(!result.ok && result.code, code, JSON.stringify(value));
  };
  // iOS input needs the window's active stream id and frame sequence (tests/ios-simulator-screen-stream.test.ts).
  refused({ platform: "ios", deviceId: "8C1A7F3E-0000-4000-8000-000000000001", input: { kind: "tap", x: 1, y: 1 } }, "invalid_request");
  refused({ platform: "android", deviceId: "R58M123ABC", input: { kind: "tap", x: 1, y: 1 } }, "invalid_request");
  refused({ platform: "android", deviceId: "emulator-5554; reboot", input: { kind: "tap", x: 1, y: 1 } });
  refused({ platform: "android", deviceId: "emulator-5554", input: { kind: "tap", x: 1.5, y: 1 } });
  refused({ platform: "android", deviceId: "emulator-5554", input: { kind: "tap", x: -1, y: 1 } });
  refused({ platform: "android", deviceId: "emulator-5554", input: { kind: "tap", x: 10_001, y: 1 } });
  refused({ platform: "android", deviceId: "emulator-5554", input: { kind: "tap", x: "1; reboot", y: 1 } });
  refused({ platform: "android", deviceId: "emulator-5554", input: { kind: "key", key: "power" } }, "invalid_request");
  refused({ platform: "android", deviceId: "emulator-5554", input: { kind: "text", text: "hi" } });
  refused({ platform: "android", deviceId: "emulator-5554" });
  refused(null);
});

async function listen(): Promise<{ server: Server; port: number }> {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { server, port: address.port };
}

test("Main runs one adb input command per request, in order, and never starts an adb server", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-device-input-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "adb.log");
  const adb = join(dir, "adb");
  // Records each argument vector; "slow" taps take a moment so ordering is observable.
  await writeFile(
    adb,
    `#!/usr/bin/env node\nconst fs=require("node:fs");const a=process.argv.slice(2);\nif(a.includes("999")){setTimeout(()=>{fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+"\\n");},150);}\nelse fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+"\\n");\nif(a.includes("777")){process.stderr.write("error: device offline");process.exit(1);}\n`,
  );
  await chmod(adb, 0o755);
  const { server, port } = await listen();
  t.after(() => server.close());
  const screens = createMobileDeviceScreens({ detect: async () => ({ adb, adbPort: port }) });

  const results = await Promise.all([
    screens.sendInput({ platform: "android", deviceId: "emulator-5554", input: { kind: "tap", x: 999, y: 1 } }),
    screens.sendInput({ platform: "android", deviceId: "emulator-5554", input: { kind: "key", key: "back" } }),
  ]);
  assert.deepEqual(results, [{ ok: true }, { ok: true }]);
  const lines = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
  if (process.platform === "darwin") {
    assert.deepEqual(lines[0], ["-P", String(port), "-s", "emulator-5554", "shell", "input", "tap", "999", "1"]);
    assert.deepEqual(lines[1], ["-P", String(port), "-s", "emulator-5554", "shell", "input", "keyevent", "KEYCODE_BACK"], "the second input waited for the first");
  }
  const failed = await screens.sendInput({ platform: "android", deviceId: "emulator-5554", input: { kind: "tap", x: 777, y: 1 } });
  assert.equal(!failed.ok && failed.code, "input_failed");
  assert.match(!failed.ok ? failed.message : "", /device offline/u);

  const ios = await screens.sendInput({ platform: "ios", deviceId: "8C1A7F3E-0000-4000-8000-000000000001", input: { kind: "tap", x: 1, y: 1 } });
  assert.equal(!ios.ok && ios.code, "invalid_request", "iOS input without an active stream is refused");
  const bad = await screens.sendInput({ platform: "android", deviceId: "emulator-5554", input: { kind: "tap", x: 1e9, y: 1 } });
  assert.equal(!bad.ok && bad.code, "invalid_request");

  // Without a running adb server nothing runs and nothing is started.
  server.close();
  const before = (await readFile(log, "utf8")).length;
  const noServer = await createMobileDeviceScreens({ detect: async () => ({ adb, adbPort: port }) }).sendInput({
    platform: "android",
    deviceId: "emulator-5554",
    input: { kind: "tap", x: 1, y: 1 },
  });
  assert.equal(!noServer.ok && noServer.code, "adb_server_not_running");
  assert.equal((await readFile(log, "utf8")).length, before);
});

// ── Real emulator (opt-in) ──

const REAL_AVD = process.env.ORVLET_TEST_REAL_EMULATOR;

test("real emulator: Home, swipe, tap, Back and Recent apps change the device through Main's module", { skip: !REAL_AVD, timeout: 480_000 }, async (t) => {
  const { launcherPackage, nodeCenter, startAndroidEmulator } = await import("./fixtures/android-emulator-session.mjs");
  const device = await startAndroidEmulator({ avd: REAL_AVD!, port: 5580 });
  t.after(() => device.stop());
  const serial = device.serial;
  const launcher = launcherPackage(device.uiNodes());
  assert.ok(launcher, "the launcher package is known");

  const screens = createMobileDeviceScreens();
  const list = await screens.list();
  assert.ok(list.devices.some((entry) => entry.platform === "android" && entry.id === serial && entry.available), JSON.stringify(list));
  const send = (input: MobileDeviceScreenInput) => screens.sendInput({ platform: "android", deviceId: serial, input });

  assert.deepEqual(await send({ kind: "key", key: "home" }), { ok: true });
  await device.waitFor(() => device.focusedPackage() === launcher && device.uiNodes().some((node) => node.id.endsWith(":id/workspace")), "Home shows the launcher");
  const home = await screens.capture({ platform: "android", deviceId: serial });
  assert.ok(home.ok, JSON.stringify(home).slice(0, 300));

  // A swipe up over the home screen's empty middle opens the app drawer.
  const { width, height } = device.size();
  assert.deepEqual(
    await send({ kind: "swipe", x: Math.round(width / 2), y: Math.round(height * 0.55), toX: Math.round(width / 2), toY: Math.round(height * 0.15), durationMs: 400 }),
    { ok: true },
  );
  const drawer = await device.waitFor(() => {
    const nodes = device.uiNodes();
    return nodes.some((node) => node.id.endsWith(":id/apps_list_view")) ? nodes : null;
  }, "the swipe opened the app drawer");
  const drawerCapture = await screens.capture({ platform: "android", deviceId: serial });
  assert.ok(drawerCapture.ok);
  assert.notEqual(drawerCapture.ok && drawerCapture.data, home.ok && home.data, "the captured screen changed after the swipe");

  // A tap on an app icon in the drawer opens that app.
  const icons = drawer.filter((node) => node.id.endsWith(":id/icon") && node.desc && node.bounds);
  const icon = icons.find((node) => node.desc === "Clock") ?? icons[0];
  assert.ok(icon, "the drawer lists apps");
  assert.deepEqual(await send({ kind: "tap", ...nodeCenter(icon) }), { ok: true });
  const opened = await device.waitFor(() => {
    const focused = device.focusedPackage();
    return focused && focused !== launcher ? focused : null;
  }, `the tap opened ${icon.desc}`);

  assert.deepEqual(await send({ kind: "key", key: "back" }), { ok: true });
  await device.waitFor(() => device.focusedPackage() === launcher, "Back left the app");
  assert.deepEqual(await send({ kind: "key", key: "app_switch" }), { ok: true });
  await device.waitFor(() => device.uiNodes().some((node) => node.id.endsWith(":id/overview_panel")), "Recent apps shows the overview");

  const record = { avd: REAL_AVD, serial, size: `${width}x${height}`, launcher, tapped: icon.desc, opened };
  console.log(`[real-emulator] ${JSON.stringify(record)}`);
  const out = process.env.ORVLET_TEST_REAL_EMULATOR_OUT;
  if (out && home.ok && drawerCapture.ok) {
    await writeFile(join(out, "emulator-home.png"), Buffer.from(home.data, "base64"));
    await writeFile(join(out, "emulator-after-swipe.png"), Buffer.from(drawerCapture.data, "base64"));
  }
});
