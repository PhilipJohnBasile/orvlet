import type {
  ComputerUseBatchActionInput,
  ComputerUseBatchPortAction,
  ComputerUseOutput,
  ModelMessageContent,
} from "@orvlet/contracts";

export interface HelperRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface HelperWindow {
  title?: string;
  frame?: HelperRect;
  onScreen?: boolean;
}

export interface HelperApp {
  name?: string;
  bundleId?: string;
  pid?: number;
  active?: boolean;
  hidden?: boolean;
  windows?: HelperWindow[];
}

interface HelperElement {
  index: number;
  depth: number;
  role: string;
  subrole?: string;
  title?: string;
  value?: string;
  description?: string;
  identifier?: string;
  frame?: HelperRect;
  actions?: string[];
  enabled?: boolean;
  focused?: boolean;
}

export interface HelperScreenshot {
  mimeType: string;
  data: string;
  width: number;
  height: number;
}

export interface HelperAppState {
  snapshotId?: number;
  app?: HelperApp;
  windowTitle?: string;
  windowWidth?: number;
  windowHeight?: number;
  coordinateSpace?: string;
  elements?: HelperElement[];
  truncated?: boolean;
  /** The app stopped answering Accessibility requests during the read (specs/computer-use.md, "App state"). */
  unresponsive?: boolean;
  screenshot?: HelperScreenshot;
  screenshotError?: { code: string; message: string };
}

function stripAx(value: string): string {
  return value.startsWith("AX") ? value.slice(2) : value;
}

export function quote(text: string): string {
  return JSON.stringify(text);
}

export function describeApp(app: HelperApp | undefined, fallback: string): string {
  if (!app?.name) return fallback;
  return app.bundleId ? `${app.name} (${app.bundleId})` : app.name;
}

export function formatAppList(result: unknown): string {
  const apps = ((result as { apps?: HelperApp[] })?.apps ?? []).filter((app) => app.name);
  if (apps.length === 0) return "No apps with windows are running.";
  const lines = apps.map((app) => {
    const flags = [app.active ? "frontmost" : "", app.hidden ? "hidden" : ""].filter(Boolean);
    const windows = (app.windows ?? []).filter((window) => window.onScreen !== false);
    const windowText =
      windows.length === 0
        ? "no visible windows"
        : windows
            .slice(0, 5)
            .map((window) =>
              [
                window.title ? quote(window.title) : "untitled window",
                window.frame ? `${Math.round(window.frame.width)}x${Math.round(window.frame.height)}` : "",
              ]
                .filter(Boolean)
                .join(" "),
            )
            .join(", ");
    return `- ${describeApp(app, "unknown app")}${flags.length ? ` [${flags.join(", ")}]` : ""}: ${windowText}`;
  });
  return `Running apps:\n${lines.join("\n")}`;
}

export function formatElement(element: HelperElement): string {
  const parts = [`[${element.index}]`, stripAx(element.role)];
  if (element.subrole) parts.push(`(${stripAx(element.subrole)})`);
  if (element.title) parts.push(quote(element.title));
  if (element.value !== undefined) parts.push(`value=${quote(element.value)}`);
  if (element.description && element.description !== element.title) parts.push(`desc=${quote(element.description)}`);
  const actions = (element.actions ?? []).map(stripAx);
  if (actions.length) parts.push(`actions=${actions.join(",")}`);
  if (element.frame) {
    const { x, y, width, height } = element.frame;
    parts.push(`@${Math.round(x)},${Math.round(y)} ${Math.round(width)}x${Math.round(height)}`);
  }
  if (element.enabled === false) parts.push("disabled");
  if (element.focused === true) parts.push("focused");
  return `${"  ".repeat(Math.min(element.depth, 20))}${parts.join(" ")}`;
}

export function formatAppState(result: unknown, requestedApp: string): string {
  const state = (result ?? {}) as HelperAppState;
  const elements = state.elements ?? [];
  const header = [
    `App: ${describeApp(state.app, requestedApp)}`,
    `Window: ${state.windowTitle ? quote(state.windowTitle) : "untitled"}${
      state.windowWidth && state.windowHeight
        ? `, ${Math.round(state.windowWidth)}x${Math.round(state.windowHeight)}`
        : ""
    }`,
    `Coordinates: ${state.coordinateSpace ?? "window points"}. Element frames are @x,y width x height in that space.`,
    `Elements (${elements.length}${
      state.unresponsive
        ? ", partial: the app stopped answering accessibility requests; wait and read it again, or act on what is shown"
        : state.truncated
          ? ", truncated: raise max_elements or act on what is shown"
          : ""
    }):`,
  ];
  const note = state.screenshotError ? [`Screenshot unavailable: ${state.screenshotError.message}`] : [];
  return [...header, ...elements.map(formatElement), ...note].join("\n");
}

function withScreenshot(output: ComputerUseOutput): ModelMessageContent {
  if (!output.screenshot) return output.text;
  return [
    { type: "text", text: output.text },
    {
      type: "image",
      mediaType: output.screenshot.mimeType,
      dataUrl: `data:${output.screenshot.mimeType};base64,${output.screenshot.data}`,
      source: {
        id: "computer-use-screenshot",
        kind: "inline",
        mimeType: output.screenshot.mimeType,
        placeholder: "Computer Use screenshot",
      },
    },
  ];
}

export function formatModelContent(output: unknown): ModelMessageContent {
  const value = output as ComputerUseOutput;
  return withScreenshot({ ...value, text: value.text ?? "" });
}

// ── Results of the protocol version 2 methods ──

interface HelperDisplay {
  displayId: number;
  name?: string;
  frame?: HelperRect;
  scale?: number;
  main?: boolean;
}

export function formatDisplayList(result: unknown): string {
  const displays = (result as { displays?: HelperDisplay[] } | undefined)?.displays ?? [];
  if (displays.length === 0) return "No displays were reported.";
  const lines = displays.map((display) => {
    const frame = display.frame
      ? ` ${Math.round(display.frame.width)}x${Math.round(display.frame.height)} at ${Math.round(display.frame.x)},${Math.round(display.frame.y)}`
      : "";
    const scale = display.scale && display.scale !== 1 ? ` @${display.scale}x` : "";
    return `- [${display.displayId}] ${display.name ? quote(display.name) : "display"}${frame}${scale}${display.main ? " (main)" : ""}`;
  });
  return `Displays (global points, origin at the main display's top-left):\n${lines.join("\n")}`;
}

interface HelperMenuItem {
  title: string;
  enabled?: boolean;
  checked?: boolean;
  shortcut?: string;
  hasSubmenu?: boolean;
}

export function formatMenuItems(result: unknown, app: string): string {
  const value = (result ?? {}) as { path?: string[]; items?: HelperMenuItem[] };
  const items = value.items ?? [];
  const where = value.path && value.path.length > 0 ? `Menu ${value.path.join(" > ")}` : "Menu bar";
  if (items.length === 0) return `${where} of ${app} has no items.`;
  const lines = items.map((item) => {
    const flags = [
      item.checked ? "checked" : "",
      item.enabled === false ? "disabled" : "",
      item.hasSubmenu ? "submenu" : "",
    ].filter(Boolean);
    return `- ${quote(item.title)}${item.shortcut ? ` ${item.shortcut}` : ""}${flags.length ? ` (${flags.join(", ")})` : ""}`;
  });
  return `${where} of ${app}:\n${lines.join("\n")}`;
}

export function formatClipboardRead(result: unknown): string {
  const value = (result ?? {}) as { text?: string; characters?: number; truncated?: boolean; concealed?: boolean };
  if (value.concealed) {
    return "The clipboard holds content a password manager marked as concealed; it was not read.";
  }
  if (!value.text) return "The clipboard has no text.";
  const note = value.truncated ? ` (first ${value.text.length} of ${value.characters ?? "?"} characters)` : "";
  return `Clipboard text${note}:\n${value.text}`;
}

/** Tool input of one batch action → the port's action shape. */
export function toBatchPortAction(action: ComputerUseBatchActionInput): ComputerUseBatchPortAction {
  switch (action.action) {
    case "click":
      return {
        method: "click",
        ...(action.element_index !== undefined ? { elementIndex: action.element_index } : {}),
        ...(action.x !== undefined ? { x: action.x } : {}),
        ...(action.y !== undefined ? { y: action.y } : {}),
        ...(action.button ? { button: action.button } : {}),
        ...(action.click_count ? { clickCount: action.click_count } : {}),
        ...(action.modifiers && action.modifiers.length > 0 ? { modifiers: action.modifiers } : {}),
      };
    case "type_text":
      return { method: "typeText", text: action.text };
    case "press_key":
      return { method: "pressKey", key: action.key };
    case "scroll":
      return {
        method: "scroll",
        direction: action.direction,
        ...(action.amount ? { amount: action.amount } : {}),
        ...(action.element_index !== undefined ? { elementIndex: action.element_index } : {}),
        ...(action.x !== undefined && action.y !== undefined ? { x: action.x, y: action.y } : {}),
      };
    case "drag":
      return { method: "drag", fromX: action.from_x, fromY: action.from_y, toX: action.to_x, toY: action.to_y };
    case "select_menu_item":
      return { method: "selectMenuItem", path: action.path };
    case "wait":
      return { method: "wait", seconds: action.seconds };
  }
}

function describeBatchAction(action: ComputerUseBatchActionInput | undefined): string {
  if (!action) return "action";
  switch (action.action) {
    case "click":
      return action.element_index !== undefined ? `click element ${action.element_index}` : `click (${action.x}, ${action.y})`;
    case "type_text":
      return `type ${action.text.length} characters`;
    case "press_key":
      return `press ${action.key}`;
    case "scroll":
      return `scroll ${action.direction}`;
    case "drag":
      return `drag (${action.from_x}, ${action.from_y}) to (${action.to_x}, ${action.to_y})`;
    case "select_menu_item":
      return `choose ${action.path.join(" > ")}`;
    case "wait":
      return `wait ${action.seconds} s`;
  }
}

export function formatBatchResult(result: unknown, actions: readonly ComputerUseBatchActionInput[], app: string): string {
  const value = (result ?? {}) as { completed?: number; failedIndex?: number; error?: { code?: string; message?: string } };
  const completed = value.completed ?? 0;
  const lines = actions.slice(0, completed).map((action, index) => `${index + 1}. ${describeBatchAction(action)}: done`);
  if (value.error && value.failedIndex !== undefined) {
    lines.push(
      `${value.failedIndex + 1}. ${describeBatchAction(actions[value.failedIndex])}: failed [${value.error.code ?? "error"}] ${value.error.message ?? ""}`.trimEnd(),
    );
    const skipped = actions.length - value.failedIndex - 1;
    if (skipped > 0) lines.push(`The remaining ${skipped} action(s) did not run.`);
    return `Batch in ${app} stopped after ${completed} of ${actions.length} actions.\n${lines.join("\n")}`;
  }
  return `Batch in ${app}: all ${actions.length} actions done.\n${lines.join("\n")}`;
}

// ── Permission declarations ──
