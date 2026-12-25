// Device tools (specs/device-tools.md): parsing, offers, approvals and the tool handler.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  detectMobileDeviceOffer,
  encodeAndroidInputText,
  formatMobileDeviceResultLine,
  mobileDeviceRuleContent,
  parseAdbDevices,
  parseEmulatorAvdList,
  parseEmulatorAvdName,
  parseMobileDeviceResultLine,
  parseSimctlDeviceList,
  quoteForDeviceShell,
} from "../packages/shared/src/mobile-devices.ts";
import { PermissionService } from "../apps/orvlet-cli/packages/core/src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../apps/orvlet-cli/packages/core/src/tool/executor/permission-capability.ts";
import { createMobileDeviceToolEntries } from "../apps/orvlet-cli/packages/core/src/tool/handlers/mobile-device.ts";
import type { MobileDevicePort } from "../apps/orvlet-cli/packages/contracts/src/tools/mobile-device.ts";

const UDID = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const OTHER = "11111111-2222-3333-4444-555555555555";

test("simctl, adb and emulator output is parsed; physical devices are left out", () => {
  const devices = parseSimctlDeviceList(
    JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
          { udid: UDID, name: "iPhone SE (3rd generation)", state: "Booted", isAvailable: true, deviceTypeIdentifier: "t" },
          { udid: OTHER, name: "Old", state: "Shutdown", isAvailable: false },
        ],
      },
    }),
  );
  assert.deepEqual(devices, [
    { platform: "ios", id: UDID, name: "iPhone SE (3rd generation)", state: "booted", detail: "iOS 18.2", deviceTypeIdentifier: "t" },
  ]);
  assert.deepEqual(parseSimctlDeviceList("not json"), []);
  assert.deepEqual(
    parseAdbDevices("List of devices attached\nemulator-5556\tdevice product:x model:sdk_gphone64 \nR58M1\tdevice\nemulator-5558 offline\n"),
    [
      { serial: "emulator-5556", state: "device", model: "sdk gphone64" },
      { serial: "emulator-5558", state: "offline" },
    ],
  );
  assert.deepEqual(parseEmulatorAvdList("INFO | Storing crashdata\nPixel_8\nMedium_Phone_API_35\n"), ["Pixel_8", "Medium_Phone_API_35"]);
  assert.equal(parseEmulatorAvdName("Pixel_8\r\nOK\r\n"), "Pixel_8");
});

test("device shell quoting keeps typed text from running device commands", () => {
  assert.equal(quoteForDeviceShell("a'b"), `'a'\\''b'`);
  assert.equal(encodeAndroidInputText("hi there; reboot"), `'hi%sthere;%sreboot'`);
  assert.equal(encodeAndroidInputText("$(id)`x`"), `'$(id)\`x\`'`);
});

test("the device screen offer: recent successful boot/launch/install calls with a device line", () => {
  const now = Date.parse("2026-09-25T12:00:00Z");
  const line = formatMobileDeviceResultLine("iPhone SE (3rd generation)", UDID);
  assert.equal(line, `Device: iPhone SE (3rd generation) (${UDID})`);
  assert.deepEqual(parseMobileDeviceResultLine(`Booted.\n${line}`), { name: "iPhone SE (3rd generation)", id: UDID });
  const base = { toolName: "IosSimulator", status: "success", input: { action: "boot", device: UDID }, outputText: `Booted.\n${line}`, endedAt: now - 5_000 };
  assert.deepEqual(detectMobileDeviceOffer(base, now), { platform: "ios", deviceId: UDID, deviceName: "iPhone SE (3rd generation)" });
  assert.equal(detectMobileDeviceOffer({ ...base, endedAt: now - 120_000 }, now), undefined, "history is not offered");
  assert.equal(detectMobileDeviceOffer({ ...base, status: "error" }, now), undefined);
  assert.equal(detectMobileDeviceOffer({ ...base, input: { action: "tap" } }, now), undefined);
  assert.equal(detectMobileDeviceOffer({ ...base, toolName: "Bash" }, now), undefined);
  const android = detectMobileDeviceOffer(
    { toolName: "AndroidEmulator", status: "success", input: { action: "boot", avd: "Pixel_8" }, outputText: "Booted: Pixel 8.\nDevice: Pixel 8 (emulator-5554)", endedAt: new Date(now).toISOString() },
    now,
  );
  assert.deepEqual(android, { platform: "android", deviceId: "emulator-5554", deviceName: "Pixel 8" });
});

// ── Approvals ──

function fakePort(overrides: Partial<MobileDevicePort> = {}): MobileDevicePort & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  const record =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args.slice(0, -1)]);
      return { ok: true as const, value: undefined as never };
    };
  return {
    calls,
    availability: () => ({ ios: true, android: true, iosInput: "axe", androidBoot: true }),
    list: async () => ({ ok: true, value: { devices: [] } }),
    describe: async (_platform, id) => (id === UDID ? "iPhone SE" : "Pixel 8"),
    boot: record("boot") as never,
    shutdown: record("shutdown") as never,
    install: record("install") as never,
    launch: record("launch") as never,
    terminate: record("terminate") as never,
    openUrl: record("openUrl") as never,
    screenshot: record("screenshot") as never,
    tap: record("tap") as never,
    swipe: record("swipe") as never,
    typeText: record("typeText") as never,
    pressKey: record("pressKey") as never,
    logs: record("logs") as never,
    ...overrides,
  };
}

function tools(port: MobileDevicePort = fakePort()) {
  return Object.fromEntries(createMobileDeviceToolEntries(port).map((entry) => [entry.metadata.name, entry]));
}

function decide(toolName: string, input: Record<string, unknown>, mode: "build" | "plan" | "yolo", projectRules: unknown = null) {
  const entry = tools()[toolName]!;
  const decision = new PermissionService().checkPermission(
    { toolName, input, riskLevel: entry.metadata.riskLevel, mode },
    resolveRuntimePermissionCapability(entry, input, {}),
    projectRules as never,
    entry.resolvePermissionRulePolicy?.(input, {}),
  );
  return decision.decision;
}

test("no tool is offered for a platform whose tools were not found", () => {
  const only = createMobileDeviceToolEntries(fakePort({ availability: () => ({ ios: false, android: true, androidBoot: false }) }));
  assert.deepEqual(only.map((entry) => entry.metadata.name), ["AndroidEmulator"]);
  assert.equal(createMobileDeviceToolEntries(fakePort({ availability: () => ({ ios: false, android: false, androidBoot: false }) })).length, 0);
});

test("read actions do not ask; control actions ask in Build and in Full access", () => {
  for (const action of ["list", "screenshot", "logs"]) {
    assert.equal(decide("IosSimulator", { action, device: UDID }, "build"), "allow", action);
    assert.equal(decide("IosSimulator", { action, device: UDID }, "plan"), "allow", `${action} in plan`);
  }
  for (const action of ["boot", "install", "launch", "tap", "type", "shutdown"]) {
    assert.equal(decide("IosSimulator", { action, device: UDID }, "build"), "ask", action);
    assert.equal(decide("IosSimulator", { action, device: UDID }, "yolo"), "ask", `${action} in Full access`);
    assert.equal(decide("IosSimulator", { action, device: UDID }, "plan"), "deny", `${action} in plan`);
  }
  assert.equal(decide("AndroidEmulator", { action: "tap", device: "emulator-5554", x: 1, y: 1 }, "yolo"), "ask");
});

test("always allow covers every control action on exactly that device", () => {
  const entry = tools()["IosSimulator"]!;
  const suggested = entry.resolvePermissionRulePolicy?.({ action: "tap", device: UDID.toLowerCase(), x: 1, y: 1 }, {})
    ?.suggestedPermissionUpdates;
  assert.deepEqual(suggested, [{ type: "addRules", behavior: "allow", rules: [{ toolName: "IosSimulator", ruleContent: UDID }] }]);
  const rules = { version: 1, allow: suggested![0]!.rules };
  assert.equal(decide("IosSimulator", { action: "install", device: UDID, app_path: "/x/A.app" }, "build", rules), "allow");
  assert.equal(decide("IosSimulator", { action: "tap", device: UDID, x: 1, y: 1 }, "yolo", rules), "allow");
  assert.equal(decide("IosSimulator", { action: "tap", device: OTHER, x: 1, y: 1 }, "build", rules), "ask");
  // A rule for the other tool does not cover it.
  const androidRule = { version: 1, allow: [{ toolName: "AndroidEmulator", ruleContent: UDID }] };
  assert.equal(decide("IosSimulator", { action: "tap", device: UDID, x: 1, y: 1 }, "build", androidRule), "ask");
  assert.equal(mobileDeviceRuleContent("android", { action: "boot", avd: "Pixel_8" }), "avd:Pixel_8");
  assert.equal(mobileDeviceRuleContent("android", { action: "screenshot", device: "emulator-5554" }), undefined);
  const deny = { version: 1, deny: [{ toolName: "IosSimulator" }] };
  assert.equal(decide("IosSimulator", { action: "list" }, "build", deny), "deny");
});

test("input is validated before approval", () => {
  const entry = tools()["IosSimulator"]!;
  const android = tools()["AndroidEmulator"]!;
  const invalid = (e: typeof entry, input: unknown) => (e.validateInput!(input, {}) as { result: boolean }).result === false;
  assert.ok(invalid(entry, { action: "tap", device: "booted", x: 1, y: 1 }));
  assert.ok(invalid(entry, { action: "install", device: UDID, app_path: "/tmp/x.ipa" }));
  assert.ok(invalid(entry, { action: "launch", device: UDID }));
  assert.ok(!invalid(entry, { action: "launch", device: UDID, bundle_id: "com.example.App" }));
  assert.ok(invalid(android, { action: "tap", device: "R58M1234", x: 1, y: 1 }), "physical device");
  assert.ok(invalid(android, { action: "boot" }));
  assert.ok(!invalid(android, { action: "boot", avd: "Pixel_8" }));
  assert.ok(invalid(android, { action: "open_url", device: "emulator-5554", url: "no scheme" }));
});

test("screenshots scale to device units and taps are mapped back", async () => {
  const png = new Uint8Array([1, 2, 3]);
  const port = fakePort({
    screenshot: async () => ({ ok: true, value: { data: png, mimeType: "image/png", width: 1080, height: 2400, inputUnitsPerPixel: 1 } }),
  });
  const entry = tools(port)["AndroidEmulator"]!;
  const context = (supportsImage: boolean) =>
    ({
      sessionId: "s",
      toolCallId: "t",
      abortSignal: new AbortController().signal,
      model: { properties: { inputFormat: { supportsImage } } },
      imageProcessorPort: {
        resizeToFit: async (request: { maxDimension: number }) => ({
          data: new Uint8Array([9]),
          mediaType: "image/png",
          width: Math.round((1080 * request.maxDimension) / 2400),
          height: request.maxDimension,
          resized: true,
        }),
      },
    }) as never;
  const refused = (await entry.handler({ action: "screenshot", device: "emulator-5554" }, context(false))) as { result?: boolean };
  assert.equal(refused.result, false, "no screenshot for a model without image input");
  const shot = (await entry.handler({ action: "screenshot", device: "emulator-5554" }, context(true))) as { text: string; screenshot?: { height: number } };
  assert.equal(shot.screenshot?.height, 1280);
  assert.match(shot.text, /Device: Pixel 8 \(emulator-5554\)/u);
  const content = entry.formatModelContent?.(shot);
  assert.ok(Array.isArray(content) && content.some((block) => block.type === "image"));
  await entry.handler({ action: "tap", device: "emulator-5554", x: 100, y: 640 }, context(true));
  const tap = port.calls.find((call) => call[0] === "tap");
  assert.deepEqual(tap, ["tap", "android", "emulator-5554", Math.round(100 * 2400 / 1280), 1200]);
});
