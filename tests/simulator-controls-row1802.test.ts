// Run with: pnpm exec tsx --test tests/simulator-controls-row1802.test.ts
// specs/ios-simulator-stream.md "Device controls and capture": rules and the Main service with a fake port.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentDrivesSimulator,
  normalizeSimulatorDisplaySettings,
  parseSimulatorMenu,
  shouldShowSimulatorFrame,
  simulatorCaptureDirectory,
  simulatorCaptureFileName,
  simulatorDisplaySize,
  validateSimulatorControlRequest,
} from "../packages/shared/src/simulator-controls.ts";
import { createSimulatorControls, type SimulatorControlPort } from "../packages/desktop/src/main/mobileDevices/simulatorControls.ts";

const A = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const B = "11111111-2222-3333-4444-555555555555";
const LIST = JSON.stringify({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
      { udid: B, name: "iPhone 16", state: "Shutdown", isAvailable: true },
      { udid: A, name: "iPhone 16 Pro", state: "Booted", isAvailable: true },
      { udid: "CCCCCCCC-BBBB-CCCC-DDDD-EEEEEEEEEEEE", name: "Gone", state: "Booted", isAvailable: false },
    ],
    "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [{ udid: "DDDDDDDD-BBBB-CCCC-DDDD-EEEEEEEEEEEE", name: "Watch", state: "Booted" }],
  },
});

function fakePort() {
  const calls: string[] = [];
  const stops: string[] = [];
  let failNext: string | undefined;
  const port: SimulatorControlPort = {
    listDevices: async () => LIST,
    pressButton: async (udid, button) => { calls.push(`button:${udid}:${button}`); if (failNext === "button") throw new Error("no hardware keys"); },
    rotate: async (udid, direction) => { calls.push(`rotate:${udid}:${direction}`); },
    screenshot: async (udid, file) => { calls.push(`shot:${udid}:${file}`); },
    startRecording: async (udid, file) => {
      calls.push(`rec:${udid}:${file}`);
      return { stop: async () => { stops.push(file); } };
    },
  };
  return { port, calls, stops, fail: (what: string) => { failNext = what; } };
}

test("requests are validated: UDID, buttons, absolute folders without traversal", () => {
  assert.equal(validateSimulatorControlRequest({ kind: "button", udid: "nope", button: "home" }).ok, false);
  assert.equal(validateSimulatorControlRequest({ kind: "button", udid: A, button: "power" }).ok, false);
  assert.equal(validateSimulatorControlRequest({ kind: "launch", udid: A }).ok, false);
  assert.equal(validateSimulatorControlRequest(null).ok, false);
  assert.equal(validateSimulatorControlRequest({ kind: "screenshot", udid: A, workspacePath: "rel" }).ok, false);
  assert.equal(validateSimulatorControlRequest({ kind: "screenshot", udid: A, workspacePath: "/w", folder: "/a/../etc" }).ok, false);
  assert.equal(validateSimulatorControlRequest({ kind: "screenshot", udid: A, workspacePath: "/w", folder: "shots" }).ok, false);
  const ok = validateSimulatorControlRequest({ kind: "rotate", udid: A.toLowerCase(), direction: "left" });
  assert.deepEqual(ok.ok && ok.request, { kind: "rotate", udid: A, direction: "left" });
});

test("capture locations and names", () => {
  assert.equal(simulatorCaptureDirectory({ workspacePath: "/w/app" }), "/w/app/.orvlet/simulator-captures");
  assert.equal(simulatorCaptureDirectory({ workspacePath: "/w/app", folder: "/Users/me/Shots" }), "/Users/me/Shots");
  const at = new Date(2026, 9, 29, 14, 3, 9);
  assert.equal(simulatorCaptureFileName("iPhone 16 Pro/../x", at, "screenshot"), "Simulator-iPhone-16-Pro-x-2026-10-29-14-03-09.png");
  assert.equal(simulatorCaptureFileName("", at, "recording"), "Simulator-device-2026-10-29-14-03-09.mov");
});

test("menu shows iOS devices with OS version and boot state, booted first", () => {
  assert.deepEqual(parseSimulatorMenu(LIST), [
    { udid: A, name: "iPhone 16 Pro", osVersion: "iOS 18.2", state: "booted" },
    { udid: B, name: "iPhone 16", osVersion: "iOS 18.2", state: "shutdown" },
  ]);
  assert.deepEqual(parseSimulatorMenu("not json"), []);
});

test("display settings normalize, cap the frame rate and bound the resolution", () => {
  assert.deepEqual(normalizeSimulatorDisplaySettings({ frameRate: 7, resolution: "big" }), { frameRate: 15, resolution: 1280 });
  const slow = normalizeSimulatorDisplaySettings({ frameRate: 5, resolution: 640 });
  assert.equal(shouldShowSimulatorFrame(slow, undefined, 0), true);
  assert.equal(shouldShowSimulatorFrame(slow, 1000, 1100), false);
  assert.equal(shouldShowSimulatorFrame(slow, 1000, 1200), true);
  assert.equal(shouldShowSimulatorFrame({ frameRate: 15, resolution: 1280 }, 1000, 1001), true);
  assert.deepEqual(simulatorDisplaySize(slow, 1280, 640), { width: 640, height: 320 });
  assert.deepEqual(simulatorDisplaySize(slow, 390, 844), { width: 296, height: 640 });
  assert.deepEqual(simulatorDisplaySize(slow, 300, 400), { width: 300, height: 400 });
});

test("the agent badge needs a running IosSimulator call for this device", () => {
  const call = (status: string, input?: unknown) => ({ toolName: "IosSimulator", status, input });
  assert.equal(agentDrivesSimulator([call("running", { action: "tap", device: A })], A.toLowerCase()), true);
  assert.equal(agentDrivesSimulator([call("running", { action: "screenshot" })], A), true);
  assert.equal(agentDrivesSimulator([call("running", { device: B })], A), false);
  assert.equal(agentDrivesSimulator([call("success", { device: A })], A), false);
  assert.equal(agentDrivesSimulator([{ toolName: "Bash", status: "running" }], A), false);
});

test("Main service: screenshot and recording are written to the workspace or the chosen folder", async () => {
  const { port, calls, stops } = fakePort();
  const made: string[] = [];
  const controls = createSimulatorControls({ port, now: () => new Date(2026, 9, 29, 8, 0, 0), ensureDirectory: async (dir) => { made.push(dir); } });
  const shot = await controls.control({ kind: "screenshot", udid: A, workspacePath: "/w/app" });
  assert.deepEqual(shot, { ok: true, path: "/w/app/.orvlet/simulator-captures/Simulator-iPhone-16-Pro-2026-10-29-08-00-00.png" });
  const start = await controls.control({ kind: "record-start", udid: A, workspacePath: "/w/app", folder: "/Users/me/Shots" });
  assert.deepEqual(start, { ok: true, path: "/Users/me/Shots/Simulator-iPhone-16-Pro-2026-10-29-08-00-00.mov" });
  assert.deepEqual(made, ["/w/app/.orvlet/simulator-captures", "/Users/me/Shots"]);
  const again = await controls.control({ kind: "record-start", udid: A, workspacePath: "/w/app" });
  assert.equal(again.ok === false && again.code, "already_recording");
  const stop = await controls.control({ kind: "record-stop", udid: A });
  assert.deepEqual(stop, { ok: true, path: "/Users/me/Shots/Simulator-iPhone-16-Pro-2026-10-29-08-00-00.mov" });
  assert.deepEqual(stops, ["/Users/me/Shots/Simulator-iPhone-16-Pro-2026-10-29-08-00-00.mov"]);
  const none = await controls.control({ kind: "record-stop", udid: A });
  assert.equal(none.ok === false && none.code, "not_recording");
  assert.equal(calls.length, 2);
});

test("Main service: buttons and rotation reach the port; refusals and bad input are results; dispose finishes recordings", async () => {
  const { port, calls, stops, fail } = fakePort();
  const controls = createSimulatorControls({ port, ensureDirectory: async () => undefined });
  assert.deepEqual(await controls.control({ kind: "button", udid: A, button: "home" }), { ok: true });
  assert.deepEqual(await controls.control({ kind: "rotate", udid: A, direction: "right" }), { ok: true });
  fail("button");
  const refused = await controls.control({ kind: "button", udid: A, button: "lock" });
  assert.deepEqual(refused, { ok: false, code: "button_failed", message: "no hardware keys" });
  const bad = await controls.control({ kind: "button", udid: "x", button: "home" });
  assert.equal(bad.ok === false && bad.code, "invalid_request");
  assert.deepEqual(calls.slice(0, 2), [`button:${A}:home`, `rotate:${A}:right`]);
  await controls.control({ kind: "record-start", udid: A, workspacePath: "/w" });
  await controls.dispose();
  assert.equal(stops.length, 1);
  const menu = await controls.menu();
  assert.equal(menu.ok && menu.devices.length, 2);
});

test("Main service: a failed recording start does not leave the device marked as recording", async () => {
  const { port } = fakePort();
  let fails = true;
  const controls = createSimulatorControls({
    port: { ...port, startRecording: async (...args) => { if (fails) throw new Error("device is shut down"); return port.startRecording(...args); } },
    ensureDirectory: async () => undefined,
  });
  const first = await controls.control({ kind: "record-start", udid: A, workspacePath: "/w" });
  assert.equal(first.ok === false && first.code, "record_start_failed");
  fails = false;
  assert.equal((await controls.control({ kind: "record-start", udid: A, workspacePath: "/w" })).ok, true);
});
