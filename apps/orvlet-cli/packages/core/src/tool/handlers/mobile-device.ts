// ============================================================
// IosSimulator / AndroidEmulator tools (specs/device-tools.md)
// ============================================================
//
// Built-in tools that drive the simulators and emulators the user already installed. The handler
// validates input and formats results; every process runs behind MobileDevicePort. Read actions
// (list, screenshot, logs) never ask. Control actions ask, can be always-allowed per device, and
// are not skipped by Full access (`fullAccessAsks`).

import {
  AndroidEmulatorInputJsonSchema,
  AndroidEmulatorInputSchema,
  IosSimulatorInputJsonSchema,
  IosSimulatorInputSchema,
  MobileDeviceToolOutputJsonSchema,
  MobileDeviceToolOutputSchema,
  type MobileDevicePort,
  type MobileDeviceToolOutput,
  type ModelMessageContent,
  type PermissionRuleValue,
  type ToolPermissionSpec,
} from "@orvlet/contracts";
import {
  ANDROID_EMULATOR_TOOL_NAME,
  IOS_SIMULATOR_TOOL_NAME,
  MOBILE_DEVICE_READ_ACTIONS,
  mobileDeviceRuleContent,
  normalizeMobileDeviceRuleContent,
  type MobileDeviceAction,
  type MobileDevicePlatform,
} from "@orvlet/shared/mobile-devices";
import type {
  ToolEntry,
  ToolInputValidationResult,
  ToolPermissionRulePolicy,
  ToolRuntimePermissionCapability,
} from "../types.js";
import { MOBILE_DEVICE_MAX_OUTPUT_BYTES, runMobileDeviceAction, validateMobileDeviceInput, type MobileDeviceToolState } from "./mobile-device-actions.js";

const INVALID_INPUT_CODE = 1;

const IOS_DESCRIPTION = [
  "Control iOS simulators on this Mac with simctl: list, boot, install a built .app, launch or terminate an app by bundle id, open a URL or deep link, take a screenshot, tap, swipe, type, read the log, shut down.",
  "Typical flow: list → boot (device = UDID) → install (app_path) → launch (bundle_id) → screenshot → tap/swipe/type using coordinates from that screenshot → screenshot again to check.",
  "Only simulators: pass the UDID from list, never a name or \"booted\". Tap/swipe/type need axe or idb installed; list says whether they are available.",
].join(" ");

const ANDROID_DESCRIPTION = [
  "Control Android emulators with adb: list, boot an AVD, install an .apk, launch or stop an app by package, open a URL or deep link, take a screenshot, tap, swipe, type, press keys, read logcat, shut down.",
  "Typical flow: list → boot (avd) → install (app_path, device = serial) → launch (package) → screenshot → tap/swipe/type using coordinates from that screenshot → screenshot again to check.",
  "Only emulators: device is the serial from list (emulator-5554). Physical devices are not supported.",
].join(" ");

const CONTROL_PERMISSION: ToolPermissionSpec = {
  permission: "mobile_device",
  // Diagnostic only; the desktop shows its own prompt naming the device and the action.
  reason: "Controls a simulator or emulator on this computer",
  riskLevel: "high",
  sideEffectScope: "system",
  needsApproval: true,
  patternSources: ["input"],
  alwaysAllowPatternSources: ["input"],
  denyPriority: "beforeAsk",
  fullAccessAsks: true,
};

function actionOf(input: unknown): MobileDeviceAction | undefined {
  const action = (input as { action?: unknown } | null)?.action;
  return typeof action === "string" ? (action as MobileDeviceAction) : undefined;
}

/** Read actions do not ask and are allowed in plan mode; control actions keep the tool's spec. */
export function resolveMobileDevicePermissionCapability(input: unknown): ToolRuntimePermissionCapability | undefined {
  const action = actionOf(input);
  if (action === undefined || !MOBILE_DEVICE_READ_ACTIONS.has(action)) return undefined;
  return {
    readOnly: true,
    destructive: false,
    needsApproval: false,
    riskLevel: "low",
    sideEffectScope: "none",
    permission: { permission: "read", needsApproval: false, riskLevel: "low", sideEffectScope: "none" },
  };
}

/** A rule's content names one device; a rule without content covers every device of the tool. */
export function resolveMobileDeviceRulePolicy(platform: MobileDevicePlatform, toolName: string) {
  return (input: unknown): ToolPermissionRulePolicy => {
    const device = mobileDeviceRuleContent(platform, input);
    return {
      evaluateRules: (_behavior, rules: readonly PermissionRuleValue[]) =>
        rules.some(
          (rule) =>
            !rule.ruleContent || (device !== undefined && normalizeMobileDeviceRuleContent(rule.ruleContent) === device),
        ),
      suggestedPermissionUpdates: device
        ? [{ type: "addRules", behavior: "allow", rules: [{ toolName, ruleContent: device }] }]
        : [],
    };
  };
}

function formatModelContent(output: unknown): ModelMessageContent {
  const value = output as MobileDeviceToolOutput;
  if (!value.screenshot) return value.text ?? "";
  return [
    { type: "text", text: value.text },
    {
      type: "image",
      mediaType: value.screenshot.mimeType,
      dataUrl: `data:${value.screenshot.mimeType};base64,${value.screenshot.data}`,
      source: {
        id: "mobile-device-screenshot",
        kind: "inline",
        mimeType: value.screenshot.mimeType,
        placeholder: "Device screenshot",
      },
    },
  ];
}

function timeoutFor(input: unknown): number {
  const action = actionOf(input);
  if (action === "boot" || action === "install") return 200_000;
  if (action === "logs") {
    const seconds = (input as { seconds?: unknown }).seconds;
    return ((typeof seconds === "number" ? seconds : 5) + 20) * 1_000;
  }
  return 45_000;
}

function createEntry(port: MobileDevicePort, platform: MobileDevicePlatform, state: MobileDeviceToolState): ToolEntry {
  const ios = platform === "ios";
  const name = ios ? IOS_SIMULATOR_TOOL_NAME : ANDROID_EMULATOR_TOOL_NAME;
  return {
    capability: ios ? "Control iOS simulators" : "Control Android emulators",
    metadata: {
      name,
      description: ios ? IOS_DESCRIPTION : ANDROID_DESCRIPTION,
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      timeoutMs: 45_000,
      maxOutputBytes: MOBILE_DEVICE_MAX_OUTPUT_BYTES,
      sideEffectScope: "system",
      riskLevel: "high",
      needsApproval: true,
    },
    handler: async (input, context) => {
      const parsed = (ios ? IosSimulatorInputSchema : AndroidEmulatorInputSchema).parse(input);
      return runMobileDeviceAction(port, platform, parsed, context, state);
    },
    validateInput: (input): ToolInputValidationResult => {
      const message = validateMobileDeviceInput(platform, input, port);
      return message ? { result: false, errorCode: INVALID_INPUT_CODE, message } : { result: true };
    },
    resolvePermissionCapability: resolveMobileDevicePermissionCapability,
    resolvePermissionRulePolicy: resolveMobileDeviceRulePolicy(platform, name),
    resolveTimeoutBudgetMs: timeoutFor,
    formatModelContent,
    inputSchema: ios ? IosSimulatorInputJsonSchema : AndroidEmulatorInputJsonSchema,
    runtimeInputSchema: ios ? IosSimulatorInputSchema : AndroidEmulatorInputSchema,
    outputSchema: MobileDeviceToolOutputJsonSchema,
    runtimeOutputSchema: MobileDeviceToolOutputSchema,
    permission: CONTROL_PERMISSION,
    resultBudget: {
      maxInlineBytes: MOBILE_DEVICE_MAX_OUTPUT_BYTES,
      maxModelBytes: MOBILE_DEVICE_MAX_OUTPUT_BYTES,
      strategy: "truncate",
      preview: { maxBytes: MOBILE_DEVICE_MAX_OUTPUT_BYTES, direction: "head" },
    },
    timeout: { defaultMs: 45_000, maxMs: 200_000, allowCallOverride: false },
    cancellation: { supported: true, cleanup: "bestEffort", userVisibleMessage: "The device action was cancelled" },
    trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
  };
}

/** One entry per platform whose tools were detected; none when nothing is installed. */
export function createMobileDeviceToolEntries(port: MobileDevicePort): ToolEntry[] {
  const availability = port.availability();
  const state: MobileDeviceToolState = { inputUnitsPerPixel: new Map() };
  const entries: ToolEntry[] = [];
  if (availability.ios) entries.push(createEntry(port, "ios", state));
  if (availability.android) entries.push(createEntry(port, "android", state));
  return entries;
}
