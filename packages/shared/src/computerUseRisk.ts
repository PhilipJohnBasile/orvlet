/**
 * Risk of Computer Use actions beyond single key combos (specs/computer-use.md, "Approvals and
 * permission modes"): pasting into a terminal, high-risk menu items and batches.
 */
import {
  classifyComputerUseKey,
  isComputerUseTerminalApp,
  parseComputerUseKeyCombo,
  type ComputerUseKeyRisk,
} from "./computerUse.js";

const PASTE_COMBOS = new Set(["cmd+v", "shift+cmd+v", "option+shift+cmd+v"]);

/** Whether a key combo pastes (`cmd+v` and its "paste and match style" variants). */
export function isComputerUsePasteKey(input: string): boolean {
  const combo = parseComputerUseKeyCombo(input);
  return combo !== null && PASTE_COMBOS.has(combo.normalized);
}

const HIGH_RISK_MENU_ITEM =
  /^(quit|force quit|close|delete|move to (the )?(trash|bin)|empty (the )?(trash|bin)|erase|log ?out|shut ?down|restart|lock screen|revert|discard|uninstall)(?:\s|$)/u;

function normalizeMenuTitle(title: string): string {
  return title.trim().replace(/\.\.\.|…/gu, "").trim().toLowerCase();
}

/**
 * Classifies a menu path chosen with `computer_use_select_menu_item`: items that quit, close,
 * delete, erase or end the session are `high`, and so is Paste on a terminal app, because it
 * runs whatever the clipboard holds as typed input (specs/computer-use.md).
 */
export function classifyComputerUseMenuPath(path: readonly string[], app: string): ComputerUseKeyRisk {
  const last = normalizeMenuTitle(path.at(-1) ?? "");
  if (!last) return "normal";
  if (HIGH_RISK_MENU_ITEM.test(last)) return "high";
  if (/^paste(?:\s|$)/u.test(last) && isComputerUseTerminalApp(app)) return "high";
  return "normal";
}

/**
 * Classifies one app-scoped action (`method` as in `computerUseCommandSchema`) on `app`:
 * `high` actions ask every time in every mode (high-risk keys, typing or pasting into a terminal,
 * high-risk menu items); `stop-shortcut` is never sent. A batch takes its riskiest action.
 */
export function classifyComputerUseAction(
  app: string,
  action: { method: string; key?: unknown; text?: unknown; path?: unknown; actions?: unknown },
): ComputerUseKeyRisk {
  switch (action.method) {
    case "pressKey": {
      if (typeof action.key !== "string") return "high";
      const risk = classifyComputerUseKey(action.key);
      if (risk !== "normal") return risk;
      return isComputerUseTerminalApp(app) && isComputerUsePasteKey(action.key) ? "high" : "normal";
    }
    case "typeText":
    case "setValue":
      // Setting a field's value is typing by another route (specs/computer-use.md).
      return isComputerUseTerminalApp(app) ? "high" : "normal";
    case "selectMenuItem":
      return Array.isArray(action.path) && action.path.every((part) => typeof part === "string")
        ? classifyComputerUseMenuPath(action.path as string[], app)
        : "high";
    case "batch": {
      if (!Array.isArray(action.actions)) return "high";
      let risk: ComputerUseKeyRisk = "normal";
      for (const item of action.actions as unknown[]) {
        if (!item || typeof item !== "object") return "high";
        const next = classifyComputerUseAction(app, item as { method: string });
        if (next === "stop-shortcut") return "stop-shortcut";
        if (next === "high") risk = "high";
      }
      return risk;
    }
    default:
      return "normal";
  }
}

const BATCH_TOOL_ACTION_METHODS: Readonly<Record<string, string>> = {
  click: "click",
  type_text: "typeText",
  press_key: "pressKey",
  scroll: "scroll",
  drag: "drag",
  select_menu_item: "selectMenuItem",
  wait: "wait",
};

/**
 * Risk of a `computer_use_batch` tool input (`{app, actions:[{action:"press_key", key}, …]}`),
 * before or after validation: an unreadable action counts as high, so a malformed batch never
 * slips past the every-time prompt.
 */
export function classifyComputerUseBatchInput(input: unknown): ComputerUseKeyRisk {
  const record = (input ?? {}) as { app?: unknown; actions?: unknown };
  if (!Array.isArray(record.actions)) return "high";
  const actions = (record.actions as unknown[]).map((action) => {
    const fields = (action && typeof action === "object" ? action : {}) as Record<string, unknown>;
    const method = typeof fields.action === "string" ? BATCH_TOOL_ACTION_METHODS[fields.action] : undefined;
    return { ...fields, method: method ?? "unknown" };
  });
  if (actions.some((action) => action.method === "unknown")) return "high";
  return classifyComputerUseAction(typeof record.app === "string" ? record.app : "", { method: "batch", actions });
}
