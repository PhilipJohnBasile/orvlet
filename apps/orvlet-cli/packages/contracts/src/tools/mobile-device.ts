// ============================================================
// IosSimulator / AndroidEmulator tools and the MobileDevicePort (specs/device-tools.md)
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export type MobileDevicePortPlatform = "ios" | "android";

const coordinate = z.number().finite().min(0).max(100_000);

const common = {
  device: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional(),
  x: coordinate.optional().describe("Tap x, or swipe start x, in the latest screenshot's pixels."),
  y: coordinate.optional().describe("Tap y, or swipe start y, in the latest screenshot's pixels."),
  to_x: coordinate.optional().describe("Swipe end x."),
  to_y: coordinate.optional().describe("Swipe end y."),
  duration_ms: contractInteger().min(50).max(5_000).optional().describe("Swipe duration (default 300)."),
  text: z.string().min(1).max(2_000).optional().describe("Text to type into the focused field (type)."),
  url: z.string().trim().min(3).max(4_096).optional().describe("URL or deep link to open (open_url)."),
  app_path: z.string().trim().min(1).max(4_096).optional(),
  seconds: contractInteger().min(1).max(15).optional().describe("How long to collect log lines (logs, default 5)."),
  lines: contractInteger().min(10).max(400).optional().describe("Maximum log lines to return (default 200)."),
};

export const IosSimulatorInputSchema = z
  .object({
    action: z.enum([
      "list",
      "boot",
      "shutdown",
      "install",
      "launch",
      "terminate",
      "open_url",
      "screenshot",
      "tap",
      "swipe",
      "type",
      "logs",
    ]),
    ...common,
    device: common.device.describe("Simulator UDID from list (required for every action except list)."),
    app_path: common.app_path.describe("Path of the built .app directory to install (install)."),
    bundle_id: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .optional()
      .describe("App bundle identifier (launch, terminate)."),
    predicate: z
      .string()
      .trim()
      .min(1)
      .max(1_000)
      .optional()
      .describe('Log predicate (logs), e.g. process == "MyApp".'),
  })
  .strict();
export type IosSimulatorInput = z.infer<typeof IosSimulatorInputSchema>;

export const AndroidEmulatorInputSchema = z
  .object({
    action: z.enum([
      "list",
      "boot",
      "shutdown",
      "install",
      "launch",
      "terminate",
      "open_url",
      "screenshot",
      "tap",
      "swipe",
      "type",
      "key",
      "logs",
    ]),
    ...common,
    device: common.device.describe(
      "Emulator serial from list, e.g. emulator-5554 (required for every action except list and boot).",
    ),
    avd: z.string().trim().min(1).max(128).optional().describe("AVD name from list (boot)."),
    headless: z.boolean().optional().describe("Boot without an emulator window (boot, default false)."),
    app_path: common.app_path.describe("Path of the .apk file to install (install)."),
    package: z.string().trim().min(1).max(255).optional().describe("App package name (launch, terminate)."),
    activity: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .optional()
      .describe("Activity to start (launch); defaults to the launcher activity."),
    key: z
      .enum([
        "home",
        "back",
        "enter",
        "delete",
        "tab",
        "escape",
        "menu",
        "app_switch",
        "power",
        "volume_up",
        "volume_down",
        "dpad_up",
        "dpad_down",
        "dpad_left",
        "dpad_right",
      ])
      .optional()
      .describe("Key to press (key)."),
    filter: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe('logcat filter specs (logs), e.g. "MyTag:D *:S".'),
  })
  .strict();
export type AndroidEmulatorInput = z.infer<typeof AndroidEmulatorInputSchema>;

export const IosSimulatorInputJsonSchema = lazyToolJsonSchema(IosSimulatorInputSchema);
export const AndroidEmulatorInputJsonSchema = lazyToolJsonSchema(AndroidEmulatorInputSchema);

export const MobileDeviceToolOutputSchema = z
  .object({
    text: z.string(),
    screenshot: z
      .object({ mimeType: z.string(), data: z.string(), width: z.number(), height: z.number() })
      .optional(),
  })
  .strict();
export type MobileDeviceToolOutput = z.infer<typeof MobileDeviceToolOutputSchema>;
export const MobileDeviceToolOutputJsonSchema = lazyToolJsonSchema(MobileDeviceToolOutputSchema);

// ── Port ──

export interface MobileDevicePortOptions {
  signal?: AbortSignal;
}

export interface MobileDeviceListEntry {
  id: string;
  name: string;
  state: "booted" | "shutdown" | "booting" | "offline" | "unknown";
  detail?: string;
  avd?: string;
}

export interface MobileDeviceScreenshot {
  /** Encoded image bytes as captured (PNG). */
  data: Uint8Array;
  mimeType: string;
  width?: number;
  height?: number;
  /** Device input units (iOS points, Android pixels) per captured pixel. */
  inputUnitsPerPixel: number;
}

export type MobileDevicePortResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

export interface MobileDeviceAvailability {
  ios: boolean;
  android: boolean;
  /** iOS tap/swipe/type helper found on this Mac. */
  iosInput?: "axe" | "idb";
  /** `emulator` found, so Android `boot` is possible. */
  androidBoot: boolean;
}

/**
 * The only surface core uses to reach simulators and emulators. Validated input only: the port
 * re-checks ids and paths, runs argument vectors and never a local shell.
 */
export interface MobileDevicePort {
  availability(): MobileDeviceAvailability;
  list(platform: MobileDevicePortPlatform, options?: MobileDevicePortOptions): Promise<MobileDevicePortResult<{ devices: MobileDeviceListEntry[]; avds?: string[] }>>;
  /** Name of a device for results and prompts; undefined when unknown. */
  describe(platform: MobileDevicePortPlatform, deviceId: string, options?: MobileDevicePortOptions): Promise<string | undefined>;
  boot(
    request: { platform: "ios"; device: string } | { platform: "android"; avd: string; headless?: boolean },
    options?: MobileDevicePortOptions,
  ): Promise<MobileDevicePortResult<{ id: string; name: string; alreadyRunning: boolean }>>;
  shutdown(platform: MobileDevicePortPlatform, device: string, options?: MobileDevicePortOptions): Promise<MobileDevicePortResult<void>>;
  install(platform: MobileDevicePortPlatform, device: string, appPath: string, options?: MobileDevicePortOptions): Promise<MobileDevicePortResult<{ output: string }>>;
  launch(
    request: { platform: "ios"; device: string; bundleId: string } | { platform: "android"; device: string; packageName: string; activity?: string },
    options?: MobileDevicePortOptions,
  ): Promise<MobileDevicePortResult<{ output: string }>>;
  terminate(platform: MobileDevicePortPlatform, device: string, app: string, options?: MobileDevicePortOptions): Promise<MobileDevicePortResult<void>>;
  openUrl(platform: MobileDevicePortPlatform, device: string, url: string, options?: MobileDevicePortOptions): Promise<MobileDevicePortResult<void>>;
  screenshot(platform: MobileDevicePortPlatform, device: string, options?: MobileDevicePortOptions): Promise<MobileDevicePortResult<MobileDeviceScreenshot>>;
  /** Coordinates are device input units (iOS points, Android pixels). */
  tap(platform: MobileDevicePortPlatform, device: string, x: number, y: number, options?: MobileDevicePortOptions): Promise<MobileDevicePortResult<void>>;
  swipe(
    platform: MobileDevicePortPlatform,
    device: string,
    from: { x: number; y: number },
    to: { x: number; y: number },
    durationMs: number,
    options?: MobileDevicePortOptions,
  ): Promise<MobileDevicePortResult<void>>;
  typeText(platform: MobileDevicePortPlatform, device: string, text: string, options?: MobileDevicePortOptions): Promise<MobileDevicePortResult<void>>;
  pressKey(device: string, key: string, options?: MobileDevicePortOptions): Promise<MobileDevicePortResult<void>>;
  logs(
    request: { platform: "ios"; device: string; seconds: number; lines: number; predicate?: string } | { platform: "android"; device: string; lines: number; filter?: string },
    options?: MobileDevicePortOptions,
  ): Promise<MobileDevicePortResult<{ text: string; truncated: boolean }>>;
}
