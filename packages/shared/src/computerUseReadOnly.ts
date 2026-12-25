/**
 * Computer Use tool names and per-app access lists (specs/computer-use.md): app-name
 * normalization, the allowed-apps match, and the read-only-apps level (row 900). Kept apart so
 * computerUse.ts stays within the file size limit; re-exported by computerUse.ts.
 */

export const COMPUTER_USE_TOOL_NAMES = {
  listApps: "computer_use_list_apps",
  openApp: "computer_use_open_app",
  getAppState: "computer_use_get_app_state",
  screenshot: "computer_use_screenshot",
  groundTarget: "computer_use_ground_target",
  click: "computer_use_click",
  typeText: "computer_use_type_text",
  pressKey: "computer_use_press_key",
  scroll: "computer_use_scroll",
  drag: "computer_use_drag",
  wait: "computer_use_wait",
  listDisplays: "computer_use_list_displays",
  moveToDisplay: "computer_use_move_to_display",
  setFullScreen: "computer_use_set_full_screen",
  highlight: "computer_use_highlight",
  listMenuItems: "computer_use_list_menu_items",
  selectMenuItem: "computer_use_select_menu_item",
  zoom: "computer_use_zoom",
  batch: "computer_use_batch",
  clipboardRead: "computer_use_clipboard_read",
  clipboardWrite: "computer_use_clipboard_write",
  findElements: "computer_use_find_elements",
  findText: "computer_use_find_text",
  hover: "computer_use_hover",
  performAction: "computer_use_perform_action",
  setValue: "computer_use_set_value",
  readText: "computer_use_read_text",
  selectOption: "computer_use_select_option",
} as const;

export type ComputerUseToolName = (typeof COMPUTER_USE_TOOL_NAMES)[keyof typeof COMPUTER_USE_TOOL_NAMES];

const COMPUTER_USE_TOOL_NAME_SET: ReadonlySet<string> = new Set(Object.values(COMPUTER_USE_TOOL_NAMES));

export function isComputerUseToolName(name: string): name is ComputerUseToolName {
  return COMPUTER_USE_TOOL_NAME_SET.has(name);
}

/** Tool names whose actions only look at an app (`groundTarget` never acts; `wait` has no app). */
const COMPUTER_USE_READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  COMPUTER_USE_TOOL_NAMES.listApps,
  COMPUTER_USE_TOOL_NAMES.getAppState,
  COMPUTER_USE_TOOL_NAMES.screenshot,
  COMPUTER_USE_TOOL_NAMES.groundTarget,
  COMPUTER_USE_TOOL_NAMES.wait,
  COMPUTER_USE_TOOL_NAMES.listDisplays,
  COMPUTER_USE_TOOL_NAMES.listMenuItems,
  COMPUTER_USE_TOOL_NAMES.zoom,
  COMPUTER_USE_TOOL_NAMES.highlight,
  COMPUTER_USE_TOOL_NAMES.findElements,
  COMPUTER_USE_TOOL_NAMES.findText,
  COMPUTER_USE_TOOL_NAMES.readText,
]);

export function isComputerUseReadOnlyTool(name: string): boolean {
  return COMPUTER_USE_READ_ONLY_TOOL_NAMES.has(name);
}

/** Normalized app argument used as permission rule content and for allowed-app matching. */
export function normalizeComputerUseApp(app: string): string {
  const trimmed = app.trim().toLowerCase();
  return trimmed.endsWith(".app") ? trimmed.slice(0, -4) : trimmed;
}

/** Whether `app` matches an entry of the allowed-apps list (name or bundle id, case-insensitive). */
export function isComputerUseAppAllowed(app: string, allowedApps: readonly string[]): boolean {
  const normalized = normalizeComputerUseApp(app);
  return normalized.length > 0 && allowedApps.some((entry) => normalizeComputerUseApp(entry) === normalized);
}

/** Whether `app` matches an entry of the read-only-apps list (name or bundle id, case-insensitive). */
export function isComputerUseAppReadOnly(app: string, readOnlyApps: readonly string[]): boolean {
  return isComputerUseAppAllowed(app, readOnlyApps);
}

export type ComputerUseAppAccess = "read-only" | "always" | "ask";

/**
 * How Computer Use may approach `app` (specs/computer-use.md, row 900). Read-only wins over
 * always-allowed, so an app listed in both places can only be looked at (fail closed).
 */
export function classifyComputerUseAppAccess(
  app: string,
  allowedApps: readonly string[],
  readOnlyApps: readonly string[],
): ComputerUseAppAccess {
  if (isComputerUseAppReadOnly(app, readOnlyApps)) return "read-only";
  if (isComputerUseAppAllowed(app, allowedApps)) return "always";
  return "ask";
}

/**
 * Command methods that only look at an app and never send input (specs/computer-use.md, row 900).
 * `highlight` draws an overlay in Main and sends nothing to the app. Everything else, `batch`
 * included, drives the app and is refused on a read-only app.
 */
const COMPUTER_USE_READ_ONLY_METHODS: ReadonlySet<string> = new Set([
  "listApps",
  "getAppState",
  "screenshot",
  "listDisplays",
  "listMenuItems",
  "zoom",
  "highlight",
  "findElements",
  "findText",
  "readText",
]);

export function isComputerUseReadOnlyMethod(method: string): boolean {
  return COMPUTER_USE_READ_ONLY_METHODS.has(method);
}

/**
 * The `app_read_only` refusal for `command` under the read-only-apps list, or null. Judged from
 * the app the command names; Main judges again from the resolved app (specs/computer-use.md).
 */
export function computerUseReadOnlyRefusal(
  command: { method: string; app?: string },
  readOnlyApps: readonly string[],
): { code: string; message: string } | null {
  if (isComputerUseReadOnlyMethod(command.method)) return null;
  if (typeof command.app !== "string" || !isComputerUseAppReadOnly(command.app, readOnlyApps)) return null;
  return {
    code: "app_read_only",
    message: `${command.app} is in Settings > Computer Use > Read-only apps, so it can only be looked at: no input was sent. Read it with computer_use_get_app_state or ask the user to remove it from the list.`,
  };
}
