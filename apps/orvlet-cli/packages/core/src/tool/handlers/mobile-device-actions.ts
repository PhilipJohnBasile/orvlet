// Actions of the IosSimulator / AndroidEmulator tools (specs/device-tools.md "Agent tools").

import type {
  AndroidEmulatorInput,
  IosSimulatorInput,
  MobileDeviceListEntry,
  MobileDevicePort,
  MobileDevicePortResult,
  MobileDeviceToolOutput,
} from "@orvlet/contracts";
import {
  formatMobileDeviceResultLine,
  isAndroidActivityName,
  isAndroidAvdName,
  isAndroidEmulatorSerial,
  isAndroidPackageName,
  isIosBundleId,
  isIosSimulatorUdid,
  isMobileDeviceUrl,
  type MobileDevicePlatform,
} from "@orvlet/shared/mobile-devices";
import type { ToolExecutionContext, ToolHandlerFailure } from "../types.js";

export const MOBILE_DEVICE_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const FAILURE_CODE = 1;
const ANDROID_MODEL_MAX_EDGE = 1280;
const IOS_MODEL_MAX_EDGE = 1568;

/** Shared by the tool entries of one runtime: the latest screenshot scale of each device. */
export interface MobileDeviceToolState {
  /** `<platform>:<device>` → device input units per screenshot pixel. */
  inputUnitsPerPixel: Map<string, number>;
}

type Input = (IosSimulatorInput | AndroidEmulatorInput) & Record<string, unknown>;

function failure(code: string, message: string): ToolHandlerFailure {
  return { result: false, errorCode: FAILURE_CODE, message: `[${code}] ${message}` };
}

function need(value: unknown, what: string): string | undefined {
  return value === undefined || value === "" ? `${what} is required for this action.` : undefined;
}

/** Field checks before approval, so a prompt never shows an action that cannot run. */
export function validateMobileDeviceInput(
  platform: MobileDevicePlatform,
  raw: unknown,
  port: MobileDevicePort,
): string | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const input = raw as Record<string, unknown>;
  const action = input.action;
  if (typeof action !== "string" || action === "list") return undefined;
  const ios = platform === "ios";
  if (!ios && action === "boot") {
    if (!port.availability().androidBoot) return "The Android emulator binary was not found, so boot is not available.";
    const avd = typeof input.avd === "string" ? input.avd : "";
    return isAndroidAvdName(avd) ? undefined : "boot needs avd: an AVD name from list.";
  }
  const device = typeof input.device === "string" ? input.device.trim() : "";
  if (ios && !isIosSimulatorUdid(device)) {
    return 'device must be a simulator UDID from list (not a name or "booted").';
  }
  if (!ios && !isAndroidEmulatorSerial(device)) {
    return "device must be an emulator serial from list, such as emulator-5554. Physical devices are not supported.";
  }
  switch (action) {
    case "install": {
      const path = typeof input.app_path === "string" ? input.app_path : "";
      if (!path) return "install needs app_path.";
      if (ios && !/\.app\/?$/u.test(path)) return "app_path must be a built .app directory.";
      if (!ios && !/\.apk$/iu.test(path)) return "app_path must be an .apk file.";
      return undefined;
    }
    case "launch":
    case "terminate": {
      if (ios) {
        const bundle = typeof input.bundle_id === "string" ? input.bundle_id : "";
        return isIosBundleId(bundle) ? undefined : `${action} needs bundle_id, such as com.example.MyApp.`;
      }
      const pkg = typeof input.package === "string" ? input.package : "";
      if (!isAndroidPackageName(pkg)) return `${action} needs package, such as com.example.myapp.`;
      const activity = input.activity;
      if (action === "launch" && typeof activity === "string" && !isAndroidActivityName(activity)) {
        return "activity must be a class name such as .MainActivity or com.example.myapp.MainActivity.";
      }
      return undefined;
    }
    case "open_url":
      return isMobileDeviceUrl(typeof input.url === "string" ? input.url : "")
        ? undefined
        : "open_url needs url with a scheme, such as https://example.com or myapp://item/1.";
    case "tap":
      return need(input.x, "x") ?? need(input.y, "y");
    case "swipe":
      return need(input.x, "x") ?? need(input.y, "y") ?? need(input.to_x, "to_x") ?? need(input.to_y, "to_y");
    case "type":
      return need(input.text, "text");
    case "key":
      return ios ? "key is only available for Android." : need(input.key, "key");
    default:
      return undefined;
  }
}

function portFailure(result: { ok: false; code: string; message: string }): ToolHandlerFailure {
  return failure(result.code, result.message);
}

function describeEntry(platform: MobileDevicePlatform, entry: MobileDeviceListEntry): string {
  const id = platform === "ios" ? `udid=${entry.id}` : `serial=${entry.id}`;
  return `- ${entry.name} [${entry.state}] ${id}${entry.detail ? ` ${entry.detail}` : ""}`;
}

async function listText(port: MobileDevicePort, platform: MobileDevicePlatform, context: ToolExecutionContext) {
  const result = await port.list(platform, { signal: context.abortSignal });
  if (!result.ok) return portFailure(result);
  const { devices, avds } = result.value;
  const availability = port.availability();
  const lines: string[] = [];
  if (platform === "ios") {
    const booted = devices.filter((device) => device.state === "booted");
    const others = devices.filter((device) => device.state !== "booted");
    lines.push(devices.length ? "Simulators (booted first):" : "No simulators are available. Create one in Xcode (Window > Devices and Simulators).");
    for (const device of [...booted, ...others]) lines.push(describeEntry(platform, device));
    lines.push(
      availability.iosInput
        ? `Input (tap, swipe, type): available through ${availability.iosInput}.`
        : "Input (tap, swipe, type): not available. It needs axe or idb, which are not installed; use launch, open_url and screenshot instead.",
    );
  } else {
    lines.push(devices.length ? "Running emulators:" : "No emulator is running.");
    for (const device of devices) lines.push(describeEntry(platform, device));
    if (avds && avds.length) lines.push("AVDs (boot with avd):", ...avds.map((avd) => `- ${avd}`));
    else if (availability.androidBoot) lines.push("No AVDs exist. Create one in Android Studio (Device Manager).");
    if (!availability.androidBoot) lines.push("The emulator binary was not found, so boot is not available.");
  }
  return { text: lines.join("\n") } satisfies MobileDeviceToolOutput;
}

async function deviceLine(port: MobileDevicePort, platform: MobileDevicePlatform, device: string, context: ToolExecutionContext) {
  const name = await port.describe(platform, device, { signal: context.abortSignal });
  return formatMobileDeviceResultLine(name ?? device, device);
}

function supportsImages(context: ToolExecutionContext): boolean {
  return context.model?.properties.inputFormat.supportsImage === true;
}

async function screenshot(
  port: MobileDevicePort,
  platform: MobileDevicePlatform,
  device: string,
  context: ToolExecutionContext,
  state: MobileDeviceToolState,
) {
  if (!supportsImages(context)) {
    return failure("images_unsupported", "The current model cannot read images, so screenshots are not available.");
  }
  const result = await port.screenshot(platform, device, { signal: context.abortSignal });
  if (!result.ok) return portFailure(result);
  const shot = result.value;
  let data = shot.data;
  let mimeType = shot.mimeType;
  let width = shot.width ?? 0;
  let height = shot.height ?? 0;
  let unitsPerPixel = shot.inputUnitsPerPixel;
  const longEdge = Math.max(width, height);
  // iOS: scale to points (the unit of axe/idb); Android: cap the long edge.
  const target =
    platform === "ios"
      ? Math.min(IOS_MODEL_MAX_EDGE, Math.round(longEdge * shot.inputUnitsPerPixel))
      : Math.min(ANDROID_MODEL_MAX_EDGE, longEdge);
  if (context.imageProcessorPort && longEdge > 0 && target > 0 && target < longEdge) {
    try {
      const resized = await context.imageProcessorPort.resizeToFit(
        { data, mediaType: mimeType, maxDimension: target },
        { signal: context.abortSignal },
      );
      if (resized.resized && resized.width && resized.height) {
        unitsPerPixel = (shot.inputUnitsPerPixel * longEdge) / Math.max(resized.width, resized.height);
        data = resized.data;
        mimeType = resized.mediaType;
        width = resized.width;
        height = resized.height;
      }
    } catch {
      // Keep the original image and its scale.
    }
  }
  state.inputUnitsPerPixel.set(`${platform}:${device}`, unitsPerPixel);
  const line = await deviceLine(port, platform, device, context);
  const unit = platform === "ios" ? "points" : "pixels";
  const note =
    Math.abs(unitsPerPixel - 1) < 0.01
      ? `Coordinates for tap and swipe are the pixels of this image (device ${unit}).`
      : `Coordinates for tap and swipe are the pixels of this image; Orvlet converts them to device ${unit}.`;
  return {
    text: `Screenshot ${width}x${height}. ${note}\n${line}`,
    screenshot: { mimeType, data: Buffer.from(data).toString("base64"), width, height },
  } satisfies MobileDeviceToolOutput;
}

function toDevice(state: MobileDeviceToolState, key: string, value: number): number {
  return Math.round(value * (state.inputUnitsPerPixel.get(key) ?? 1));
}

async function done(
  result: MobileDevicePortResult<unknown>,
  text: string,
  port: MobileDevicePort,
  platform: MobileDevicePlatform,
  device: string,
  context: ToolExecutionContext,
) {
  if (!result.ok) return portFailure(result);
  return { text: `${text}\n${await deviceLine(port, platform, device, context)}` } satisfies MobileDeviceToolOutput;
}

export async function runMobileDeviceAction(
  port: MobileDevicePort,
  platform: MobileDevicePlatform,
  parsed: IosSimulatorInput | AndroidEmulatorInput,
  context: ToolExecutionContext,
  state: MobileDeviceToolState,
): Promise<MobileDeviceToolOutput | ToolHandlerFailure> {
  const input = parsed as Input;
  const options = { signal: context.abortSignal };
  const device = typeof input.device === "string" ? input.device.trim() : "";
  const key = `${platform}:${device}`;
  switch (input.action) {
    case "list":
      return listText(port, platform, context);
    case "boot": {
      const result =
        platform === "ios"
          ? await port.boot({ platform: "ios", device }, options)
          : await port.boot({ platform: "android", avd: String(input.avd), headless: input.headless === true }, options);
      if (!result.ok) return portFailure(result);
      const { id, name, alreadyRunning } = result.value;
      return {
        text: `${alreadyRunning ? "Already running" : "Booted"}: ${name}.\n${formatMobileDeviceResultLine(name, id)}`,
      };
    }
    case "shutdown":
      return done(await port.shutdown(platform, device, options), "Shut down.", port, platform, device, context);
    case "install": {
      const result = await port.install(platform, device, String(input.app_path), options);
      return done(result, `Installed ${String(input.app_path)}.`, port, platform, device, context);
    }
    case "launch": {
      const result =
        platform === "ios"
          ? await port.launch({ platform: "ios", device, bundleId: String(input.bundle_id) }, options)
          : await port.launch(
              {
                platform: "android",
                device,
                packageName: String(input.package),
                ...(typeof input.activity === "string" ? { activity: input.activity } : {}),
              },
              options,
            );
      const app = platform === "ios" ? String(input.bundle_id) : String(input.package);
      return done(result, `Launched ${app}.`, port, platform, device, context);
    }
    case "terminate": {
      const app = platform === "ios" ? String(input.bundle_id) : String(input.package);
      return done(await port.terminate(platform, device, app, options), `Stopped ${app}.`, port, platform, device, context);
    }
    case "open_url":
      return done(await port.openUrl(platform, device, String(input.url), options), `Opened ${String(input.url)}.`, port, platform, device, context);
    case "screenshot":
      return screenshot(port, platform, device, context, state);
    case "tap": {
      const x = toDevice(state, key, Number(input.x));
      const y = toDevice(state, key, Number(input.y));
      return done(await port.tap(platform, device, x, y, options), `Tapped at ${input.x}, ${input.y}.`, port, platform, device, context);
    }
    case "swipe": {
      const from = { x: toDevice(state, key, Number(input.x)), y: toDevice(state, key, Number(input.y)) };
      const to = { x: toDevice(state, key, Number(input.to_x)), y: toDevice(state, key, Number(input.to_y)) };
      const result = await port.swipe(platform, device, from, to, input.duration_ms ?? 300, options);
      return done(result, `Swiped from ${input.x}, ${input.y} to ${input.to_x}, ${input.to_y}.`, port, platform, device, context);
    }
    case "type": {
      const text = String(input.text);
      return done(await port.typeText(platform, device, text, options), `Typed ${text.length} characters.`, port, platform, device, context);
    }
    case "key":
      return done(await port.pressKey(device, String(input.key), options), `Pressed ${String(input.key)}.`, port, platform, device, context);
    case "logs": {
      const lines = input.lines ?? 200;
      const result =
        platform === "ios"
          ? await port.logs(
              {
                platform: "ios",
                device,
                seconds: input.seconds ?? 5,
                lines,
                ...(typeof input.predicate === "string" ? { predicate: input.predicate } : {}),
              },
              options,
            )
          : await port.logs(
              { platform: "android", device, lines, ...(typeof input.filter === "string" ? { filter: input.filter } : {}) },
              options,
            );
      if (!result.ok) return portFailure(result);
      const body = result.value.text.trim() || "(no log lines)";
      return { text: `${result.value.truncated ? `Last ${lines} lines:\n` : ""}${body}` };
    }
    default:
      return failure("invalid_request", `Unknown action ${String((parsed as { action?: unknown }).action)}.`);
  }
}
