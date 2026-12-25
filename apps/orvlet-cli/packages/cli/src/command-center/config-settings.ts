// The settings `/config` lists (ledger row 1756, specs/tui-v537-cli-refresh.md). Each setting has a
// category, a kind, the values it accepts, where it is stored and whether a change needs a restart.
// Settings with their own command (status line, title, leader, pets, keymap) are listed read-only with
// that command, so there is one owner per setting. Pure data and validation; the handler does the I/O.
import {
  TUI_COMMAND_OUTPUT_LEVELS,
  TUI_LOOKS,
  TUI_SEASONAL_THEMES,
  TUI_NOTIFICATION_METHODS,
  TUI_SCROLL_SPEED_MAX,
  TUI_SCROLL_SPEED_MIN,
  TUI_SYNTAX_THEMES,
  HISTORY_MAX_BYTES_MAX,
  HISTORY_MAX_BYTES_MIN,
  type TuiPreferencesInput,
} from "@orvlet/contracts";

export type ConfigCategory = "Editing" | "Appearance" | "Transcript" | "Notifications" | "History" | "Status and title";

/** Where a setting lives: the terminal UI's `tui.json`, or the CLI's `config.json`. */
export type ConfigStore = "tui" | "cli-config";

export interface ConfigSetting {
  key: string;
  category: ConfigCategory;
  label: string;
  description: string;
  kind: "boolean" | "enum" | "number" | "readonly";
  store: ConfigStore;
  /** Accepted words for `enum` and `boolean`; suggested values for `number`. */
  values: readonly string[];
  /** The change is saved now and takes effect after the CLI restarts or for tasks started afterwards. */
  restart: boolean;
  /** For `readonly`: the command that changes it. */
  command?: string;
  /** The default, shown when nothing is saved. */
  fallback: string;
}

const onOff = ["on", "off"] as const;

export const CONFIG_SETTINGS: readonly ConfigSetting[] = [
  { key: "vimMode", category: "Editing", label: "Vim mode", description: "Vim normal and insert modes in the prompt editor", kind: "boolean", store: "tui", values: onOff, restart: false, fallback: "off" },
  { key: "editorLastResponse", category: "Editing", label: "Last response in the editor", description: "Show the agent's last response as commented-out lines when the draft opens in your external editor (Ctrl+G)", kind: "boolean", store: "tui", values: onOff, restart: false, fallback: "off" },
  { key: "look", category: "Appearance", label: "Interface look", description: "Chrome style of the terminal UI", kind: "enum", store: "tui", values: TUI_LOOKS, restart: false, fallback: "retro" },
  { key: "seasonalTheme", category: "Appearance", label: "Seasonal themes", description: "Seasonal or holiday palette (off, auto by the local date, or one theme); colour terminals only", kind: "enum", store: "tui", values: TUI_SEASONAL_THEMES, restart: false, fallback: "off" },
  { key: "syntaxTheme", category: "Appearance", label: "Syntax theme", description: "Syntax-highlight theme for diffs and code", kind: "enum", store: "tui", values: ["auto", ...TUI_SYNTAX_THEMES], restart: false, fallback: "auto" },
  { key: "reducedMotion", category: "Appearance", label: "Reduced motion", description: "Hold the spinner and animations still", kind: "boolean", store: "tui", values: onOff, restart: false, fallback: "off" },
  { key: "screenReader", category: "Appearance", label: "Screen-reader mode", description: "Linear plain-text interface for screen readers", kind: "boolean", store: "tui", values: onOff, restart: true, fallback: "off" },
  { key: "rawScrollback", category: "Transcript", label: "Raw scrollback", description: "Plain-text transcript copied by the terminal's own selection", kind: "boolean", store: "tui", values: onOff, restart: false, fallback: "off" },
  { key: "commandOutput", category: "Transcript", label: "Command output", description: "How much output each command shows in the transcript", kind: "enum", store: "tui", values: TUI_COMMAND_OUTPUT_LEVELS, restart: false, fallback: "normal" },
  { key: "scrollSpeed", category: "Transcript", label: "Scroll speed", description: `Mouse-wheel and trackpad scroll speed multiplier (${TUI_SCROLL_SPEED_MIN} to ${TUI_SCROLL_SPEED_MAX})`, kind: "number", store: "tui", values: ["0.5", "1", "1.5", "2", "3", "5"], restart: false, fallback: "1" },
  { key: "notifications.method", category: "Notifications", label: "Notification method", description: "How the terminal is told a turn finished or needs you", kind: "enum", store: "tui", values: TUI_NOTIFICATION_METHODS, restart: false, fallback: "auto" },
  { key: "history.persistence", category: "History", label: "Save prompt history", description: "Keep accepted prompts for recall and search", kind: "enum", store: "cli-config", values: ["save-all", "none"], restart: true, fallback: "save-all" },
  { key: "history.maxBytes", category: "History", label: "History size cap", description: `Bytes of stored prompts kept; 0 for no byte cap, else ${HISTORY_MAX_BYTES_MIN} to ${HISTORY_MAX_BYTES_MAX}`, kind: "number", store: "cli-config", values: ["0", "65536", "262144", "1048576", "10485760"], restart: true, fallback: "0" },
  { key: "statusLine", category: "Status and title", label: "Status line items", description: "Items on the composer status line", kind: "readonly", store: "tui", values: [], restart: false, command: "/statusline", fallback: "model effort" },
  { key: "terminalTitle", category: "Status and title", label: "Terminal title fields", description: "Fields in the terminal window title", kind: "readonly", store: "tui", values: [], restart: false, command: "/title", fallback: "off" },
];

export function findConfigSetting(key: string): ConfigSetting | undefined {
  const wanted = key.trim().toLowerCase();
  return CONFIG_SETTINGS.find((setting) => setting.key.toLowerCase() === wanted);
}

/** Settings whose key, label, category or description contains every search word. */
export function searchConfigSettings(query: string): ConfigSetting[] {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return [...CONFIG_SETTINGS];
  return CONFIG_SETTINGS.filter((setting) => {
    const haystack = `${setting.key} ${setting.label} ${setting.category} ${setting.description}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

export type ParsedConfigValue =
  | { ok: true; display: string; tui?: TuiPreferencesInput; history?: { persistence?: "save-all" | "none"; maxBytes?: number } }
  | { ok: false; message: string };

/** Checks a word for a setting and returns what to save. Nothing is saved when it is not ok. */
export function parseConfigValue(setting: ConfigSetting, raw: string): ParsedConfigValue {
  const word = raw.trim();
  const lower = word.toLowerCase();
  const valid = (): ParsedConfigValue => ({
    ok: false,
    message: `Unknown value for ${setting.key}: ${word}. ${describeValidValues(setting)}`,
  });
  if (setting.kind === "readonly") {
    return { ok: false, message: `${setting.label} has its own command: ${setting.command}.` };
  }
  if (setting.kind === "boolean") {
    const on = ["on", "true", "yes", "1"].includes(lower);
    const off = ["off", "false", "no", "0"].includes(lower);
    if (!on && !off) return valid();
    return { ok: true, display: on ? "on" : "off", tui: { [setting.key]: on } as TuiPreferencesInput };
  }
  if (setting.kind === "enum") {
    const value = setting.values.find((candidate) => candidate.toLowerCase() === lower);
    if (!value) return valid();
    return setting.key === "notifications.method"
      ? { ok: true, display: value, tui: { notifications: { method: value as never } } }
      : setting.store === "cli-config"
        ? { ok: true, display: value, history: { persistence: value as "save-all" | "none" } }
        : { ok: true, display: value, tui: { [setting.key]: value } as TuiPreferencesInput };
  }
  const number = /^-?\d+(?:\.\d+)?$/u.test(word) ? Number(word) : Number.NaN;
  if (setting.key === "scrollSpeed") {
    if (!(number >= TUI_SCROLL_SPEED_MIN && number <= TUI_SCROLL_SPEED_MAX)) return valid();
    return { ok: true, display: String(number), tui: { scrollSpeed: number } };
  }
  if (setting.key === "history.maxBytes") {
    const integer = Number.isInteger(number) && (number === 0 || (number >= HISTORY_MAX_BYTES_MIN && number <= HISTORY_MAX_BYTES_MAX));
    if (!integer) return valid();
    return { ok: true, display: String(number), history: { maxBytes: number } };
  }
  return valid();
}

export function describeValidValues(setting: ConfigSetting): string {
  if (setting.kind === "number") return `${setting.description}. Examples: ${setting.values.join(", ")}.`;
  return `Valid values: ${setting.values.join(", ")}.`;
}
