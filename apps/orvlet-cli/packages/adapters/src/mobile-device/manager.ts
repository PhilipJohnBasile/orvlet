// MobileDevicePort for the device tools (specs/device-tools.md "Ownership"): one per agent runtime
// process, shared by its sessions, so an emulator or adb server Orvlet started is not tied to one
// task. Detection only checks files; the process-wide watchdog ends what the manager started.

import type {
  MobileDeviceAvailability,
  MobileDevicePort,
  MobileDevicePortOptions,
  MobileDevicePortPlatform,
} from "@orvlet/contracts";
import { detectMobileDeviceTools, type MobileDeviceDetectOptions, type MobileDeviceToolLocations } from "@orvlet/shared/mobile-devices-node";
import { AndroidEmulatorControl } from "./android.js";
import { fail } from "./command.js";
import { IosSimulatorControl } from "./ios.js";

const notAvailable = (platform: MobileDevicePortPlatform) =>
  Promise.resolve(
    fail(
      "not_available",
      platform === "ios" ? "iOS simulator tools (simctl) were not found." : "Android tools (adb) were not found.",
    ),
  );

export class MobileDeviceManager implements MobileDevicePort {
  private readonly ios: IosSimulatorControl | undefined;
  private readonly android: AndroidEmulatorControl | undefined;

  constructor(
    readonly tools: MobileDeviceToolLocations,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.ios = tools.simctl ? new IosSimulatorControl(tools, env) : undefined;
    this.android = tools.adb ? new AndroidEmulatorControl(tools, env) : undefined;
  }

  availability(): MobileDeviceAvailability {
    return {
      ios: this.ios !== undefined,
      android: this.android !== undefined,
      ...(this.tools.iosInput ? { iosInput: this.tools.iosInput.kind } : {}),
      androidBoot: this.android !== undefined && this.tools.emulator !== undefined,
    };
  }

  list(platform: MobileDevicePortPlatform, options: MobileDevicePortOptions = {}) {
    if (platform === "ios") return this.ios ? this.ios.list(options) : notAvailable("ios");
    return this.android ? this.android.list(options) : notAvailable("android");
  }

  async describe(platform: MobileDevicePortPlatform, deviceId: string, options: MobileDevicePortOptions = {}) {
    return platform === "ios" ? this.ios?.describe(deviceId, options) : this.android?.describe(deviceId, options);
  }

  boot(
    request: { platform: "ios"; device: string } | { platform: "android"; avd: string; headless?: boolean },
    options: MobileDevicePortOptions = {},
  ) {
    if (request.platform === "ios") return this.ios ? this.ios.boot(request.device, options) : notAvailable("ios");
    return this.android ? this.android.boot(request.avd, request.headless === true, options) : notAvailable("android");
  }

  shutdown(platform: MobileDevicePortPlatform, device: string, options: MobileDevicePortOptions = {}) {
    if (platform === "ios") return this.ios ? this.ios.shutdown(device, options) : notAvailable("ios");
    return this.android ? this.android.shutdown(device, options) : notAvailable("android");
  }

  install(platform: MobileDevicePortPlatform, device: string, appPath: string, options: MobileDevicePortOptions = {}) {
    if (platform === "ios") return this.ios ? this.ios.install(device, appPath, options) : notAvailable("ios");
    return this.android ? this.android.install(device, appPath, options) : notAvailable("android");
  }

  launch(
    request:
      | { platform: "ios"; device: string; bundleId: string }
      | { platform: "android"; device: string; packageName: string; activity?: string },
    options: MobileDevicePortOptions = {},
  ) {
    if (request.platform === "ios") {
      return this.ios ? this.ios.launch(request.device, request.bundleId, options) : notAvailable("ios");
    }
    return this.android
      ? this.android.launch(request.device, request.packageName, request.activity, options)
      : notAvailable("android");
  }

  terminate(platform: MobileDevicePortPlatform, device: string, app: string, options: MobileDevicePortOptions = {}) {
    if (platform === "ios") return this.ios ? this.ios.terminate(device, app, options) : notAvailable("ios");
    return this.android ? this.android.terminate(device, app, options) : notAvailable("android");
  }

  openUrl(platform: MobileDevicePortPlatform, device: string, url: string, options: MobileDevicePortOptions = {}) {
    if (platform === "ios") return this.ios ? this.ios.openUrl(device, url, options) : notAvailable("ios");
    return this.android ? this.android.openUrl(device, url, options) : notAvailable("android");
  }

  screenshot(platform: MobileDevicePortPlatform, device: string, options: MobileDevicePortOptions = {}) {
    if (platform === "ios") return this.ios ? this.ios.screenshot(device, options) : notAvailable("ios");
    return this.android ? this.android.screenshot(device, options) : notAvailable("android");
  }

  tap(platform: MobileDevicePortPlatform, device: string, x: number, y: number, options: MobileDevicePortOptions = {}) {
    if (platform === "ios") return this.ios ? this.ios.tap(device, x, y, options) : notAvailable("ios");
    return this.android ? this.android.tap(device, x, y, options) : notAvailable("android");
  }

  swipe(
    platform: MobileDevicePortPlatform,
    device: string,
    from: { x: number; y: number },
    to: { x: number; y: number },
    durationMs: number,
    options: MobileDevicePortOptions = {},
  ) {
    if (platform === "ios") return this.ios ? this.ios.swipe(device, from, to, durationMs, options) : notAvailable("ios");
    return this.android ? this.android.swipe(device, from, to, durationMs, options) : notAvailable("android");
  }

  typeText(platform: MobileDevicePortPlatform, device: string, text: string, options: MobileDevicePortOptions = {}) {
    if (platform === "ios") return this.ios ? this.ios.typeText(device, text, options) : notAvailable("ios");
    return this.android ? this.android.typeText(device, text, options) : notAvailable("android");
  }

  pressKey(device: string, key: string, options: MobileDevicePortOptions = {}) {
    return this.android ? this.android.pressKey(device, key, options) : notAvailable("android");
  }

  logs(
    request:
      | { platform: "ios"; device: string; seconds: number; lines: number; predicate?: string }
      | { platform: "android"; device: string; lines: number; filter?: string },
    options: MobileDevicePortOptions = {},
  ) {
    if (request.platform === "ios") {
      return this.ios
        ? this.ios.logs(request.device, request.seconds, request.lines, request.predicate, options)
        : notAvailable("ios");
    }
    return this.android ? this.android.logs(request.device, request.lines, request.filter, options) : notAvailable("android");
  }

  /** Ends the emulators and the adb server this manager started. */
  async close(): Promise<void> {
    await this.android?.close();
  }
}

let processManager: Promise<MobileDeviceManager | undefined> | undefined;

/**
 * The process-wide manager, or undefined when neither simctl nor adb is installed (then no device
 * tool is offered). Detection runs once per process and executes nothing.
 */
export function getProcessMobileDeviceManager(
  options: MobileDeviceDetectOptions & { env?: NodeJS.ProcessEnv } = {},
): Promise<MobileDeviceManager | undefined> {
  processManager ??= detectMobileDeviceTools(options).then((tools) =>
    tools.simctl || tools.adb ? new MobileDeviceManager(tools, options.env ?? process.env) : undefined,
  );
  return processManager;
}
