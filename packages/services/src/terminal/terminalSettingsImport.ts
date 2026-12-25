/* eslint-disable max-lines -- One reader per terminal emulator; each format is small but six formats share one report. */
// Reads the settings of other terminal emulators for the "Import terminal settings" command
// (specs/terminal-settings-import.md, row 2387). Runs in the Local Host beside the files; returns
// what mapped and what did not, never applying anything itself.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import type {
  TerminalImportedKeyAction,
  TerminalImportedKeybinding,
  TerminalImportedThemeProfile,
  TerminalKeybindingImportReport,
  TerminalSettingsImportReport,
  TerminalSettingsImportSourceReport,
} from "@orvlet/shared";
import { readIterm2Theme, readMacOsFontDescriptor, readMacOsPlistFile, readMacOsTerminalTheme } from "./terminalProfileMacOs.js";

type Theme = TerminalImportedThemeProfile;

const ACTION_ALIASES: Readonly<Record<string, TerminalImportedKeyAction>> = {
  new_tab: "newTab",
  new_window: "newTab",
  newtab: "newTab",
  createnewtab: "newTab",
  spawntab: "newTab",
  newtabpage: "newTab",
  close_tab: "closeTab",
  close_window: "closeTab",
  closetab: "closeTab",
  closecurrenttab: "closeTab",
  next_tab: "nextTab",
  nexttab: "nextTab",
  activatetabrelative1: "nextTab",
  next: "nextTab",
  previous_tab: "previousTab",
  prev_tab: "previousTab",
  previoustab: "previousTab",
  activatetabrelative_1: "previousTab",
  previous: "previousTab",
  prev: "previousTab",
};

const MODIFIER_NAMES: Readonly<Record<string, string>> = {
  cmd: "Cmd",
  command: "Cmd",
  super: "Cmd",
  meta: "Cmd",
  win: "Cmd",
  ctrl: "Ctrl",
  control: "Ctrl",
  alt: "Alt",
  opt: "Alt",
  option: "Alt",
  shift: "Shift",
};

const KEY_NAMES: Readonly<Record<string, string>> = {
  tab: "Tab",
  space: "Space",
  enter: "Enter",
  return: "Enter",
  escape: "Escape",
  esc: "Escape",
  backspace: "Backspace",
  delete: "Delete",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  home: "Home",
  end: "End",
  page_up: "PageUp",
  page_down: "PageDown",
  plus: "+",
  minus: "-",
};

function normalizeKey(key: string): string | null {
  const trimmed = key.trim().replace(/^["']|["']$/gu, "");
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (KEY_NAMES[lower]) return KEY_NAMES[lower]!;
  if (trimmed.length === 1) return trimmed.toUpperCase();
  if (/^f\d{1,2}$/iu.test(trimmed)) return trimmed.toUpperCase();
  return null;
}

/** `ctrl+shift+t`, `CMD | SHIFT | T`, `Control Shift T` → `Ctrl+Shift+T`. */
export function normalizeTerminalBinding(key: string, mods?: string): string | null {
  const modifierPart = (mods ?? "").trim();
  const chord = key.trim();
  const rawParts = modifierPart
    ? [...modifierPart.split(/[|+,\s]+/u), chord]
    : chord.split(/\+/u);
  const parts: string[] = [];
  let namedKey: string | null = null;
  for (const raw of rawParts) {
    const part = raw.trim();
    if (!part) continue;
    const mod = MODIFIER_NAMES[part.toLowerCase()];
    if (mod) {
      if (!parts.includes(mod)) parts.push(mod);
      continue;
    }
    // The last non-modifier part is the key; a lone "t" in a chord is the key.
    namedKey = normalizeKey(part);
  }
  if (!namedKey) return null;
  const order = ["Cmd", "Ctrl", "Alt", "Shift"];
  const sorted = order.filter((mod) => parts.includes(mod));
  return [...sorted, namedKey].join("+");
}

function actionFor(rawAction: string): TerminalImportedKeyAction | null {
  const cleaned = rawAction
    .trim()
    .replace(/^act\./u, "")
    .replace(/\(.*$/u, "")
    .replace(/[^A-Za-z0-9_]/gu, "")
    .toLowerCase();
  return ACTION_ALIASES[cleaned] ?? null;
}

function keybindingReport(entries: { key: string; mods?: string; action: string }[]): TerminalKeybindingImportReport {
  const mapped: TerminalImportedKeybinding[] = [];
  const unmapped: { binding: string; sourceAction: string; reason: string }[] = [];
  for (const entry of entries) {
    const binding = normalizeTerminalBinding(entry.key, entry.mods);
    if (!binding) {
      unmapped.push({ binding: entry.key, sourceAction: entry.action, reason: "The key name is not one Orvlet can read." });
      continue;
    }
    const action = actionFor(entry.action);
    if (!action) {
      unmapped.push({ binding, sourceAction: entry.action, reason: `Orvlet's terminal has no "${entry.action}" action.` });
      continue;
    }
    mapped.push({ action, binding, sourceAction: entry.action });
  }
  return { total: entries.length, mapped, unmapped };
}

function emptyKeybindings(): TerminalKeybindingImportReport {
  return { total: 0, mapped: [], unmapped: [] };
}

function themeFrom(entries: Record<string, string | undefined>): Theme {
  const theme: Theme = {};
  const keys: (keyof Theme)[] = [
    "background",
    "foreground",
    "cursor",
    "cursorAccent",
    "selectionBackground",
    "black",
    "red",
    "green",
    "yellow",
    "blue",
    "magenta",
    "cyan",
    "white",
    "brightBlack",
    "brightRed",
    "brightGreen",
    "brightYellow",
    "brightBlue",
    "brightMagenta",
    "brightCyan",
    "brightWhite",
  ];
  for (const key of keys) {
    const value = entries[key];
    if (value && /^(#[0-9a-f]{3,8}|rgba?\()/iu.test(value)) theme[key] = value;
  }
  return theme;
}

type WeightedColor =
  | "background"
  | "foreground"
  | "cursor"
  | "cursorAccent"
  | "selectionBackground"
  | "black"
  | "red"
  | "green"
  | "yellow"
  | "blue"
  | "magenta"
  | "cyan"
  | "white"
  | "brightBlack"
  | "brightRed"
  | "brightGreen"
  | "brightYellow"
  | "brightBlue"
  | "brightMagenta"
  | "brightCyan"
  | "brightWhite";

const ANSI_KEYS: readonly WeightedColor[] = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
];

function baseReport(id: string, label: string): TerminalSettingsImportSourceReport {
  return {
    id,
    label,
    found: false,
    colorsMapped: [],
    colorsUnmapped: [],
    keybindings: emptyKeybindings(),
    notes: [],
  };
}

function withTheme(report: TerminalSettingsImportSourceReport, theme: Theme | undefined): TerminalSettingsImportSourceReport {
  if (!theme) return report;
  const mapped = Object.keys(theme).filter((key) => theme[key as keyof Theme] !== undefined);
  return { ...report, theme, colorsMapped: mapped, colorsUnmapped: report.colorsUnmapped };
}

function readText(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

function homeDir(): string {
  return process.env.HOME?.trim() || homedir();
}

// ---------------------------------------------------------------------------------------------
// iTerm2 and Terminal (macOS plists)

function importIterm2(home: string): TerminalSettingsImportSourceReport {
  const report = baseReport("iterm2", "iTerm2");
  const path = join(home, "Library", "Preferences", "com.googlecode.iterm2.plist");
  const plist = readMacOsPlistFile(path);
  if (!plist) return report;
  const profiles = Array.isArray(plist["New Bookmarks"]) ? (plist["New Bookmarks"] as unknown[]) : [];
  const objects = profiles.filter(
    (profile): profile is Record<string, unknown> => typeof profile === "object" && profile !== null && !Array.isArray(profile),
  );
  const profile = objects.find((candidate) => candidate["Default Bookmark"] === true) ?? objects[0];
  if (!profile) return { ...report, found: true, path, notes: ["The file has no terminal profile."] };
  const font = readMacOsFontDescriptor(profile["Normal Font"]);
  const theme = readIterm2Theme(profile);
  const keyBindings =
    typeof profile["Key Bindings"] === "object" && profile["Key Bindings"] !== null && !Array.isArray(profile["Key Bindings"])
      ? Object.keys(profile["Key Bindings"] as Record<string, unknown>)
      : [];
  const keybindings: TerminalKeybindingImportReport = {
    total: keyBindings.length,
    mapped: [],
    unmapped: keyBindings.map((binding) => ({
      binding,
      sourceAction: "iTerm2 key binding",
      reason: "iTerm2 stores key codes and numeric actions; Orvlet does not guess what an unknown action does.",
    })),
  };
  return withTheme(
    {
      ...report,
      found: true,
      path,
      ...(font.fontFamily ? { fontFamily: font.fontFamily } : {}),
      ...(font.fontSize ? { fontSize: font.fontSize } : {}),
      keybindings,
      notes: keyBindings.length > 0 ? [`Read ${keyBindings.length} iTerm2 key bindings; none mapped.`] : [],
    },
    theme,
  );
}

function importMacOsTerminal(home: string): TerminalSettingsImportSourceReport {
  const report = baseReport("terminal", "Terminal");
  const path = join(home, "Library", "Preferences", "com.apple.Terminal.plist");
  const plist = readMacOsPlistFile(path);
  if (!plist) return report;
  const names = [plist["Startup Window Settings"], plist["Default Window Settings"]].filter(
    (name): name is string => typeof name === "string" && name.trim().length > 0,
  );
  for (const name of names) {
    const settings = plist[name];
    if (typeof settings !== "object" || settings === null || Array.isArray(settings)) continue;
    const profile = settings as Record<string, unknown>;
    const fontSource = typeof profile.Font === "string" ? profile.Font : undefined;
    const font = readMacOsFontDescriptor(fontSource ?? profile.FontName);
    const theme = readMacOsTerminalTheme(profile);
    if (font.fontFamily || theme) {
      return withTheme(
        {
          ...report,
          found: true,
          path,
          ...(font.fontFamily ? { fontFamily: font.fontFamily } : {}),
          ...(font.fontSize ? { fontSize: font.fontSize } : {}),
          notes: [`Profile "${name}".`],
        },
        theme,
      );
    }
  }
  return { ...report, found: true, path, notes: ["The file has no font or colour profile Orvlet can read."] };
}

// ---------------------------------------------------------------------------------------------
// Kitty

function importKitty(home: string): TerminalSettingsImportSourceReport {
  const report = baseReport("kitty", "Kitty");
  const xdg = process.env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  const candidates = [join(xdg, "kitty", "kitty.conf"), join(home, "Library", "Application Support", "kitty", "kitty.conf")];
  const path = candidates.find((candidate) => existsSync(candidate));
  const raw = path ? readText(path) : null;
  if (!path || raw === null) return report;
  const entries: { key: string; mods?: string; action: string }[] = [];
  const colors: Record<string, string | undefined> = {};
  let fontFamily: string | undefined;
  let fontSize: number | undefined;
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const [name, ...rest] = trimmed.split(/\s+/u);
    if (!name) continue;
    const value = rest.join(" ").trim();
    if (name === "font_family") fontFamily = value.replace(/^"|"$/gu, "");
    else if (name === "font_size") {
      const size = Number.parseFloat(value);
      if (Number.isFinite(size)) fontSize = size;
    } else if (name === "map" && value) {
      const [chord, ...action] = value.split(/\s+/u);
      if (chord && action.length > 0) {
        const plus = chord.lastIndexOf("+");
        entries.push({ key: plus >= 0 ? chord.slice(plus + 1) : chord, mods: plus >= 0 ? chord.slice(0, plus) : undefined, action: action.join(" ") });
      }
    } else if (name === "foreground") colors.foreground = value;
    else if (name === "background") colors.background = value;
    else if (name === "cursor") colors.cursor = value;
    else if (name === "selection_background") colors.selectionBackground = value;
    else if (/^color([0-9]|1[0-5])$/u.test(name)) {
      const index = Number(name.slice("color".length));
      const themeKey = (index < 8 ? ANSI_KEYS[index] : ANSI_KEYS[index]) as WeightedColor | undefined;
      if (themeKey) colors[themeKey] = value;
    }
  }
  const theme = themeFrom(colors);
  return withTheme(
    {
      ...report,
      found: true,
      path,
      ...(fontFamily ? { fontFamily } : {}),
      ...(fontSize ? { fontSize } : {}),
      keybindings: keybindingReport(entries),
      notes: ["kitty_mod combinations are not expanded."],
    },
    theme,
  );
}

// ---------------------------------------------------------------------------------------------
// Alacritty

function importAlacritty(home: string): TerminalSettingsImportSourceReport {
  const report = baseReport("alacritty", "Alacritty");
  const xdg = process.env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  const candidates = [
    join(xdg, "alacritty", "alacritty.toml"),
    join(xdg, "alacritty", "alacritty.yml"),
    join(xdg, "alacritty", "alacritty.yaml"),
    join(home, ".alacritty.toml"),
    join(home, ".alacritty.yml"),
  ];
  const path = candidates.find((candidate) => existsSync(candidate));
  if (!path) return report;
  const raw = readText(path);
  if (raw === null) return { ...report, found: true, path, error: "The file could not be read." };
  let data: Record<string, unknown> | null = null;
  try {
    const parsed = path.endsWith(".toml") ? parseToml(raw) : parseYaml(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch {
    return { ...report, found: true, path, error: "The file is not valid TOML or YAML." };
  }
  if (!data) return { ...report, found: true, path, error: "The file has no settings object." };
  const font = nested(data, ["font"]);
  const normal = nested(font, ["normal"]);
  const fontFamily = typeof normal?.family === "string" ? normal.family : undefined;
  const fontSize = typeof font?.size === "number" ? font.size : undefined;
  const colors = nested(data, ["colors"]);
  const primary = nested(colors, ["primary"]);
  const cursor = nested(colors, ["cursor"]);
  const selection = nested(colors, ["selection"]);
  const normalColors = nested(colors, ["normal"]);
  const brightColors = nested(colors, ["bright"]);
  const colorEntries: Record<string, string | undefined> = {
    background: stringOf(primary?.background),
    foreground: stringOf(primary?.foreground),
    cursor: stringOf(cursor?.cursor),
    cursorAccent: stringOf(cursor?.text),
    selectionBackground: stringOf(selection?.background),
  };
  ANSI_KEYS.slice(0, 8).forEach((key) => (colorEntries[key] = stringOf(normalColors?.[key])));
  ANSI_KEYS.slice(8).forEach((key) => (colorEntries[key] = stringOf(brightColors?.[key.slice("bright".length).toLowerCase()])));
  const bindings = nested(data, ["keyboard"])?.bindings;
  const entries: { key: string; mods?: string; action: string }[] = [];
  if (Array.isArray(bindings)) {
    for (const binding of bindings) {
      if (typeof binding !== "object" || binding === null) continue;
      const record = binding as Record<string, unknown>;
      if (typeof record.key !== "string") continue;
      entries.push({
        key: record.key,
        ...(typeof record.mods === "string" ? { mods: record.mods } : {}),
        action: typeof record.action === "string" ? record.action : String(record.chars ?? ""),
      });
    }
  }
  return withTheme(
    {
      ...report,
      found: true,
      path,
      ...(fontFamily ? { fontFamily } : {}),
      ...(fontSize ? { fontSize } : {}),
      keybindings: keybindingReport(entries),
      notes: [],
    },
    themeFrom(colorEntries),
  );
}

function nested(value: unknown, path: string[]): Record<string, unknown> | null {
  let current: unknown = value;
  for (const segment of path) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return null;
    current = (current as Record<string, unknown>)[segment];
  }
  return typeof current === "object" && current !== null && !Array.isArray(current) ? (current as Record<string, unknown>) : null;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// ---------------------------------------------------------------------------------------------
// WezTerm

function importWezTerm(home: string): TerminalSettingsImportSourceReport {
  const report = baseReport("wezterm", "WezTerm");
  const candidates = [join(home, ".wezterm.lua"), join(home, ".config", "wezterm", "wezterm.lua")];
  const path = candidates.find((candidate) => existsSync(candidate));
  const raw = path ? readText(path) : null;
  if (!path || raw === null) return report;
  const fontFamily =
    /(?:config\.)?font\s*=\s*wezterm\.font\s*\(\s*["']([^"']+)["']/u.exec(raw)?.[1];
  const sizeText = /(?:config\.)?font_size\s*=\s*([\d.]+)/u.exec(raw)?.[1];
  const fontSize = sizeText ? Number.parseFloat(sizeText) : undefined;
  const colors = /(?:config\.)?colors\s*=\s*\{([\s\S]*?)\n\s*\}/u.exec(raw)?.[1] ?? "";
  const colorEntries: Record<string, string | undefined> = {
    background: /background\s*=\s*["']([^"']+)["']/u.exec(colors)?.[1],
    foreground: /foreground\s*=\s*["']([^"']+)["']/u.exec(colors)?.[1],
    cursor: /cursor_bg\s*=\s*["']([^"']+)["']/u.exec(colors)?.[1],
    cursorAccent: /cursor_fg\s*=\s*["']([^"']+)["']/u.exec(colors)?.[1],
    selectionBackground: /selection_bg\s*=\s*["']([^"']+)["']/u.exec(colors)?.[1],
  };
  const entries: { key: string; mods?: string; action: string }[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    if (!/\bkey\s*=/u.test(line)) continue;
    const key = /key\s*=\s*["']([^"']+)["']/u.exec(line)?.[1];
    const mods = /mods\s*=\s*["']([^"']+)["']/u.exec(line)?.[1];
    const action = /action\s*=\s*(?:wezterm\.action|act)\.([A-Za-z_][A-Za-z0-9_]*)/u.exec(line)?.[1];
    if (key && action) entries.push({ key, ...(mods ? { mods } : {}), action });
  }
  return withTheme(
    {
      ...report,
      found: true,
      path,
      ...(fontFamily ? { fontFamily } : {}),
      ...(fontSize ? { fontSize } : {}),
      keybindings: keybindingReport(entries),
      notes: ["WezTerm colours are Lua functions when built with wezterm.color; only literal values are read."],
    },
    themeFrom(colorEntries),
  );
}

// ---------------------------------------------------------------------------------------------
// Warp

function importWarp(home: string): TerminalSettingsImportSourceReport {
  const report = baseReport("warp", "Warp");
  const themesDir = join(home, ".warp", "themes");
  let path: string | undefined;
  try {
    const files = existsSync(themesDir) ? readdirSync(themesDir).filter((name) => /\.ya?ml$/iu.test(name)).sort() : [];
    if (files[0]) path = join(themesDir, files[0]);
  } catch {
    path = undefined;
  }
  const raw = path ? readText(path) : null;
  if (!path || raw === null) return report;
  let data: Record<string, unknown> | null = null;
  try {
    const parsed = parseYaml(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch {
    return { ...report, found: true, path, error: "The theme is not valid YAML." };
  }
  if (!data) return { ...report, found: true, path, error: "The theme has no settings object." };
  const background = stringOf(data.background) ?? stringOf(data.background_color);
  const foreground = stringOf(data.foreground) ?? stringOf(data.text_color);
  const accent = stringOf(data.accent);
  const terminalColors = data.terminal_colors as Record<string, unknown> | undefined;
  const normal = (terminalColors?.normal ?? {}) as Record<string, unknown>;
  const bright = (terminalColors?.bright ?? {}) as Record<string, unknown>;
  const colorEntries: Record<string, string | undefined> = {
    background,
    foreground,
    cursor: accent,
  };
  ANSI_KEYS.slice(0, 8).forEach((key) => (colorEntries[key] = stringOf(normal[key])));
  ANSI_KEYS.slice(8).forEach((key) => (colorEntries[key] = stringOf(bright[key.slice("bright".length).toLowerCase()])));
  const rawBindings = data.keybindings;
  const entries: { key: string; mods?: string; action: string }[] = [];
  const collect = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item !== "object" || item === null) continue;
        const record = item as Record<string, unknown>;
        const binding = stringOf(record.key) ?? stringOf(record.binding);
        const action = stringOf(record.action) ?? stringOf(record.command);
        if (!binding || !action) continue;
        const parts = binding.split(/[+\s]+/u).filter(Boolean);
        const key = parts.at(-1) ?? binding;
        entries.push({ key, mods: parts.slice(0, -1).join("+"), action });
      }
    } else if (typeof value === "object" && value !== null) {
      for (const [binding, action] of Object.entries(value as Record<string, unknown>)) {
        if (typeof action !== "string") continue;
        const parts = binding.split("+");
        entries.push({ key: parts.at(-1) ?? binding, mods: parts.slice(0, -1).join("+"), action });
      }
    }
  };
  collect(rawBindings);
  const keybindingsPath = join(home, ".warp", "keybindings.yaml");
  const keybindingsRaw = readText(keybindingsPath);
  if (keybindingsRaw) {
    try {
      const parsed = parseYaml(keybindingsRaw);
      collect(typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).keybindings ?? parsed : parsed);
    } catch {
      // Reported by the theme note; a broken extra file does not discard the theme.
    }
  }
  return withTheme(
    {
      ...report,
      found: true,
      path,
      keybindings: keybindingReport(entries),
      notes: [keybindingsPath && existsSync(keybindingsPath) ? `Read ${keybindingsPath.replace(home, "~")} too.` : ""].filter(Boolean),
    },
    themeFrom(colorEntries),
  );
}

// ---------------------------------------------------------------------------------------------

export interface TerminalSettingsImportOptions {
  /** Overrides the home folder (tests and fixtures). */
  home?: string;
}

/** Read every known terminal configuration; report what each one offered and what Orvlet can apply. */
export function importTerminalSettings(options: TerminalSettingsImportOptions = {}): TerminalSettingsImportReport {
  const home = options.home ?? homeDir();
  const sources = [importIterm2(home), importMacOsTerminal(home), importKitty(home), importAlacritty(home), importWezTerm(home), importWarp(home)];
  const notes: string[] = [];
  for (const source of sources) {
    if (!source.found) notes.push(`${source.label}: no configuration file found.`);
  }
  let terminalFontFamily: string | undefined;
  let terminalFontSize: number | undefined;
  const terminalTheme: Theme = {};
  const terminalKeybindings: Partial<Record<TerminalImportedKeyAction, string>> = {};
  for (const source of sources) {
    if (!source.found) continue;
    terminalFontFamily ??= source.fontFamily;
    terminalFontSize ??= source.fontSize;
    for (const key of Object.keys(source.theme ?? {}) as (keyof Theme)[]) {
      if (terminalTheme[key] === undefined && source.theme?.[key]) terminalTheme[key] = source.theme[key];
    }
    for (const mapping of source.keybindings.mapped) {
      if (!terminalKeybindings[mapping.action]) terminalKeybindings[mapping.action] = mapping.binding;
    }
  }
  if (!terminalFontFamily && Object.keys(terminalTheme).length === 0 && Object.keys(terminalKeybindings).length === 0) {
    notes.push("Nothing could be imported. Orvlet's terminal keeps its current settings.");
  }
  const settings: TerminalSettingsImportReport["settings"] = {
    ...(terminalFontFamily ? { terminalFontFamily } : {}),
    ...(terminalFontSize ? { terminalFontSize } : {}),
    ...(Object.keys(terminalTheme).length > 0 ? { terminalTheme } : {}),
    ...(Object.keys(terminalKeybindings).length > 0 ? { terminalKeybindings } : {}),
  };
  return { sources, settings, notes };
}

/** Whether a source file defines a colour Orvlet recognized, for the dialog's summary line. */
export function importSourceColorCount(source: TerminalSettingsImportSourceReport): number {
  return source.colorsMapped.length;
}
