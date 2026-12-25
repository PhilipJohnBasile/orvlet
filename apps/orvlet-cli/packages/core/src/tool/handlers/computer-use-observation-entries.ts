import {
  ComputerUseGetAppStateInputJsonSchema,
  ComputerUseGetAppStateInputSchema,
  ComputerUseListAppsInputJsonSchema,
  ComputerUseListAppsInputSchema,
  ComputerUseOpenAppInputJsonSchema,
  ComputerUseOpenAppInputSchema,
  ComputerUseScreenshotInputJsonSchema,
  ComputerUseScreenshotInputSchema,
  ComputerUseGroundTargetInputJsonSchema,
  ComputerUseGroundTargetInputSchema,
  type ComputerUseOutput,
} from "@orvlet/contracts";
import { groundComputerUseTarget } from "./computer-use-grounding.js";
import { COMPUTER_USE_TOOL_NAMES } from "@orvlet/shared";
import type { ToolEntry } from "../types.js";
import {
  type ComputerUseToolPolicy,
  MAX_OUTPUT_BYTES,
  type AppInput,
  failure,
  supportsImages,
  execute,
  COMMON,
  appTool,
  WORKFLOW_GUIDANCE,
} from "./computer-use-entry.js";
import {
  type HelperApp,
  type HelperScreenshot,
  type HelperAppState,
  quote,
  describeApp,
  formatAppList,
  formatAppState,
} from "./computer-use-format.js";

export function createComputerUseObservationEntries(policy: ComputerUseToolPolicy) {
  const listApps: ToolEntry = {
    ...COMMON,
    capability: "List the apps running on this Mac and their windows",
    metadata: {
      name: COMPUTER_USE_TOOL_NAMES.listApps,
      description: `List the apps running on this Mac with their windows. ${WORKFLOW_GUIDANCE}`,
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      timeoutMs: 30_000,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    handler: async (_input, context) => {
      const response = await execute(policy, context, { method: "listApps" });
      if ("errorCode" in response) return response;
      const result = response.result;
      return { text: formatAppList(result), result } satisfies ComputerUseOutput;
    },
    inputSchema: ComputerUseListAppsInputJsonSchema,
    runtimeInputSchema: ComputerUseListAppsInputSchema,
    permission: {
      permission: "computer_use",
      reason: "Lists running apps and window titles without controlling them",
      riskLevel: "low",
      sideEffectScope: "none",
      needsApproval: false,
      patternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    cancellation: { supported: true, cleanup: "none", userVisibleMessage: "Listing apps was cancelled" },
  };

  const openApp = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.openApp,
    description: "Open an app on this Mac (or bring it to the front if it is running) and wait for its window.",
    capability: "Launch or activate a Mac app",
    inputSchema: ComputerUseOpenAppInputJsonSchema,
    runtimeInputSchema: ComputerUseOpenAppInputSchema,
    cancelMessage: "Opening the app was cancelled",
    handler: async (input, context) => {
      const { app } = input as AppInput;
      const response = await execute(policy, context, { method: "openApp", app });
      if ("errorCode" in response) return response;
      const opened = response.result as HelperApp;
      return {
        text: `Opened ${describeApp(opened, app)}. Call computer_use_get_app_state to see its window.`,
        app: opened?.name ?? app,
        result: response.result,
      } satisfies ComputerUseOutput;
    },
  });

  const getAppState = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.getAppState,
    description: `Read the focused window of an app: its accessibility elements (index, role, title, value, actions, frame) and, when you can see images, a screenshot. Element indexes are valid until the next call for this app. ${WORKFLOW_GUIDANCE}`,
    capability: "Read the accessibility tree and a screenshot of an app window",
    inputSchema: ComputerUseGetAppStateInputJsonSchema,
    runtimeInputSchema: ComputerUseGetAppStateInputSchema,
    cancelMessage: "Reading the app state was cancelled",
    handler: async (input, context) => {
      const { app, max_elements } = input as AppInput & { max_elements?: number };
      const images = supportsImages(context);
      const response = await execute(policy, context, {
        method: "getAppState",
        app,
        screenshot: images,
        ...(max_elements ? { maxElements: max_elements } : {}),
      });
      if ("errorCode" in response) return response;
      const state = response.result as HelperAppState;
      const { screenshot, ...rest } = state ?? {};
      return {
        text: formatAppState(state, app),
        app: state?.app?.name ?? app,
        ...(images && screenshot ? { screenshot } : {}),
        result: rest,
      } satisfies ComputerUseOutput;
    },
  });

  const groundTarget = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.groundTarget,
    description: "Suggest the location of one visible control in a named app window using the task's selected local vision model, or else a configured image-capable model on this Mac. Use when accessibility geometry is unavailable. The result describes the captured screenshot and never clicks or authorizes input; obtain fresh app state before acting on a changed window.",
    capability: "Suggest a target location from an approved app-window screenshot",
    inputSchema: ComputerUseGroundTargetInputJsonSchema,
    runtimeInputSchema: ComputerUseGroundTargetInputSchema,
    cancelMessage: "Locating the app control was cancelled",
    handler: (input, context) => groundComputerUseTarget(input, context,
      (app) => execute(policy, context, { method: "screenshot", app })),
  });

  const screenshot = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.screenshot,
    description:
      "Take a screenshot of an app's front window. Positions in the image are window coordinates for computer_use_click, computer_use_scroll and computer_use_drag.",
    capability: "Capture a screenshot of one app window",
    inputSchema: ComputerUseScreenshotInputJsonSchema,
    runtimeInputSchema: ComputerUseScreenshotInputSchema,
    cancelMessage: "The screenshot was cancelled",
    handler: async (input, context) => {
      const { app } = input as AppInput;
      if (!supportsImages(context)) {
        return failure("images_unsupported", "The current model cannot read images; use computer_use_get_app_state instead.");
      }
      const response = await execute(policy, context, { method: "screenshot", app });
      if ("errorCode" in response) return response;
      const result = response.result as { app?: HelperApp; windowTitle?: string; coordinateSpace?: string; screenshot?: HelperScreenshot };
      if (!result?.screenshot) return failure("screenshot_failed", "No screenshot was returned.");
      return {
        text: `Screenshot ${result.screenshot.width}x${result.screenshot.height}px of ${describeApp(result.app, app)}${result.windowTitle ? ` window ${quote(result.windowTitle)}` : ""}. Coordinates: ${result.coordinateSpace ?? "screenshot pixels"}.`,
        app: result.app?.name ?? app,
        screenshot: result.screenshot,
      } satisfies ComputerUseOutput;
    },
  });

  return { listApps, openApp, getAppState, groundTarget, screenshot };
}
