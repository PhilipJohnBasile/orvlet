// Run with: pnpm exec tsx --test tests/ble-buddy.test.ts
// specs/ble-hardware-buddy.md: the Main controller of the hardware buddy with a scripted helper
// process, and the Swift protocol tests (compiled and run; CoreBluetooth is not used).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createBleBuddy,
  type BuddyButtonAction,
  type BuddyProcess,
} from "../packages/desktop/src/main/desktopBleBuddy.ts";
import { describeBleBuddyState } from "../packages/shared/src/ble-buddy.ts";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEVICE = "0B2C4D6E-8F10-4A12-B314-516171819202";

function scripted() {
  const written: Array<Record<string, unknown>> = [];
  let lineListener: (line: string) => void = () => {};
  let exitListener: (code: number | null) => void = () => {};
  let spawned = 0;
  let killed = 0;
  const process: BuddyProcess = {
    write: (line) => written.push(JSON.parse(line) as Record<string, unknown>),
    onLine: (listener) => (lineListener = listener),
    onExit: (listener) => (exitListener = listener),
    kill: () => (killed += 1),
  };
  return {
    written,
    emit: (event: Record<string, unknown>) => lineListener(JSON.stringify(event)),
    exit: () => exitListener(0),
    spawn: () => {
      spawned += 1;
      return process;
    },
    counts: () => ({ spawned, killed }),
  };
}

function controller(helper: string | null = "/r/orvlet-ble-buddy") {
  const proc = scripted();
  const buttons: BuddyButtonAction[] = [];
  const chosen: string[] = [];
  const buddy = createBleBuddy({
    helperPath: () => helper,
    spawn: proc.spawn,
    onButton: (action) => buttons.push(action),
    onDeviceChosen: (id) => chosen.push(id),
  });
  return { buddy, proc, buttons, chosen };
}

const summary = {
  mood: "waiting" as const,
  running: 1,
  needsYou: 1,
  failed: 0,
  focus: { taskId: "t", workspacePath: "/p", title: "Deploy", status: "needs-you" as const },
};

test("nothing starts while off; scan starts the helper and lists devices", () => {
  const { buddy, proc } = controller();
  buddy.applySettings({ enabled: false });
  buddy.scan();
  assert.equal(proc.counts().spawned, 0, "off: no helper, no Bluetooth prompt");
  buddy.applySettings({ enabled: true });
  assert.equal(proc.counts().spawned, 0, "on without a saved device: still nothing until Scan");
  assert.equal(buddy.scan().scanning, true);
  assert.equal(proc.counts().spawned, 1);
  assert.deepEqual(proc.written.at(-1), { cmd: "scan", seconds: 10 });
  proc.emit({ event: "state", bluetooth: "poweredOn" });
  proc.emit({ event: "device", id: DEVICE, name: "ESP32 Buddy", rssi: -52 });
  proc.emit({ event: "device", id: DEVICE, name: "ESP32 Buddy", rssi: -48 });
  proc.emit({ event: "scan-done" });
  const state = buddy.state();
  assert.equal(state.scanning, false);
  assert.deepEqual(state.devices, [{ id: DEVICE, name: "ESP32 Buddy", rssi: -48 }]);
  assert.equal(describeBleBuddyState(state), "Choose a device to connect.");
});

test("connect saves the device, status is sent on connect and on change, buttons only while connected", () => {
  const { buddy, proc, buttons, chosen } = controller();
  buddy.applySettings({ enabled: true });
  buddy.scan();
  buddy.connect("11111111-1111-4111-8111-111111111111");
  assert.deepEqual(chosen, [], "a device that was not found is not connected");
  proc.emit({ event: "device", id: DEVICE, name: "Buddy", rssi: -40 });
  buddy.pushSummary(summary);
  assert.equal(
    proc.written.filter((line) => line["cmd"] === "status").length,
    0,
    "no status before connecting",
  );
  proc.emit({ event: "button", action: "open" });
  assert.deepEqual(buttons, [], "buttons are ignored without a connection");
  buddy.connect(DEVICE);
  assert.deepEqual(chosen, [DEVICE]);
  assert.deepEqual(proc.written.at(-1), { cmd: "connect", id: DEVICE });
  proc.emit({ event: "connected", id: DEVICE, name: "Buddy" });
  assert.deepEqual(proc.written.at(-1), {
    cmd: "status",
    mood: "waiting",
    running: 1,
    needsYou: 1,
    title: "Deploy",
  });
  buddy.pushSummary({ ...summary, mood: "idle", needsYou: 0, running: 0, focus: undefined });
  assert.deepEqual(proc.written.at(-1), {
    cmd: "status",
    mood: "idle",
    running: 0,
    needsYou: 0,
    title: "",
  });
  proc.emit({ event: "button", action: "approve" });
  proc.emit({ event: "button", action: "deny" });
  proc.emit({ event: "button", action: "reboot" });
  proc.emit({ event: "button", action: "show" });
  proc.emit({ event: "button", action: "open" });
  assert.deepEqual(
    buttons,
    ["show", "open"],
    "approve and deny never pass: the device is not authenticated",
  );
  assert.match(describeBleBuddyState(buddy.state()), /Connected to Buddy/u);
  proc.emit({ event: "disconnected", reason: "out of range" });
  assert.equal(buddy.state().connected, null);
});

test("a saved device reconnects when turned on; off stops the helper; refused Bluetooth is explained", () => {
  const { buddy, proc } = controller();
  buddy.applySettings({ enabled: true, deviceId: DEVICE });
  assert.equal(proc.counts().spawned, 1);
  assert.deepEqual(proc.written.at(-1), { cmd: "connect", id: DEVICE });
  buddy.scan();
  assert.equal(buddy.state().scanning, true);
  proc.emit({ event: "state", bluetooth: "unauthorized" });
  assert.match(buddy.state().problem ?? "", /Privacy & Security → Bluetooth/u);
  assert.equal(
    buddy.state().scanning,
    false,
    "a denied scan can be retried after Bluetooth permission changes",
  );
  assert.equal(buddy.state().connected, null);
  buddy.applySettings({ enabled: false, deviceId: DEVICE });
  assert.deepEqual(proc.written.at(-1), { cmd: "quit" });
  assert.equal(proc.counts().killed, 1);
  assert.equal(buddy.state().bluetooth, null);
});

test("without the helper the state says so and nothing starts", () => {
  const { buddy, proc } = controller(null);
  buddy.applySettings({ enabled: true });
  buddy.scan();
  assert.equal(proc.counts().spawned, 0);
  const state = buddy.state();
  assert.equal(state.helperAvailable, false);
  assert.match(describeBleBuddyState(state), /does not include the hardware buddy helper/u);
});

test("settings: off by default; the device id must be a UUID", () => {
  assert.equal(appSettingsSchema.parse({}).bleBuddyEnabled, false);
  assert.equal(appSettingsSchema.parse({ bleBuddyDeviceId: "nope" }).bleBuddyDeviceId, undefined);
  assert.equal(appSettingsSchema.parse({ bleBuddyDeviceId: DEVICE }).bleBuddyDeviceId, DEVICE);
});

test("the helper protocol tests pass (Swift; no Bluetooth)", (t) => {
  if (
    process.platform !== "darwin" ||
    spawnSync("/usr/bin/xcrun", ["-f", "swiftc"], { encoding: "utf8" }).status !== 0
  ) {
    t.skip("no Swift toolchain");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "orvlet-ble-buddy-tests-"));
  try {
    const native = join(repoRoot, "packages", "desktop", "native", "ble-buddy");
    const binary = join(dir, "buddy-tests");
    const build = spawnSync(
      "/usr/bin/xcrun",
      [
        "swiftc",
        "-O",
        "-parse-as-library",
        "-target",
        "arm64-apple-macos14.0",
        join(native, "BuddyProtocol.swift"),
        join(native, "buddy-tests.swift"),
        "-o",
        binary,
      ],
      { encoding: "utf8", timeout: 300_000 },
    );
    assert.equal(build.status, 0, build.stderr);
    const run = spawnSync(binary, [], { encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 0, run.stdout);
    assert.match(run.stdout, /ble-buddy protocol tests passed\./u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
