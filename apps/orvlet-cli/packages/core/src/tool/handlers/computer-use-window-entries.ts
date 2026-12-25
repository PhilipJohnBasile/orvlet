import {
  ComputerUseListDisplaysInputJsonSchema,
  ComputerUseListDisplaysInputSchema,
  ComputerUseListMenuItemsInputJsonSchema,
  ComputerUseListMenuItemsInputSchema,
  ComputerUseMoveToDisplayInputJsonSchema,
  ComputerUseMoveToDisplayInputSchema,
  ComputerUseSetFullScreenInputJsonSchema,
  ComputerUseHighlightInputJsonSchema,
  ComputerUseHighlightInputSchema,
  ComputerUseSetFullScreenInputSchema,
  ComputerUseSelectMenuItemInputJsonSchema,
  ComputerUseSelectMenuItemInputSchema,
  ComputerUseZoomInputJsonSchema,
  ComputerUseZoomInputSchema,
  type ComputerUseOutput,
} from "@orvlet/contracts";
import { classifyComputerUseAction, COMPUTER_USE_TOOL_NAMES } from "@orvlet/shared";
import type { ToolEntry, ToolRuntimePermissionCapability } from "../types.js";
import { withBackgroundReport } from "./computer-use-background-report.js";
import {
  type ComputerUseToolPolicy,
  MAX_OUTPUT_BYTES,
  type AppInput,
  failure,
  supportsImages,
  execute,
  APP_PERMISSION,
  readApp,
  appApproval,
  COMMON,
  appTool,
} from "./computer-use-entry.js";
import {
  type HelperRect,
  type HelperApp,
  type HelperScreenshot,
  describeApp,
  formatDisplayList,
  formatMenuItems,
} from "./computer-use-format.js";

export function createComputerUseWindowEntries(policy: ComputerUseToolPolicy) {
  const listDisplays: ToolEntry = {
    ...COMMON,
    capability: "List the displays connected to this Mac",
    metadata: {
      name: COMPUTER_USE_TOOL_NAMES.listDisplays,
      description:
        "List the displays connected to this Mac (id, name, frame, main display). computer_use_list_apps shows which display each window is on; computer_use_move_to_display moves an app's window to another display.",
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
      const response = await execute(policy, context, { method: "listDisplays" });
      if ("errorCode" in response) return response;
      return { text: formatDisplayList(response.result), result: response.result } satisfies ComputerUseOutput;
    },
    inputSchema: ComputerUseListDisplaysInputJsonSchema,
    runtimeInputSchema: ComputerUseListDisplaysInputSchema,
    permission: {
      permission: "computer_use",
      reason: "Lists displays without controlling any app",
      riskLevel: "low",
      sideEffectScope: "none",
      needsApproval: false,
      patternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    cancellation: { supported: true, cleanup: "none", userVisibleMessage: "Listing displays was cancelled" },
  };

  const moveToDisplay = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.moveToDisplay,
    description:
      "Move an app's front window to another display (display_id from computer_use_list_displays). Afterwards call computer_use_get_app_state again: earlier coordinates and element indexes no longer apply.",
    capability: "Move a Mac app's window to another display",
    inputSchema: ComputerUseMoveToDisplayInputJsonSchema,
    runtimeInputSchema: ComputerUseMoveToDisplayInputSchema,
    cancelMessage: "Moving the window was cancelled",
    handler: async (input, context) => {
      const { app, display_id } = input as AppInput & { display_id: number };
      const response = await execute(policy, context, { method: "moveWindowToDisplay", app, displayId: display_id });
      if ("errorCode" in response) return response;
      return {
        text: `Moved the window of ${app} to display ${display_id}. Call computer_use_get_app_state before the next action.`,
        app,
        result: response.result,
      } satisfies ComputerUseOutput;
    },
  });

  const setFullScreen = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.setFullScreen,
    description:
      "Enter (full_screen true) or leave (false) macOS full screen for an app's front window, like the green window button. Afterwards call computer_use_get_app_state again: earlier coordinates and element indexes no longer apply.",
    capability: "Put a Mac app's window into or out of full screen",
    inputSchema: ComputerUseSetFullScreenInputJsonSchema,
    runtimeInputSchema: ComputerUseSetFullScreenInputSchema,
    cancelMessage: "Changing full screen was cancelled",
    handler: async (input, context) => {
      const { app, full_screen } = input as AppInput & { full_screen: boolean };
      const response = await execute(policy, context, { method: "setFullScreen", app, fullScreen: full_screen });
      if ("errorCode" in response) return response;
      const result = response.result as { performed?: unknown; fullScreen?: unknown } | null;
      const now = result?.fullScreen === true ? "in full screen" : "not in full screen";
      const text =
        result?.performed === "none"
          ? `The window of ${app} was already ${now}.`
          : `The window of ${app} is now ${now}. Call computer_use_get_app_state before the next action.`;
      return { text, app, result: response.result } satisfies ComputerUseOutput;
    },
  });

  // Teach mode (specs/computer-use.md, "Teach mode"): an outline and a note, never input.
  const highlight = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.highlight,
    description:
      "Teach mode: outline one control with a short instruction so the user can do this step themselves; this call sends no input. Give element_index from computer_use_get_app_state, or x, y, width and height in window coordinates. Then call computer_use_wait while the user acts and computer_use_get_app_state to verify. Do not move to the next step until the current step is visibly confirmed. If it is incomplete or unclear, explain what remains and keep teaching this step; if the change cannot be observed, ask the user. Re-highlight the current step when needed. The highlight lasts 60 seconds by default; refresh the same step if the user needs longer. clear: true removes the outline.",
    capability: "Outline a control of a Mac app with a note, without sending input",
    inputSchema: ComputerUseHighlightInputJsonSchema,
    runtimeInputSchema: ComputerUseHighlightInputSchema,
    cancelMessage: "The highlight was cancelled",
    handler: async (input, context) => {
      const value = input as AppInput & {
        element_index?: number;
        x?: number;
        y?: number;
        width?: number;
        height?: number;
        text: string;
        seconds?: number;
        clear?: boolean;
      };
      if (!value.clear && value.element_index === undefined && (value.x === undefined || value.y === undefined || value.width === undefined || value.height === undefined)) {
        return { result: false, errorCode: 1, message: "Pass element_index, or x, y, width and height." } as never;
      }
      const response = await execute(policy, context, {
        method: "highlight",
        app: value.app,
        ...(value.element_index !== undefined ? { elementIndex: value.element_index } : {}),
        ...(value.x !== undefined ? { x: value.x } : {}),
        ...(value.y !== undefined ? { y: value.y } : {}),
        ...(value.width !== undefined ? { width: value.width } : {}),
        ...(value.height !== undefined ? { height: value.height } : {}),
        text: value.text,
        ...(value.seconds !== undefined ? { seconds: value.seconds } : {}),
        ...(value.clear ? { clear: true } : {}),
      });
      if ("errorCode" in response) return response;
      const resolved = response.result as { windowMoved?: unknown; element?: { role?: unknown; label?: unknown } } | undefined;
      const windowMoved = resolved?.windowMoved === true;
      // What was outlined (specs/computer-use.md, "Teach mode"): lets the model catch a wrong index.
      const outlined =
        value.element_index !== undefined && typeof resolved?.element?.role === "string"
          ? ` Outlined element ${value.element_index}: ${resolved.element.role}${
              typeof resolved.element.label === "string" ? ` ${JSON.stringify(resolved.element.label)}` : " (no label)"
            }. If that is not the control your note describes, call computer_use_get_app_state and highlight the right one.`
          : "";
      return {
        text: value.clear
          ? `Removed the highlight in ${value.app}.`
          : `Highlighted it in ${value.app} with "${value.text}".${outlined} Nothing was clicked: call computer_use_wait while the user acts, then computer_use_get_app_state. Do not continue until this step is visibly confirmed. If it is incomplete or unclear, explain what remains and re-highlight this step when needed; if the change cannot be observed, ask the user.${
              windowMoved
                ? " The window moved since your last computer_use_get_app_state: the outline follows the window, but coordinates and element frames from that state are out of date, so read the app again before using them."
                : ""
            }`,
        app: value.app,
        result: response.result,
      } satisfies ComputerUseOutput;
    },
  });

  const listMenuItems = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.listMenuItems,
    description:
      'List an app\'s menus: without path the menu bar (File, Edit, …), with a path such as ["File"] the items of that menu (title, enabled, checked, shortcut, submenu).',
    capability: "Read the menus of a Mac app",
    inputSchema: ComputerUseListMenuItemsInputJsonSchema,
    runtimeInputSchema: ComputerUseListMenuItemsInputSchema,
    cancelMessage: "Reading the menus was cancelled",
    handler: async (input, context) => {
      const { app, path } = input as AppInput & { path?: string[] };
      const response = await execute(policy, context, {
        method: "listMenuItems",
        app,
        ...(path && path.length > 0 ? { path } : {}),
      });
      if ("errorCode" in response) return response;
      return { text: formatMenuItems(response.result, app), app, result: response.result } satisfies ComputerUseOutput;
    },
  });

  const selectMenuItem = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.selectMenuItem,
    description:
      'Choose a menu item by its path from the menu bar, e.g. ["File", "Export as PDF…"] or ["Format", "Font", "Bold"]. Items that quit, close, delete or log out always ask the user first.',
    capability: "Choose a menu item in a Mac app",
    inputSchema: ComputerUseSelectMenuItemInputJsonSchema,
    runtimeInputSchema: ComputerUseSelectMenuItemInputSchema,
    cancelMessage: "Choosing the menu item was cancelled",
    resolvePermissionCapability: (input): ToolRuntimePermissionCapability | undefined => {
      const path = (input as { path?: unknown } | null)?.path;
      if (classifyComputerUseAction(readApp(input), { method: "selectMenuItem", path }) === "normal") return undefined;
      return { permission: { ...APP_PERMISSION, riskLevel: "critical", alwaysAsk: true } };
    },
    prepareApproval: (input) => {
      const path = (input as { path?: unknown } | null)?.path;
      if (classifyComputerUseAction(readApp(input), { method: "selectMenuItem", path }) !== "normal") return { gate: "ask" };
      return appApproval(policy)(input);
    },
    handler: async (input, context) => {
      const { app, path } = input as AppInput & { path: string[] };
      const response = await execute(policy, context, { method: "selectMenuItem", app, path });
      if ("errorCode" in response) return response;
      const chosen = (response.result as { path?: string[] } | undefined)?.path ?? path;
      return {
        text: withBackgroundReport(`Chose ${chosen.join(" > ")} in ${app}.`, app, response.result),
        app,
        result: response.result,
      } satisfies ComputerUseOutput;
    },
  });

  const zoom = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.zoom,
    description:
      "See one region of an app's window in more detail: x, y, width and height in window coordinates (from the latest state or screenshot). Positions inside the zoomed image are not click coordinates; keep using window coordinates.",
    capability: "Capture a region of an app window at higher resolution",
    inputSchema: ComputerUseZoomInputJsonSchema,
    runtimeInputSchema: ComputerUseZoomInputSchema,
    cancelMessage: "The zoom was cancelled",
    handler: async (input, context) => {
      const value = input as AppInput & { x: number; y: number; width: number; height: number };
      if (!supportsImages(context)) {
        return failure("images_unsupported", "The current model cannot read images; use computer_use_get_app_state instead.");
      }
      const response = await execute(policy, context, {
        method: "zoom",
        app: value.app,
        x: value.x,
        y: value.y,
        width: value.width,
        height: value.height,
      });
      if ("errorCode" in response) return response;
      const result = response.result as { region?: HelperRect; screenshot?: HelperScreenshot; app?: HelperApp };
      if (!result?.screenshot) return failure("screenshot_failed", "No image was returned.");
      const region = result.region ?? { x: value.x, y: value.y, width: value.width, height: value.height };
      return {
        text: `Zoomed image ${result.screenshot.width}x${result.screenshot.height}px of the region @${Math.round(region.x)},${Math.round(region.y)} ${Math.round(region.width)}x${Math.round(region.height)} (window coordinates) of ${describeApp(result.app, value.app)}. Positions in this image are not click coordinates.`,
        app: result.app?.name ?? value.app,
        screenshot: result.screenshot,
      } satisfies ComputerUseOutput;
    },
  });

  return { listDisplays, moveToDisplay, setFullScreen, highlight, listMenuItems, selectMenuItem, zoom };
}
