// iOS Simulator actions through simctl, and tap/swipe/type through axe or idb (specs/device-tools.md).

import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { MobileDeviceListEntry, MobileDevicePortResult, MobileDeviceScreenshot } from "@orvlet/contracts";
import {
  isIosBundleId,
  isIosSimulatorUdid,
  isMobileDeviceUrl,
  parseSimctlDeviceList,
  parseSimctlDeviceTypes,
  readPngSize,
  type MobileDeviceInfo,
} from "@orvlet/shared/mobile-devices";
import { captureSimulatorScreenshot, type MobileDeviceToolLocations } from "@orvlet/shared/mobile-devices-node";
import {
  commandFailure,
  fail,
  IMAGE_OUTPUT_LIMIT,
  lastLines,
  LONG_TIMEOUT_MS,
  ok,
  runCommand,
  succeeded,
} from "./command.js";

type Result<T> = MobileDevicePortResult<T>;
type Options = { signal?: AbortSignal };

export class IosSimulatorControl {
  private readonly devices = new Map<string, MobileDeviceInfo>();
  private readonly scaleByType = new Map<string, number>();
  private deviceTypePaths: Map<string, string> | undefined;

  constructor(
    private readonly tools: MobileDeviceToolLocations,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  private simctl(args: readonly string[], options: Options & { timeoutMs?: number; maxStdoutBytes?: number } = {}) {
    return runCommand({ file: this.tools.simctl!, args, env: this.env, ...options });
  }

  async list(options: Options = {}): Promise<Result<{ devices: MobileDeviceListEntry[] }>> {
    const result = await this.simctl(["list", "devices", "available", "-j"], { ...options, maxStdoutBytes: 8 * 1024 * 1024 });
    if (!succeeded(result)) return commandFailure("simctl list", result);
    const devices = parseSimctlDeviceList(result.stdout.toString("utf8"));
    this.devices.clear();
    for (const device of devices) this.devices.set(device.id.toUpperCase(), device);
    return ok({
      devices: devices.map((device) => ({
        id: device.id,
        name: device.name,
        state: device.state,
        ...(device.detail ? { detail: device.detail } : {}),
      })),
    });
  }

  private async find(udid: string, options: Options): Promise<MobileDeviceInfo | undefined> {
    const key = udid.toUpperCase();
    if (!this.devices.has(key)) await this.list(options);
    return this.devices.get(key);
  }

  async describe(udid: string, options: Options = {}): Promise<string | undefined> {
    return (await this.find(udid, options))?.name;
  }

  private async requireDevice(udid: string, options: Options): Promise<Result<MobileDeviceInfo>> {
    if (!isIosSimulatorUdid(udid)) return fail("invalid_request", "device must be a simulator UDID from list.");
    const device = await this.find(udid, options);
    return device ? ok(device) : fail("device_not_found", `No available simulator has UDID ${udid}. Call list.`);
  }

  async boot(udid: string, options: Options = {}): Promise<Result<{ id: string; name: string; alreadyRunning: boolean }>> {
    const found = await this.requireDevice(udid, options);
    if (!found.ok) return found;
    const device = found.value;
    // bootstatus -b boots the device when needed and waits until it has finished booting.
    const result = await this.simctl(["bootstatus", device.id, "-b"], { ...options, timeoutMs: LONG_TIMEOUT_MS });
    if (!succeeded(result)) return commandFailure(`Booting ${device.name}`, result);
    const alreadyRunning = device.state === "booted";
    this.devices.set(device.id.toUpperCase(), { ...device, state: "booted" });
    return ok({ id: device.id, name: device.name, alreadyRunning });
  }

  async shutdown(udid: string, options: Options = {}): Promise<Result<void>> {
    const found = await this.requireDevice(udid, options);
    if (!found.ok) return found;
    const result = await this.simctl(["shutdown", found.value.id], options);
    // Shutting down a device that is already shut down is not an error for the agent.
    if (!succeeded(result) && !/current state: Shutdown/iu.test(result.stderr)) {
      return commandFailure("simctl shutdown", result);
    }
    this.devices.set(found.value.id.toUpperCase(), { ...found.value, state: "shutdown" });
    return ok(undefined);
  }

  async install(udid: string, appPath: string, options: Options = {}): Promise<Result<{ output: string }>> {
    const found = await this.requireDevice(udid, options);
    if (!found.ok) return found;
    const isApp = await stat(appPath).then(
      (info) => info.isDirectory() && /\.app\/?$/u.test(appPath),
      () => false,
    );
    if (!isApp) return fail("invalid_request", `${appPath} is not a built .app directory.`);
    const result = await this.simctl(["install", found.value.id, appPath], { ...options, timeoutMs: LONG_TIMEOUT_MS });
    return succeeded(result) ? ok({ output: result.stdout.toString("utf8").trim() }) : commandFailure("simctl install", result);
  }

  async launch(udid: string, bundleId: string, options: Options = {}): Promise<Result<{ output: string }>> {
    const found = await this.requireDevice(udid, options);
    if (!found.ok) return found;
    if (!isIosBundleId(bundleId)) return fail("invalid_request", "bundle_id is not a bundle identifier.");
    const result = await this.simctl(["launch", "--terminate-running-process", found.value.id, bundleId], {
      ...options,
      timeoutMs: 60_000,
    });
    return succeeded(result) ? ok({ output: result.stdout.toString("utf8").trim() }) : commandFailure(`Launching ${bundleId}`, result);
  }

  async terminate(udid: string, bundleId: string, options: Options = {}): Promise<Result<void>> {
    const found = await this.requireDevice(udid, options);
    if (!found.ok) return found;
    if (!isIosBundleId(bundleId)) return fail("invalid_request", "bundle_id is not a bundle identifier.");
    const result = await this.simctl(["terminate", found.value.id, bundleId], options);
    return succeeded(result) ? ok(undefined) : commandFailure(`Stopping ${bundleId}`, result);
  }

  async openUrl(udid: string, url: string, options: Options = {}): Promise<Result<void>> {
    const found = await this.requireDevice(udid, options);
    if (!found.ok) return found;
    if (!isMobileDeviceUrl(url)) return fail("invalid_request", "url needs a scheme.");
    const result = await this.simctl(["openurl", found.value.id, url], options);
    return succeeded(result) ? ok(undefined) : commandFailure("simctl openurl", result);
  }

  async screenshot(udid: string, options: Options = {}): Promise<Result<MobileDeviceScreenshot>> {
    const found = await this.requireDevice(udid, options);
    if (!found.ok) return found;
    const shot = await captureSimulatorScreenshot(this.tools.simctl!, found.value.id, "png", {
      timeoutMs: 30_000,
      maxBytes: IMAGE_OUTPUT_LIMIT,
      env: this.env,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!shot.ok) return shot.command ? commandFailure("simctl screenshot", shot.command) : fail(shot.code, shot.message);
    const size = readPngSize(shot.data);
    if (!size) return fail("screenshot_failed", "simctl did not write a PNG image.");
    const scale = await this.screenScale(found.value, options);
    return ok({ data: shot.data, mimeType: "image/png", ...size, inputUnitsPerPixel: 1 / scale });
  }

  /** The device type's `mainScreenScale` from its profile.plist; 3 or 2 when it cannot be read. */
  private async screenScale(device: MobileDeviceInfo, options: Options): Promise<number> {
    const type = device.deviceTypeIdentifier;
    const fallback = /iPad|iPhone-SE/u.test(type ?? device.name) ? 2 : 3;
    if (!type) return fallback;
    const cached = this.scaleByType.get(type);
    if (cached) return cached;
    if (!this.deviceTypePaths) {
      const types = await this.simctl(["list", "devicetypes", "-j"], { ...options, maxStdoutBytes: 4 * 1024 * 1024 });
      this.deviceTypePaths = succeeded(types) ? parseSimctlDeviceTypes(types.stdout.toString("utf8")) : new Map();
    }
    const bundle = this.deviceTypePaths.get(type);
    let scale = fallback;
    if (bundle) {
      const plist = join(bundle, "Contents", "Resources", "profile.plist");
      const read = await runCommand({
        file: "/usr/bin/plutil",
        args: ["-extract", "mainScreenScale", "raw", "-o", "-", plist],
        timeoutMs: 5_000,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const value = Number.parseFloat(read.stdout.toString("utf8"));
      if (succeeded(read) && Number.isFinite(value) && value >= 1 && value <= 4) scale = value;
    }
    this.scaleByType.set(type, scale);
    return scale;
  }

  private input(): Result<{ kind: "axe" | "idb"; path: string }> {
    return this.tools.iosInput
      ? ok(this.tools.iosInput)
      : fail(
          "input_unavailable",
          "Tapping, swiping and typing on an iOS simulator need axe (github.com/cameroncooke/AXe) or idb (fb-idb), and neither is installed. Orvlet does not install them. Use launch, open_url and screenshot, or, when Computer Use is on, click the Simulator app window with the Computer Use tools.",
        );
  }

  private async runInput(udid: string, build: (tool: { kind: "axe" | "idb"; path: string }, id: string) => string[], what: string, options: Options): Promise<Result<void>> {
    const found = await this.requireDevice(udid, options);
    if (!found.ok) return found;
    const tool = this.input();
    if (!tool.ok) return tool;
    const result = await runCommand({ file: tool.value.path, args: build(tool.value, found.value.id), env: this.env, ...options });
    return succeeded(result) ? ok(undefined) : commandFailure(what, result);
  }

  tap(udid: string, x: number, y: number, options: Options = {}): Promise<Result<void>> {
    return this.runInput(
      udid,
      (tool, id) =>
        tool.kind === "axe"
          ? ["tap", "-x", String(x), "-y", String(y), "--udid", id]
          : ["ui", "tap", String(x), String(y), "--udid", id],
      "Tap",
      options,
    );
  }

  swipe(udid: string, from: { x: number; y: number }, to: { x: number; y: number }, durationMs: number, options: Options = {}) {
    const seconds = (durationMs / 1_000).toFixed(2);
    return this.runInput(
      udid,
      (tool, id) =>
        tool.kind === "axe"
          ? ["swipe", "--start-x", String(from.x), "--start-y", String(from.y), "--end-x", String(to.x), "--end-y", String(to.y), "--duration", seconds, "--udid", id]
          : ["ui", "swipe", String(from.x), String(from.y), String(to.x), String(to.y), "--duration", seconds, "--udid", id],
      "Swipe",
      options,
    );
  }

  typeText(udid: string, text: string, options: Options = {}): Promise<Result<void>> {
    // "--" ends the options, so text starting with "-" is typed, not parsed as a flag.
    return this.runInput(
      udid,
      (tool, id) => (tool.kind === "axe" ? ["type", "--udid", id, "--", text] : ["ui", "text", "--udid", id, "--", text]),
      "Typing",
      options,
    );
  }

  async logs(udid: string, seconds: number, lines: number, predicate: string | undefined, options: Options = {}) {
    const found = await this.requireDevice(udid, options);
    if (!found.ok) return found;
    if (found.value.state !== "booted") return fail("device_not_booted", `${found.value.name} is not booted.`);
    const args = ["spawn", found.value.id, "log", "stream", "--style", "compact", "--level", "info"];
    if (predicate) args.push("--predicate", predicate);
    // The stream runs for `seconds` and is then ended; that timeout is the normal end.
    const result = await this.simctl(args, { ...options, timeoutMs: seconds * 1_000 });
    if (result.cancelled || result.spawnError || (!result.timedOut && result.exitCode !== 0)) {
      return commandFailure("simctl log stream", result);
    }
    const output = lastLines(result.stdout.toString("utf8"), lines);
    return ok({ text: output.text, truncated: output.truncated || result.stdoutTruncated });
  }
}
