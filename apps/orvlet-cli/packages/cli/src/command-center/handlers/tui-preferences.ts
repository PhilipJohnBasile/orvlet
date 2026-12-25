// `/statusline`, `/title`, `/vim`, `/theme` and `/notifications` (specs/tui.md): change a TUI preference, save
// it in `~/.orvlet/cli/tui.json`, and return the change so the TUI applies it. Only the TUI passes
// the preferences file; headless runs answer that the command is TUI-only.
import type { TuiSubmitPromptResult } from "@orvlet/tui";
import {
  DEFAULT_TUI_STATUS_LINE,
  DEFAULT_TUI_TERMINAL_TITLE,
  TUI_LOOKS,
  TUI_NOTIFICATION_METHODS,
  TUI_STATUS_LINE_ITEMS,
  TUI_SYNTAX_THEMES,
  TUI_TERMINAL_TITLE_ITEMS,
  type TuiLook,
  type TuiNotificationMethod,
  type TuiPreferencesInput,
  type TuiStatusLineItem,
  type TuiSyntaxTheme,
  type TuiTerminalTitleItem,
} from "@orvlet/contracts";
import {
  readTuiPreferences,
  tuiStatusLineScriptSchema,
  updateTuiPreferences,
} from "../../tui-preferences/file.js";
import type { CommandCenterDeps } from "../types.js";
import { splitArgs } from "../utils.js";
import { handleTuiV508PreferenceCommand, type TuiV508PreferenceCommandName } from "./tui-preferences-v508.js";

export type TuiPreferenceCommandName =
  | "statusline"
  | "title"
  | "vim"
  | "theme"
  | "look"
  | "notifications"
  | TuiV508PreferenceCommandName;
export const TUI_ONLY_RESPONSE = "This command is only available in the terminal UI.";

async function current(path: string): Promise<TuiPreferencesInput> {
  const read = await readTuiPreferences(path);
  return read.status === "ok" ? read.preferences : {};
}

async function save(
  path: string,
  changes: TuiPreferencesInput,
  response: string,
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  try {
    await updateTuiPreferences(path, changes);
  } catch (error) {
    return {
      mode: deps.getMode?.(),
      response: error instanceof Error ? error.message : String(error),
    };
  }
  return { mode: deps.getMode?.(), response, tuiPreferences: changes };
}

async function statusLine(
  args: string[],
  path: string,
  deps: CommandCenterDeps,
  rawArgs: string,
): Promise<TuiSubmitPromptResult> {
  const script = /^script(?:\s+([\s\S]*))?$/i.exec(rawArgs.trim());
  if (script) {
    const value = script[1]?.trim();
    const authority =
      "This runs trusted local code with your user permissions. Exact argv, no shell expansion; stdin receives status metadata only. Built-in fields remain the fallback.";
    if (!value) {
      const argv = (await current(path)).statusLineScript;
      return {
        mode: deps.getMode?.(),
        response: `Status script: ${argv ? JSON.stringify(argv) : "off"}. ${authority} Use /statusline script ["executable","argument"] or /statusline script off.`,
      };
    }
    if (value.toLowerCase() === "off")
      return save(
        path,
        { statusLineScript: null },
        "Status script off; built-in status restored.",
        deps,
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      /* The validation response below covers malformed JSON. */
    }
    const checked = tuiStatusLineScriptSchema.safeParse(parsed);
    if (!checked.success)
      return {
        mode: deps.getMode?.(),
        response:
          'Usage: /statusline script ["executable","argument"]. Use a nonempty JSON argv array, at most 32 arguments and 16 KiB, without NUL characters; or use off.',
      };
    return save(
      path,
      { statusLineScript: checked.data },
      `Status script saved and enabled. ${authority}`,
      deps,
    );
  }
  if (args.length === 0) {
    const settings = await current(path);
    const items = settings.statusLine ?? DEFAULT_TUI_STATUS_LINE;
    return {
      mode: deps.getMode?.(),
      response: `Status line: ${items.join(" ") || "(empty)"}. Script: ${settings.statusLineScript ? "enabled" : "off"}. Items: ${TUI_STATUS_LINE_ITEMS.join(", ")}. Use /statusline <items...>, /statusline default, or /statusline script.`,
    };
  }
  if (args.length === 1 && args[0] === "default") {
    return save(
      path,
      { statusLine: [...DEFAULT_TUI_STATUS_LINE], statusLineScript: null },
      "Status line reset to model and effort; script disabled.",
      deps,
    );
  }
  const items = args.map((arg) => arg.toLowerCase());
  const unknown = items.filter(
    (item) => !(TUI_STATUS_LINE_ITEMS as readonly string[]).includes(item),
  );
  if (unknown.length > 0) {
    return {
      mode: deps.getMode?.(),
      response: `Unknown status line item: ${unknown.join(", ")}. Items: ${TUI_STATUS_LINE_ITEMS.join(", ")}.`,
    };
  }
  if (new Set(items).size !== items.length)
    return { mode: deps.getMode?.(), response: "List each status line item once." };
  return save(
    path,
    { statusLine: items as TuiStatusLineItem[] },
    `Status line: ${items.join(" ")}.`,
    deps,
  );
}

async function vim(
  args: string[],
  path: string,
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  const value = args[0]?.toLowerCase();
  if (args.length === 0) {
    const enabled = (await current(path)).vimMode === true;
    return {
      mode: deps.getMode?.(),
      response: `Vim mode is ${enabled ? "on" : "off"}. Use /vim on or /vim off.`,
    };
  }
  if (args.length > 1 || (value !== "on" && value !== "off"))
    return { mode: deps.getMode?.(), response: "Usage: /vim [on|off]" };
  return save(
    path,
    { vimMode: value === "on" },
    value === "on" ? "Vim mode on: Escape switches the input to normal mode." : "Vim mode off.",
    deps,
  );
}

async function title(
  args: string[],
  path: string,
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  const compatibility =
    "Titles apply in iTerm2, kitty, and xterm with title-stack support; other terminals and tmux/screen keep their existing title.";
  const availability = deps.tuiTerminalTitleSupported
    ? "The current terminal supports restorable title updates."
    : "The current terminal does not support restorable titles; its title is unchanged.";
  if (args.length === 0) {
    const active = (await current(path)).terminalTitle ?? DEFAULT_TUI_TERMINAL_TITLE;
    const choices: readonly (readonly TuiTerminalTitleItem[])[] = [
      [],
      ["workspace"],
      ["model"],
      ["status"],
      ["workspace", "status"],
      TUI_TERMINAL_TITLE_ITEMS,
    ];
    const selections = choices.some((items) => items.join(" ") === active.join(" "))
      ? choices
      : [active, ...choices];
    return {
      mode: deps.getMode?.(),
      response: `Choose terminal title fields. ${availability} ${compatibility}`,
      selection: {
        emptyMessage: "No matching title choices.",
        help: "Type to filter, Up/Down choose, Enter applies, Esc cancels",
        title: "Terminal Title",
        prompt: `Choose terminal title fields. ${availability}`,
        items: selections.map((items) => ({
          id: items.join(" ") || "off",
          primary: items.join(" + ") || "Off (default)",
          command: `/title ${items.join(" ") || "off"}`,
          ...(items.join(" ") === active.join(" ") ? { meta: "current" } : {}),
        })),
      },
    };
  }
  const items = args.map((arg) => arg.toLowerCase());
  if (items.length === 1 && (items[0] === "off" || items[0] === "default")) {
    return save(
      path,
      { terminalTitle: [] },
      "Terminal title off; the saved title is restored when supported.",
      deps,
    );
  }
  if (items.some((item) => !(TUI_TERMINAL_TITLE_ITEMS as readonly string[]).includes(item))) {
    return {
      mode: deps.getMode?.(),
      response: `Usage: /title [workspace|model|status ...|off|default]. List each field once.`,
    };
  }
  if (new Set(items).size !== items.length)
    return { mode: deps.getMode?.(), response: "List each terminal title field once." };
  return save(
    path,
    { terminalTitle: items as TuiTerminalTitleItem[] },
    `Terminal title fields saved: ${items.join(" ")}. ${availability}`,
    deps,
  );
}

async function theme(
  args: string[],
  path: string,
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  const choices: TuiSyntaxTheme[] = ["auto", ...TUI_SYNTAX_THEMES];
  if (args.length === 0) {
    const active = (await current(path)).syntaxTheme ?? "auto";
    return {
      mode: deps.getMode?.(),
      response: "Choose a syntax-highlight theme.",
      selection: {
        emptyMessage: "No themes are available.",
        help: "Type to filter, Up/Down choose, Enter applies, Esc cancels",
        items: choices.map((name) => ({
          command: `/theme ${name}`,
          id: name,
          primary: name,
          ...(name === active ? { meta: "current" } : {}),
          ...(name === "auto" ? { secondary: "Follow the terminal's light or dark theme" } : {}),
        })),
        prompt: "Choose a syntax-highlight theme.",
        title: "Syntax Theme",
      },
    };
  }
  const name = args[0]?.toLowerCase() as TuiSyntaxTheme;
  if (args.length > 1 || !choices.includes(name)) {
    return { mode: deps.getMode?.(), response: `Unknown theme. Themes: ${choices.join(", ")}.` };
  }
  return save(
    path,
    { syntaxTheme: name },
    `Syntax theme: ${name}. Diffs drawn from now on use it.`,
    deps,
  );
}

/** `/look` (specs/tui-retro-look.md): show or set the interface look; it applies immediately. */
async function look(
  args: string[],
  path: string,
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  if (args.length === 0) {
    const active = (await current(path)).look ?? "retro";
    return {
      mode: deps.getMode?.(),
      response: `Look: ${active}. Choices: ${TUI_LOOKS.join(", ")}. Use /look <name>.`,
    };
  }
  const name = args[0]?.toLowerCase() as TuiLook;
  if (args.length > 1 || !(TUI_LOOKS as readonly string[]).includes(name)) {
    return { mode: deps.getMode?.(), response: `Unknown look. Looks: ${TUI_LOOKS.join(", ")}.` };
  }
  return save(path, { look: name }, `Look: ${name}.`, deps);
}

async function notifications(
  args: string[],
  path: string,
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  if (args.length === 0) {
    const method = (await current(path)).notifications?.method ?? "auto";
    return {
      mode: deps.getMode?.(),
      response: `Notifications: ${method}. Choices: ${TUI_NOTIFICATION_METHODS.join(", ")}.`,
    };
  }
  const method = args[0]?.toLowerCase() as TuiNotificationMethod;
  if (args.length > 1 || !(TUI_NOTIFICATION_METHODS as readonly string[]).includes(method)) {
    return {
      mode: deps.getMode?.(),
      response: `Usage: /notifications [${TUI_NOTIFICATION_METHODS.join("|")}]`,
    };
  }
  return save(path, { notifications: { method } }, `Notifications: ${method}.`, deps);
}

export async function handleTuiPreferenceCommand(
  name: TuiPreferenceCommandName,
  rawArgs: string,
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  const path = deps.tuiPreferencesPath;
  if (!path) return { mode: deps.getMode?.(), response: TUI_ONLY_RESPONSE };
  const args = splitArgs(rawArgs);
  switch (name) {
    case "statusline":
      return statusLine(args, path, deps, rawArgs);
    case "title":
      return title(args, path, deps);
    case "vim":
      return vim(args, path, deps);
    case "theme":
      return theme(args, path, deps);
    case "look":
      return look(args, path, deps);
    case "notifications":
      return notifications(args, path, deps);
    default:
      return handleTuiV508PreferenceCommand(name, rawArgs, deps, path);
  }
}
