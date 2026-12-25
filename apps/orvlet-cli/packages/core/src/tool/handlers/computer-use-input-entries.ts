import {
  ComputerUseClickInputJsonSchema,
  ComputerUseClickInputSchema,
  ComputerUseDragInputJsonSchema,
  ComputerUseDragInputSchema,
  ComputerUsePressKeyInputJsonSchema,
  ComputerUsePressKeyInputSchema,
  ComputerUseScrollInputJsonSchema,
  ComputerUseScrollInputSchema,
  ComputerUseTypeTextInputJsonSchema,
  ComputerUseTypeTextInputSchema,
  ComputerUseWaitInputJsonSchema,
  ComputerUseWaitInputSchema,
  type ComputerUseOutput,
} from "@orvlet/contracts";
import {
  classifyComputerUseAction,
  classifyComputerUseKey,
  isComputerUseTerminalApp,
  COMPUTER_USE_TOOL_NAMES,
} from "@orvlet/shared";
import type { ToolEntry, ToolRuntimePermissionCapability } from "../types.js";
import {
  type ComputerUseToolPolicy,
  type AppInput,
  failure,
  execute,
  APP_PERMISSION,
  readApp,
  appApproval,
  COMMON,
  appTool,
} from "./computer-use-entry.js";
import { withBackgroundReport } from "./computer-use-background-report.js";
import { withActionReport } from "./computer-use-action-report.js";
import { resolveDesktopCoordinateBoundary } from "./computer-use-coordinate-boundary.js";

export function createComputerUseInputEntries(policy: ComputerUseToolPolicy) {
  const click = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.click,
    description:
      "Click in an app: pass element_index from computer_use_get_app_state or computer_use_find_elements (preferred) or window x and y. Use click_count 2 for a double click, 3 for a triple click, button right for a context menu, and modifiers (cmd, shift, option, ctrl) to hold keys during the click. With background:true, pass only an indexed single left click without modifiers; AXPress runs without taking focus and unsupported controls fail. The result says which app is frontmost and where focus is afterwards.",
    capability: "Click inside a Mac app",
    inputSchema: ComputerUseClickInputJsonSchema,
    runtimeInputSchema: ComputerUseClickInputSchema,
    cancelMessage: "The click was cancelled",
    handler: async (input, context) => {
      const value = input as AppInput & {
        element_index?: number;
        x?: number;
        y?: number;
        button?: "left" | "right" | "middle";
        click_count?: number;
        modifiers?: Array<"cmd" | "shift" | "option" | "ctrl">;
        background?: boolean;
      };
      if (value.element_index === undefined && (value.x === undefined || value.y === undefined)) {
        return failure("invalid_request", "Pass element_index or both x and y.");
      }
      let resolvedX = value.x;
      let resolvedY = value.y;
      if (value.element_index === undefined && value.x !== undefined && value.y !== undefined) {
        const resolved = resolveDesktopCoordinateBoundary({
          x: value.x,
          y: value.y,
          coordinateSpace: policy.coordinateSpace,
          basis: policy.observedBasisByApp?.get(value.app),
        });
        if (!resolved.ok) return failure(resolved.code, resolved.message);
        resolvedX = resolved.x;
        resolvedY = resolved.y;
      }
      const response = await execute(policy, context, {
        method: "click",
        app: value.app,
        ...(value.element_index !== undefined ? { elementIndex: value.element_index } : {}),
        ...(resolvedX !== undefined ? { x: resolvedX } : {}),
        ...(resolvedY !== undefined ? { y: resolvedY } : {}),
        ...(value.button ? { button: value.button } : {}),
        ...(value.click_count ? { clickCount: value.click_count } : {}),
        ...(value.modifiers && value.modifiers.length > 0 ? { modifiers: value.modifiers } : {}),
        ...(value.background !== undefined ? { background: value.background } : {}),
      });
      if ("errorCode" in response) return response;
      const target =
        value.element_index !== undefined ? `element ${value.element_index}` : `(${value.x}, ${value.y})`;
      const held = value.modifiers && value.modifiers.length > 0 ? ` with ${value.modifiers.join("+")} held` : "";
      const summary = value.background === true
        ? `Pressed ${target} in ${value.app} in the background.`
        : `Clicked ${target} in ${value.app}${held}.`;
      return {
        text: withActionReport(withBackgroundReport(summary, value.app, response.result), value.app, response.result),
        app: value.app,
        result: response.result,
      } satisfies ComputerUseOutput;
    },
  });

  const typeText = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.typeText,
    description: "Type text into the focused control of an app. Click the target field first. With background:true and element_index, insert into that supported control's selected range without changing focus; unsupported fields fail.",
    capability: "Type text into a Mac app",
    inputSchema: ComputerUseTypeTextInputJsonSchema,
    runtimeInputSchema: ComputerUseTypeTextInputSchema,
    cancelMessage: "Typing was cancelled",
    // Text typed into a terminal can run commands: it asks every time, whatever the app rule,
    // the allowed-apps list or the permission mode (specs/computer-use.md).
    resolvePermissionCapability: (input): ToolRuntimePermissionCapability | undefined => {
      const app = (input as { app?: unknown } | null)?.app;
      if (typeof app !== "string" || !isComputerUseTerminalApp(app)) return undefined;
      return { permission: { ...APP_PERMISSION, riskLevel: "critical", alwaysAsk: true } };
    },
    prepareApproval: (input) => {
      const app = (input as { app?: unknown } | null)?.app;
      if (typeof app === "string" && isComputerUseTerminalApp(app)) return { gate: "ask" };
      return appApproval(policy)(input);
    },
    handler: async (input, context) => {
      const { app, text, background, element_index } = input as AppInput & {
        text: string; background?: boolean; element_index?: number;
      };
      const response = await execute(policy, context, { method: "typeText", app, text,
        ...(background !== undefined ? { background } : {}),
        ...(element_index !== undefined ? { elementIndex: element_index } : {}),
      });
      if ("errorCode" in response) return response;
      return { text: background
        ? withBackgroundReport(
            `Inserted ${text.length} characters into the selected range of element ${element_index} in ${app}.`,
            app,
            response.result,
          )
        : withActionReport(`Typed ${text.length} characters into ${app}.`, app, response.result), app, result: response.result } satisfies ComputerUseOutput;
    },
  });

  const pressKey = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.pressKey,
    description:
      'Press a key or shortcut in an app, e.g. "return", "escape", "tab", "down", "cmd+a", "cmd+s". With background:true, a non-Command key (for example tab, return or a letter) goes to the exact window from the latest computer_use_get_app_state without activating or raising the app. Shortcuts that quit, close, delete or force quit always ask the user first.',
    capability: "Press keys in a Mac app",
    inputSchema: ComputerUsePressKeyInputJsonSchema,
    runtimeInputSchema: ComputerUsePressKeyInputSchema,
    cancelMessage: "The key press was cancelled",
    // High-risk combos, and pasting into a terminal (it types whatever the clipboard holds), ask
    // every time.
    resolvePermissionCapability: (input): ToolRuntimePermissionCapability | undefined => {
      const key = (input as { key?: unknown } | null)?.key;
      if (typeof key !== "string") return undefined;
      if (classifyComputerUseAction(readApp(input), { method: "pressKey", key }) !== "high") return undefined;
      return { permission: { ...APP_PERMISSION, riskLevel: "critical", alwaysAsk: true } };
    },
    prepareApproval: (input) => {
      const key = (input as { key?: unknown } | null)?.key;
      if (typeof key === "string" && classifyComputerUseAction(readApp(input), { method: "pressKey", key }) !== "normal") {
        return { gate: "ask" };
      }
      return appApproval(policy)(input);
    },
    handler: async (input, context) => {
      const { app, key, repeat, background } = input as AppInput & { key: string; repeat?: number; background?: boolean };
      if (classifyComputerUseKey(key) === "stop-shortcut") {
        return failure("invalid_request", "That shortcut is reserved for the user to stop Computer Use.");
      }
      const times = repeat && repeat > 1 ? repeat : 1;
      const response = await execute(policy, context, { method: "pressKey", app, key,
        ...(times > 1 ? { repeatCount: times } : {}), ...(background !== undefined ? { background } : {}) });
      if ("errorCode" in response) return response;
      const pressed = times > 1 ? `Pressed ${key} ${times} times in ${app}.` : `Pressed ${key} in ${app}.`;
      return { text: background
        ? withBackgroundReport(pressed, app, response.result)
        : withActionReport(pressed, app, response.result), app, result: response.result } satisfies ComputerUseOutput;
    },
  });

  const scroll = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.scroll,
    description: "Scroll inside an app window, at an element, at window x/y, or at the window centre.",
    capability: "Scroll inside a Mac app",
    inputSchema: ComputerUseScrollInputJsonSchema,
    runtimeInputSchema: ComputerUseScrollInputSchema,
    cancelMessage: "Scrolling was cancelled",
    handler: async (input, context) => {
      const value = input as AppInput & {
        direction: "up" | "down" | "left" | "right";
        amount?: number;
        element_index?: number;
        x?: number;
        y?: number;
        modifiers?: Array<"cmd" | "shift" | "option" | "ctrl">;
      };
      const response = await execute(policy, context, {
        method: "scroll",
        app: value.app,
        direction: value.direction,
        ...(value.amount ? { amount: value.amount } : {}),
        ...(value.element_index !== undefined ? { elementIndex: value.element_index } : {}),
        ...(value.x !== undefined && value.y !== undefined ? { x: value.x, y: value.y } : {}),
        ...(value.modifiers && value.modifiers.length > 0 ? { modifiers: value.modifiers } : {}),
      });
      if ("errorCode" in response) return response;
      return { text: withActionReport(`Scrolled ${value.direction} in ${value.app}${value.modifiers?.length ? ` with ${value.modifiers.join("+")} held` : ""}.`, value.app, response.result), app: value.app, result: response.result } satisfies ComputerUseOutput;
    },
  });

  const drag = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.drag,
    description:
      "Drag with the left mouse button between two window coordinates of an app. The start must lie inside the app's window; the end may be outside it (drag-and-drop onto another app) but must be on a display, otherwise the drag is refused (drag_out_of_bounds) before anything moves.",
    capability: "Drag inside a Mac app",
    inputSchema: ComputerUseDragInputJsonSchema,
    runtimeInputSchema: ComputerUseDragInputSchema,
    cancelMessage: "The drag was cancelled",
    handler: async (input, context) => {
      const value = input as AppInput & { from_x: number; from_y: number; to_x: number; to_y: number };
      const response = await execute(policy, context, {
        method: "drag",
        app: value.app,
        fromX: value.from_x,
        fromY: value.from_y,
        toX: value.to_x,
        toY: value.to_y,
      });
      if ("errorCode" in response) return response;
      const droppedOutside = (response.result as { droppedInside?: unknown } | null)?.droppedInside === false;
      return {
        text: withActionReport(
          `Dragged from (${value.from_x}, ${value.from_y}) to (${value.to_x}, ${value.to_y}) in ${value.app}${droppedOutside ? "; the drop point is outside its window" : ""}.`,
          value.app,
          response.result,
        ),
        app: value.app,
        result: response.result,
      } satisfies ComputerUseOutput;
    },
  });

  const wait: ToolEntry = {
    ...COMMON,
    capability: "Wait briefly for an app to update",
    metadata: {
      name: COMPUTER_USE_TOOL_NAMES.wait,
      description: "Wait up to 10 seconds for an app to finish loading or animating.",
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      timeoutMs: 15_000,
      maxOutputBytes: 1_024,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    handler: async (input, context) => {
      const seconds = Math.min(10, Math.max(0.1, (input as { seconds: number }).seconds));
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, seconds * 1_000);
        context.abortSignal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      return { text: `Waited ${seconds} seconds.` } satisfies ComputerUseOutput;
    },
    inputSchema: ComputerUseWaitInputJsonSchema,
    runtimeInputSchema: ComputerUseWaitInputSchema,
    permission: {
      permission: "computer_use",
      reason: "Waiting has no side effects",
      riskLevel: "low",
      sideEffectScope: "none",
      needsApproval: false,
      patternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    timeout: { defaultMs: 15_000, maxMs: 15_000, allowCallOverride: false },
    cancellation: { supported: true, cleanup: "none", userVisibleMessage: "Waiting was cancelled" },
  };

  return { click, typeText, pressKey, scroll, drag, wait };
}
