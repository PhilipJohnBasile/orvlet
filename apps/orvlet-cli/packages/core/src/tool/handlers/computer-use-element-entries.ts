import {
  ComputerUseFindElementsInputJsonSchema,
  ComputerUseFindElementsInputSchema,
  ComputerUseFindTextInputJsonSchema,
  ComputerUseFindTextInputSchema,
  ComputerUseHoverInputJsonSchema,
  ComputerUseHoverInputSchema,
  ComputerUsePerformActionInputJsonSchema,
  ComputerUsePerformActionInputSchema,
  ComputerUseReadTextInputJsonSchema,
  ComputerUseReadTextInputSchema,
  ComputerUseSelectOptionInputJsonSchema,
  ComputerUseSelectOptionInputSchema,
  ComputerUseSetValueInputJsonSchema,
  ComputerUseSetValueInputSchema,
  type ComputerUseOutput,
  type ComputerUsePerformableActionName,
} from "@orvlet/contracts";
import { COMPUTER_USE_TOOL_NAMES, isComputerUseTerminalApp } from "@orvlet/shared";
import type { ToolRuntimePermissionCapability } from "../types.js";
import { withActionReport } from "./computer-use-action-report.js";
import { withBackgroundReport } from "./computer-use-background-report.js";
import {
  type AppInput,
  type ComputerUseToolPolicy,
  APP_PERMISSION,
  appApproval,
  appTool,
  execute,
  failure,
} from "./computer-use-entry.js";
import { describeApp, formatElement, quote, type HelperApp, type HelperRect } from "./computer-use-format.js";

// Finding controls and on-screen text, element actions and hover (specs/computer-use.md, "Finding
// controls" and "Element actions"). find_elements and find_text only look at the app; hover moves
// the pointer; perform_action and set_value act through Accessibility without activating the app.

/** Text recognition may load Vision cold: Main waits up to 60 s, so the tool waits longer. */
const FIND_TEXT_TIMEOUT = { defaultMs: 90_000, maxMs: 90_000, allowCallOverride: false } as const;

function rect(frame: HelperRect | undefined): string {
  if (!frame) return "";
  return ` @${Math.round(frame.x)},${Math.round(frame.y)} ${Math.round(frame.width)}x${Math.round(frame.height)}`;
}

export function formatReadText(result: unknown, app: string): string {
  const value = (result ?? {}) as { app?: HelperApp; windowTitle?: string; lines?: string[]; truncated?: boolean };
  const lines = value.lines ?? [];
  const header = `${describeApp(value.app, app)}${value.windowTitle ? ` window ${quote(value.windowTitle)}` : ""}: ${lines.length} line(s) of text.`;
  const note = value.truncated ? "\nThe window has more text than was read." : "";
  return `${header}\n${lines.join("\n")}${note}`;
}

export function formatFoundElements(result: unknown, app: string, query: string | undefined, role: string | undefined): string {
  const value = (result ?? {}) as {
    app?: HelperApp;
    windowTitle?: string;
    coordinateSpace?: string;
    matches?: Parameters<typeof formatElement>[0][];
    matchCount?: number;
    scanned?: number;
    truncated?: boolean;
    unresponsive?: boolean;
  };
  const matches = value.matches ?? [];
  const wanted = [query ? `matching ${quote(query)}` : "", role ? `with role ${role}` : ""].filter(Boolean).join(" ");
  const header = `${describeApp(value.app, app)}${value.windowTitle ? ` window ${quote(value.windowTitle)}` : ""}: ${value.matchCount ?? matches.length} element(s) ${wanted} among ${value.scanned ?? 0} read.`;
  const lines = matches.map((element) => formatElement({ ...element, depth: 0 }));
  const notes: string[] = [];
  if ((value.matchCount ?? 0) > matches.length) notes.push(`Only the first ${matches.length} are listed; narrow the query or raise max_results.`);
  if (value.unresponsive) notes.push("The app stopped answering Accessibility during the search, so the list may be partial.");
  else if (value.truncated) notes.push("The window has more elements than were read; a control further down may be missing.");
  if (matches.length === 0) notes.push("No element matched. Try other words, drop the role, call computer_use_get_app_state, or computer_use_find_text to read on-screen text.");
  notes.push(`These indexes replace the ones from the previous app state. Frames are in ${value.coordinateSpace ?? "window coordinates"}.`);
  return [header, ...lines, ...notes].join("\n");
}

export function formatFoundText(result: unknown, app: string, query: string | undefined): string {
  const value = (result ?? {}) as {
    app?: HelperApp;
    windowTitle?: string;
    coordinateSpace?: string;
    lines?: Array<{ text: string; confidence?: number; frame?: HelperRect }>;
    recognizedLines?: number;
    matchCount?: number;
  };
  const lines = value.lines ?? [];
  const header = `On-screen text of ${describeApp(value.app, app)}${value.windowTitle ? ` window ${quote(value.windowTitle)}` : ""} (text recognition): ${
    query ? `${value.matchCount ?? lines.length} line(s) matching ${quote(query)} of ${value.recognizedLines ?? 0}` : `${value.recognizedLines ?? lines.length} line(s)`
  }.`;
  const body = lines.map((line) => `${quote(line.text)}${rect(line.frame)}${typeof line.confidence === "number" && line.confidence < 0.5 ? " (low confidence)" : ""}`);
  const notes: string[] = [];
  if ((value.matchCount ?? 0) > lines.length) notes.push(`Only the first ${lines.length} lines are listed.`);
  if (lines.length === 0) notes.push(query ? "No recognized line matched." : "No text was recognized in the window.");
  else notes.push(`Frames are in ${value.coordinateSpace ?? "window coordinates"}: click a line's centre with computer_use_click x and y. Recognized text can be misread; prefer element indexes when the control is in the app state.`);
  return [header, ...body, ...notes].join("\n");
}

export function createComputerUseElementEntries(policy: ComputerUseToolPolicy) {
  const findElements = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.findElements,
    description:
      'Find controls in an app\'s window by text and/or role without listing the whole tree, e.g. query "Save" role "button". Searches the full accessibility tree (up to 1500 elements) and returns only matches with element indexes you can click or act on next.',
    capability: "Search a Mac app's controls by text or role",
    inputSchema: ComputerUseFindElementsInputJsonSchema,
    runtimeInputSchema: ComputerUseFindElementsInputSchema,
    cancelMessage: "The search was cancelled",
    handler: async (input, context) => {
      const { app, query, role, max_results } = input as AppInput & { query?: string; role?: string; max_results?: number };
      const response = await execute(policy, context, {
        method: "findElements",
        app,
        ...(query ? { query } : {}),
        ...(role ? { role } : {}),
        ...(max_results ? { maxResults: max_results } : {}),
      });
      if ("errorCode" in response) return response;
      return { text: formatFoundElements(response.result, app, query, role), app, result: response.result } satisfies ComputerUseOutput;
    },
  });

  const findText = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.findText,
    description:
      "Read the text visible in an app's window by on-device text recognition, with each line's frame in window coordinates. Use it when computer_use_get_app_state does not show a control's text (canvas, web or custom views); works without image input. Needs Screen Recording.",
    capability: "Read the visible text of a Mac app window",
    inputSchema: ComputerUseFindTextInputJsonSchema,
    runtimeInputSchema: ComputerUseFindTextInputSchema,
    cancelMessage: "Reading the window text was cancelled",
    timeout: FIND_TEXT_TIMEOUT,
    handler: async (input, context) => {
      const { app, query, max_results } = input as AppInput & { query?: string; max_results?: number };
      const response = await execute(policy, context, {
        method: "findText",
        app,
        ...(query ? { query } : {}),
        ...(max_results ? { maxResults: max_results } : {}),
      });
      if ("errorCode" in response) return response;
      return { text: formatFoundText(response.result, app, query), app, result: response.result } satisfies ComputerUseOutput;
    },
  });

  const hover = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.hover,
    description:
      "Move the pointer over an element (element_index) or window x/y without clicking, to show a tooltip, hover menu or hover state. Brings the app to the front first.",
    capability: "Hover the pointer over a Mac app control",
    inputSchema: ComputerUseHoverInputJsonSchema,
    runtimeInputSchema: ComputerUseHoverInputSchema,
    cancelMessage: "The hover was cancelled",
    handler: async (input, context) => {
      const value = input as AppInput & { element_index?: number; x?: number; y?: number };
      if (value.element_index === undefined && (value.x === undefined || value.y === undefined)) {
        return failure("invalid_request", "Pass element_index or both x and y.");
      }
      const response = await execute(policy, context, {
        method: "moveMouse",
        app: value.app,
        ...(value.element_index !== undefined ? { elementIndex: value.element_index } : { x: value.x!, y: value.y! }),
      });
      if ("errorCode" in response) return response;
      const target = value.element_index !== undefined ? `element ${value.element_index}` : `(${value.x}, ${value.y})`;
      return {
        text: withActionReport(`Moved the pointer over ${target} in ${value.app}.`, value.app, response.result),
        app: value.app,
        result: response.result,
      } satisfies ComputerUseOutput;
    },
  });

  const performAction = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.performAction,
    description:
      "Perform one accessibility action on an element without activating the app or moving the pointer: show_menu (context menu), increment/decrement (sliders, steppers), confirm/cancel, press, pick, raise, scroll_to_visible or open. The element must list the action in its actions.",
    capability: "Perform an accessibility action on a Mac app control",
    inputSchema: ComputerUsePerformActionInputJsonSchema,
    runtimeInputSchema: ComputerUsePerformActionInputSchema,
    cancelMessage: "The action was cancelled",
    handler: async (input, context) => {
      const { app, element_index, action } = input as AppInput & { element_index: number; action: ComputerUsePerformableActionName };
      const response = await execute(policy, context, { method: "performAction", app, elementIndex: element_index, action });
      if ("errorCode" in response) return response;
      return {
        text: withBackgroundReport(`Performed ${action} on element ${element_index} in ${app}.`, app, response.result),
        app,
        result: response.result,
      } satisfies ComputerUseOutput;
    },
  });

  const setValue = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.setValue,
    description:
      "Set an element's whole value through Accessibility without typing or activating the app: the text of a text field, text area, combo box or search field, or the number of a slider or stepper. The value is read back to verify it. Secure fields are refused; into a terminal it asks every time.",
    capability: "Set the value of a Mac app control",
    inputSchema: ComputerUseSetValueInputJsonSchema,
    runtimeInputSchema: ComputerUseSetValueInputSchema,
    cancelMessage: "Setting the value was cancelled",
    // Setting a field's value is typing by another route: into a terminal it asks every time.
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
      const { app, element_index, value } = input as AppInput & { element_index: number; value: string };
      const response = await execute(policy, context, { method: "setValue", app, elementIndex: element_index, value });
      if ("errorCode" in response) return response;
      const result = response.result as { verified?: unknown; valueAfter?: unknown } | null;
      const verified = result?.verified === true;
      const summary = verified
        ? `Set the value of element ${element_index} in ${app}; reading it back shows the new value.`
        : `Set the value of element ${element_index} in ${app}, but reading it back shows ${
            typeof result?.valueAfter === "string" ? quote(result.valueAfter) : "no readable value"
          }: the app may have changed or rejected it. Check with computer_use_get_app_state, or click the field and type instead.`;
      return { text: withBackgroundReport(summary, app, response.result), app, result: response.result } satisfies ComputerUseOutput;
    },
  });

  const readText = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.readText,
    description:
      "Read all visible text of an app's front window in one call through Accessibility: labels and text, fields as `label: value`, toggles as `[x]`/`[ ]`, table rows as cells joined by ` | `. Faster than computer_use_get_app_state and needs no screenshot or Screen Recording. Secure fields are never read.",
    capability: "Read the text of a Mac app window",
    inputSchema: ComputerUseReadTextInputJsonSchema,
    runtimeInputSchema: ComputerUseReadTextInputSchema,
    cancelMessage: "Reading the window text was cancelled",
    handler: async (input, context) => {
      const { app, max_lines } = input as AppInput & { max_lines?: number };
      const response = await execute(policy, context, { method: "readText", app, ...(max_lines ? { maxLines: max_lines } : {}) });
      if ("errorCode" in response) return response;
      return { text: formatReadText(response.result, app), app, result: response.result } satisfies ComputerUseOutput;
    },
  });

  const selectOption = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.selectOption,
    description:
      "Choose an option of a popup, combo box, radio group, tab group, checkbox/switch or slider (element_index from computer_use_find_elements or computer_use_get_app_state) through Accessibility, without activating the app or moving the pointer, then read the control back to verify. Secure fields are refused.",
    capability: "Choose an option of a Mac app control",
    inputSchema: ComputerUseSelectOptionInputJsonSchema,
    runtimeInputSchema: ComputerUseSelectOptionInputSchema,
    cancelMessage: "Choosing the option was cancelled",
    handler: async (input, context) => {
      const { app, element_index, option } = input as AppInput & { element_index: number; option: string };
      const response = await execute(policy, context, { method: "selectOption", app, elementIndex: element_index, option });
      if ("errorCode" in response) return response;
      const result = response.result as { verified?: unknown; valueAfter?: unknown } | null;
      const summary =
        result?.verified === true
          ? `Chose ${quote(option)} on element ${element_index} in ${app}; reading it back confirms it.`
          : `Chose ${quote(option)} on element ${element_index} in ${app}, but reading it back shows ${
              typeof result?.valueAfter === "string" ? quote(result.valueAfter) : "no readable value"
            }: check with computer_use_read_text.`;
      return { text: withBackgroundReport(summary, app, response.result), app, result: response.result } satisfies ComputerUseOutput;
    },
  });

  return { findElements, findText, hover, performAction, setValue, readText, selectOption };
}
