// `/config` (ledger row 1756, specs/tui-v537-cli-refresh.md): a searchable settings screen. `/config`
// lists the settings by category in a filterable selection, `/config <words>` narrows the list,
// `/config <key>` offers the setting's values, and `/config <key> <value>` saves and applies it at
// once. A setting that only takes effect after a restart says so in the list and in the answer.
import {
  readHistoryFromFileConfig,
  updateHistoryInFileConfig,
  getDefaultConfigPath,
} from "@orvlet/adapters/config";
import type { TuiPreferencesInput } from "@orvlet/contracts";
import type { TuiSelection, TuiSubmitPromptResult } from "@orvlet/tui";
import { readTuiPreferences, updateTuiPreferences } from "../../tui-preferences/file.js";
import {
  CONFIG_SETTINGS,
  describeValidValues,
  findConfigSetting,
  parseConfigValue,
  searchConfigSettings,
  type ConfigSetting,
} from "../config-settings.js";
import type { CommandCenterDeps } from "../types.js";

const RESTART_NOTE = "restart required";

function read(preferences: TuiPreferencesInput, history: { persistence?: string; maxBytes?: number }, setting: ConfigSetting): string {
  switch (setting.key) {
    case "editorLastResponse": return preferences.editorLastResponse === undefined ? setting.fallback : preferences.editorLastResponse ? "on" : "off";
    case "vimMode": return preferences.vimMode === undefined ? setting.fallback : preferences.vimMode ? "on" : "off";
    case "look": return preferences.look ?? setting.fallback;
    case "seasonalTheme": return preferences.seasonalTheme ?? setting.fallback;
    case "syntaxTheme": return preferences.syntaxTheme ?? setting.fallback;
    case "reducedMotion": return preferences.reducedMotion === undefined ? setting.fallback : preferences.reducedMotion ? "on" : "off";
    case "screenReader": return preferences.screenReader === undefined ? setting.fallback : preferences.screenReader ? "on" : "off";
    case "rawScrollback": return preferences.rawScrollback === undefined ? setting.fallback : preferences.rawScrollback ? "on" : "off";
    case "commandOutput": return preferences.commandOutput ?? setting.fallback;
    case "scrollSpeed": return String(preferences.scrollSpeed ?? setting.fallback);
    case "notifications.method": return preferences.notifications?.method ?? setting.fallback;
    case "history.persistence": return history.persistence ?? setting.fallback;
    case "history.maxBytes": return String(history.maxBytes ?? setting.fallback);
    case "statusLine": return preferences.statusLine?.join(" ") || setting.fallback;
    case "terminalTitle": return preferences.terminalTitle?.join(" ") || setting.fallback;
    default: return setting.fallback;
  }
}

async function snapshot(deps: CommandCenterDeps, configPath: string) {
  const tui = deps.tuiPreferencesPath ? await readTuiPreferences(deps.tuiPreferencesPath) : { status: "missing" as const };
  const preferences = tui.status === "ok" ? tui.preferences : {};
  const history = await readHistoryFromFileConfig(configPath);
  return (setting: ConfigSetting) => read(preferences, history, setting);
}

function listing(settings: readonly ConfigSetting[], valueOf: (setting: ConfigSetting) => string, title: string): TuiSelection {
  const ordered = [...settings].sort(
    (left, right) => CONFIG_SETTINGS.indexOf(left) - CONFIG_SETTINGS.indexOf(right),
  );
  return {
    emptyMessage: "No setting matches.",
    filterable: true,
    help: "Type to search, Up/Down choose, Enter opens, Esc cancels",
    items: ordered.map((setting) => ({
      command: `/config ${setting.key}`,
      id: setting.key,
      keywords: [setting.key, setting.category, setting.description],
      meta: setting.restart ? RESTART_NOTE : undefined,
      primary: `${setting.category} › ${setting.label}`,
      secondary: `${valueOf(setting)}${setting.kind === "readonly" ? ` (use ${setting.command})` : ""}`,
    })),
    prompt: title,
    title: "Settings",
  };
}

export async function handleConfigCommand(rawArgs: string, deps: CommandCenterDeps): Promise<TuiSubmitPromptResult> {
  const mode = deps.getMode?.();
  if (!deps.tuiPreferencesPath) return { mode, response: "This command is only available in the terminal UI." };
  const configPath = deps.userConfigPath ?? getDefaultConfigPath();
  const args = rawArgs.trim();
  const valueOf = await snapshot(deps, configPath);
  if (args === "" || args.toLowerCase() === "list") {
    const asText = args.toLowerCase() === "list";
    if (!asText) {
      return { mode, response: "Choose a setting.", selection: listing(CONFIG_SETTINGS, valueOf, "Choose a setting to view or change.") };
    }
    const lines: string[] = [];
    let category = "";
    for (const setting of CONFIG_SETTINGS) {
      if (setting.category !== category) {
        category = setting.category;
        lines.push(`${category}:`);
      }
      lines.push(`  ${setting.key} = ${valueOf(setting)}${setting.restart ? ` (${RESTART_NOTE})` : ""}`);
    }
    return { mode, response: [...lines, "Use /config <setting> <value> to change one; /config <words> to search."].join("\n") };
  }
  const [first = "", ...rest] = args.split(/\s+/u);
  const setting = findConfigSetting(first);
  if (!setting) {
    const matches = searchConfigSettings(args);
    if (matches.length === 0) {
      return {
        mode,
        response: `No setting matches "${args}". Settings: ${CONFIG_SETTINGS.map((entry) => entry.key).join(", ")}.`,
        exitCode: 1,
      };
    }
    return { mode, response: `${matches.length} setting${matches.length === 1 ? "" : "s"} match "${args}".`, selection: listing(matches, valueOf, `Settings matching "${args}".`) };
  }
  if (rest.length === 0) {
    if (setting.kind === "readonly") {
      return { mode, response: `${setting.label}: ${valueOf(setting)}. Change it with ${setting.command}.` };
    }
    const current = valueOf(setting);
    if (setting.kind === "number") {
      return {
        mode,
        response: `${setting.label}: ${current}${setting.restart ? ` (${RESTART_NOTE})` : ""}. ${describeValidValues(setting)} Use /config ${setting.key} <value>.`,
        selection: {
          emptyMessage: "No values.",
          help: "Up/Down choose, Enter applies, Esc cancels",
          items: setting.values.map((value) => ({
            command: `/config ${setting.key} ${value}`,
            id: value,
            primary: value,
            ...(value === current ? { meta: "current" } : {}),
          })),
          prompt: `${setting.label} (${setting.description})`,
          title: setting.label,
        },
      };
    }
    return {
      mode,
      response: `${setting.label}: ${current}. ${setting.description}.`,
      selection: {
        emptyMessage: "No values.",
        help: "Up/Down choose, Enter applies, Esc cancels",
        items: setting.values.map((value) => ({
          command: `/config ${setting.key} ${value}`,
          id: value,
          primary: value,
          ...(value === current ? { meta: "current" } : {}),
          ...(setting.restart ? { secondary: RESTART_NOTE } : {}),
        })),
        prompt: `${setting.label}: ${setting.description}`,
        title: setting.label,
      },
    };
  }
  const parsed = parseConfigValue(setting, rest.join(" "));
  if (!parsed.ok) return { mode, response: parsed.message, exitCode: 1 };
  try {
    if (parsed.tui) await updateTuiPreferences(deps.tuiPreferencesPath, parsed.tui);
    if (parsed.history) await updateHistoryInFileConfig(configPath, parsed.history);
  } catch (error) {
    return { mode, response: error instanceof Error ? error.message : String(error), exitCode: 1 };
  }
  const note = setting.restart
    ? " Saved; it takes effect after you restart the CLI (history settings: for tasks started afterwards)."
    : " Applied now.";
  return {
    mode,
    response: `${setting.label}: ${parsed.display}.${note}`,
    ...(parsed.tui ? { tuiPreferences: parsed.tui } : {}),
  };
}
